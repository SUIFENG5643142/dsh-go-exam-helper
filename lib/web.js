// 网页端后端（DSH 0.3.0-rc.2+）：
// - 所有路由显式声明 auth: 'required'，遵循 dsh-host-webserver 0.3.0 鉴权模型；
// - GET /plugin-exam/status 只读查询，POST /plugin-exam/ctl 负责启停与设置变更（拒绝 GET 变更）；
// - POST /plugin-exam/import 直接走内存 importBankBuffer，不创建临时文件，导入后经 IPC 通知 worker 热重载。
import fs from 'node:fs'
import path from 'node:path'
import { readStatus } from './status.js'
import { readBankInfo, importBankBuffer } from './bankimport.js'

const MAX_UPLOAD = 20 * 1024 * 1024
const MAX_CTL_BODY = 64 * 1024

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

function sendJson (res, code, body) {
  if (res.writableEnded) return
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBodyBuffer (req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let failed = false
    req.on('data', (c) => {
      if (failed) return
      size += c.length
      if (size > limitBytes) {
        failed = true
        const err = new Error('PAYLOAD_TOO_LARGE')
        err.code = 'PAYLOAD_TOO_LARGE'
        reject(err)
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('error', (e) => {
      if (!failed) { failed = true; reject(e) }
    })
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks))
    })
  })
}

export function registerWeb (ctx, { targetDir, workerManager, settingsStore, modelProxy }) {
  if (!ctx || typeof ctx.inject !== 'function') return

  const runVersion = () => {
    try { return fs.readFileSync(path.join(targetDir, 'VERSION'), 'utf8').trim() } catch { return '-' }
  }

  const snapshot = async (extra = {}) => {
    const live = workerManager ? workerManager.getState() : null
    const st = readStatus(targetDir, 5, live)
    const bank = readBankInfo(targetDir)
    const settings = settingsStore ? settingsStore.get() : { billing: 'auto', bankOnly: false }
    const auth = modelProxy ? await modelProxy.checkAuth(settings.billing) : { ok: false, kinds: [] }
    return {
      ok: true,
      running: Boolean(st.running),
      pid: st.pid || null,
      connected: Boolean(st.connected),
      examSeen: Boolean(st.examSeen),
      fault: Boolean(st.fault),
      faultMessage: st.faultMessage || '',
      secure: Boolean(st.secure),
      version: runVersion(),
      bank: bank && bank.count ? bank.count : 0,
      bankSource: bank && bank.source ? bank.source : '',
      recent: st.recent || [],
      error: st.error || null,
      settings,
      authReady: Boolean(auth.ok),
      authKinds: auth.kinds || [],
      ...extra,
    }
  }

  ctx.inject(['webServer'], (webCtx) => {
    // GET：只读状态快照（显式要求宿主鉴权）
    const statusRoute = {
      kind: 'exact',
      path: '/plugin-exam/status',
      auth: 'required',
      resource: async () => jsonResponse(await snapshot({ action: 'status' })),
    }

    // POST：启停与设置变更（严格拒绝 GET 副作用）
    const ctlRoute = {
      kind: 'exact',
      path: '/plugin-exam/ctl',
      auth: 'required',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, message: 'POST only (use GET /plugin-exam/status to read)' })
        }
        try {
          const url = new URL(req.url || '/plugin-exam/ctl', 'http://localhost')
          const raw = await readBodyBuffer(req, MAX_CTL_BODY)
          let body = {}
          if (raw.length > 0) {
            try { body = JSON.parse(raw.toString('utf8')) } catch {
              return sendJson(res, 400, { ok: false, message: '无效的 JSON 请求体' })
            }
          }
          const action = String(body.action || url.searchParams.get('action') || '').trim()
          if (action === 'start') {
            const r = await workerManager.start()
            return sendJson(res, 200, await snapshot({ action, message: r.message, ctlOk: r.ok }))
          }
          if (action === 'stop') {
            const r = await workerManager.stop()
            return sendJson(res, 200, await snapshot({ action, message: r.message, ctlOk: r.ok }))
          }
          if (action === 'settings' && body.settings && typeof body.settings === 'object') {
            await settingsStore.update(body.settings)
            return sendJson(res, 200, await snapshot({ action, message: '设置已更新', ctlOk: true }))
          }
          return sendJson(res, 400, { ok: false, message: '不支持的 action（仅支持 start / stop / settings）' })
        } catch (e) {
          if (e && e.code === 'PAYLOAD_TOO_LARGE') {
            return sendJson(res, 413, { ok: false, message: '请求体过大' })
          }
          return sendJson(res, 500, { ok: false, message: String((e && e.message) || e).slice(0, 120) })
        }
      },
    }

    // POST：直接从内存 Buffer 导入题库（文件名走 ?name=）
    const importRoute = {
      kind: 'exact',
      path: '/plugin-exam/import',
      auth: 'required',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, message: 'POST only' })
        }
        try {
          const url = new URL(req.url || '/plugin-exam/import', 'http://localhost')
          const rawName = url.searchParams.get('name') || 'upload.csv'
          let decoded = rawName
          try { decoded = decodeURIComponent(rawName) } catch {}
          const safeName = path.basename(decoded).replace(/[\\/:*?"<>|]/g, '_') || 'upload.csv'

          const buf = await readBodyBuffer(req, MAX_UPLOAD)
          if (!buf.length) return sendJson(res, 400, { ok: false, message: '空文件' })

          const r = importBankBuffer(targetDir, buf, safeName)
          if (!r.ok) {
            return sendJson(res, 200, {
              ok: false,
              message: String(r.msg || '解析失败').slice(0, 120),
              bank: (readBankInfo(targetDir) || {}).count || 0,
            })
          }
          if (workerManager) workerManager.reloadBank()
          return sendJson(res, 200, { ok: true, file: safeName, imported: r.count, bank: r.count, message: r.msg })
        } catch (e) {
          if (e && e.code === 'PAYLOAD_TOO_LARGE') {
            return sendJson(res, 413, { ok: false, message: '文件超过 20 MB' })
          }
          return sendJson(res, 500, { ok: false, message: String((e && e.message) || e).slice(0, 120) })
        }
      },
    }

    try {
      const mount = () => {
        const a = webCtx.webServer.register(statusRoute)
        const b = webCtx.webServer.register(ctlRoute)
        const c = webCtx.webServer.register(importRoute)
        return () => { a(); b(); c() }
      }
      if (typeof webCtx.effect === 'function') webCtx.effect(mount, 'exam-helper: web routes')
      else mount()
    } catch (e) {
      console.warn('[exam-helper] 网页入口注册失败：' + (e && e.message))
    }
  })
}
