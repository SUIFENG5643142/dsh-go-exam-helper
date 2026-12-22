// 题库导入：把用户选中的 csv/tsv/json/txt/xlsx 解析成 bank.json 放进运行目录。
// 支持三种入口：
//   1. NA v1.3 系统文件选择器（pickFile → readPickedFile 直接传 Buffer，无需读 /sdcard）；
//   2. 网页端上传（直接传 Buffer，不落地临时目录）；
//   3. 旧版 App / 大文件（>8 MB）降级：扫描手机下载目录或手动输入路径。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseBankFile, summarizeParse } from '../payload/lib/bankfile.mjs'

export const EXTS = new Set(['.csv', '.tsv', '.json', '.txt', '.xlsx', '.xlsm'])
export const MAX_SIZE = 20 * 1024 * 1024

export function bankPath (targetDir) {
  return path.join(targetDir, 'bank.json')
}

/** 现有题库的概况：没导入过就是 null。按 mtime 缓存，避免重复解析大 JSON。 */
let bankInfoCache = { file: '', mtime: -1, info: null }
export function readBankInfo (targetDir) {
  const file = bankPath(targetDir)
  let mtime = -1
  try { mtime = fs.statSync(file).mtimeMs } catch { return null }
  if (bankInfoCache.file === file && bankInfoCache.mtime === mtime) return bankInfoCache.info
  let info = null
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const items = Array.isArray(raw.items) ? raw.items : []
    info = { count: items.length, source: raw.source || path.basename(file), builtAt: raw.builtAt || '', file }
  } catch {
    info = null
  }
  bankInfoCache = { file, mtime, info }
  return info
}

function scanDir (dir, depth, out, b) {
  if (!b) b = budgets()
  if (b.dirs++ > 600 || b.files > 6000 || Date.now() > b.until) return
  let names
  try { names = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const d of names) {
    if (out.length > 200) return
    const full = path.join(dir, d.name)
    if (d.isDirectory()) {
      if (depth > 0 && !d.name.startsWith('.')) scanDir(full, depth - 1, out, b)
      continue
    }
    b.files++
    const ext = path.extname(d.name).toLowerCase()
    if (!EXTS.has(ext)) continue
    if (d.name === 'bank.json') continue
    try {
      const st = fs.statSync(full)
      if (st.size > 0 && st.size < MAX_SIZE) out.push({ file: full, name: d.name, size: st.size, mtime: st.mtimeMs })
    } catch {}
  }
}

/** 轻量校验：真的能解析出题目才算候选。按 文件+mtime 缓存。 */
const verified = new Map()
function looksLikeBank (f) {
  const key = f.file + ':' + f.mtime
  if (verified.has(key)) return verified.get(key)
  let ok = false
  try {
    const { items } = parseBankFile(fs.readFileSync(f.file), f.name)
    ok = items.length >= 3
  } catch {}
  verified.set(key, ok)
  if (verified.size > 50) verified.clear()
  return ok
}

const SKIP_TOP = new Set(['Android', 'DCIM', 'Movies', 'Music', 'Pictures', 'Alarms', 'Ringtones',
  'Notifications', 'Podcasts', 'TTS', 'Fonts', 'Sounds', 'Recordings'])

function budgets () {
  return { dirs: 0, files: 0, until: Date.now() + 2500 }
}

let scanCache = { key: '', at: 0, list: null }
const SCAN_TTL = 60_000

export function scanCandidates (targetDir, limit = 6, { validate = false, force = false } = {}) {
  const key = targetDir + '|' + limit + '|' + validate
  const now = Date.now()
  if (!force && scanCache.list && scanCache.key === key && now - scanCache.at < SCAN_TTL) return scanCache.list
  const out = []
  const b = budgets()
  const roots = [
    '/sdcard/Download',
    '/sdcard/Downloads',
    '/sdcard/Documents',
    path.join(os.homedir(), 'Download'),
    path.join(os.homedir(), 'Documents'),
    targetDir,
  ]
  for (const d of new Set(roots)) scanDir(d, 3, out, b)
  let tops = []
  try { tops = fs.readdirSync('/sdcard', { withFileTypes: true }).filter((d) => d.isDirectory()) } catch {}
  for (const d of tops) {
    if (SKIP_TOP.has(d.name) || d.name.startsWith('.')) continue
    scanDir(path.join('/sdcard', d.name), 2, out, b)
  }
  const seen = new Set()
  const list = out
    .sort((a, b) => b.mtime - a.mtime)
    .filter((f) => {
      const k = f.name + ':' + f.size
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
  const final = (validate ? list.filter(looksLikeBank) : list).slice(0, limit)
  scanCache = { key, at: Date.now(), list: final }
  return final
}

export function formatSize (n) {
  if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  if (n > 1024) return Math.round(n / 1024) + ' KB'
  return n + ' B'
}

export function formatTime (ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 直接从内存 Buffer / Uint8Array 解析并写入 bank.json（NA v1.3 pickFile 与 Web 上传共用）。
 * 返回 { ok, msg, count, stats }
 */
export function importBankBuffer (targetDir, rawBuf, rawName = 'bank.csv') {
  const safeName = path.basename(String(rawName || 'bank.csv')).replace(/[\\/:*?"<>|]/g, '_') || 'bank.csv'
  const ext = path.extname(safeName).toLowerCase()
  if (!EXTS.has(ext)) {
    return { ok: false, msg: '不支持这种文件类型：' + (ext || '无扩展名'), count: 0 }
  }
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || [])
  if (buf.length === 0) return { ok: false, msg: '文件是空的', count: 0 }
  if (buf.length > MAX_SIZE) {
    return { ok: false, msg: `文件太大（${formatSize(buf.length)}，上限 20 MB）`, count: 0 }
  }
  const { items, stats } = parseBankFile(buf, safeName)
  if (!items.length) {
    return { ok: false, msg: (stats.fatal ? stats.fatal + '；' : '') + '没有解析出题目', count: 0, stats }
  }
  const noAnswer = (stats.skipped || []).filter((s) => s.reason === '答案对不上任何选项').length
  const payload = {
    builtAt: new Date().toISOString(),
    source: safeName,
    count: items.length,
    items,
  }
  try {
    fs.mkdirSync(targetDir, { recursive: true })
    const tmp = bankPath(targetDir) + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(payload))
    fs.renameSync(tmp, bankPath(targetDir))
    bankInfoCache = { file: '', mtime: -1, info: null }
  } catch (e) {
    return { ok: false, msg: '写入失败：' + (e && e.message), count: 0, stats }
  }
  const msg = summarizeParse(stats) + (noAnswer ? `（这份文件有 ${noAnswer} 行没写正确答案，已跳过）` : '')
  return { ok: true, msg, count: items.length, stats }
}

/** 从本地文件路径解析并写入 bank.json；返回 { ok, msg, count, stats } */
export function importBankFile (targetDir, file) {
  const ext = path.extname(file).toLowerCase()
  if (!EXTS.has(ext)) return { ok: false, msg: '不支持这种文件类型：' + (ext || '无扩展名'), count: 0 }
  try {
    const st = fs.statSync(file)
    if (st.size > MAX_SIZE) return { ok: false, msg: `文件太大（${formatSize(st.size)}，上限 20 MB）`, count: 0 }
    if (st.size === 0) return { ok: false, msg: '文件是空的', count: 0 }
  } catch (e) {
    return { ok: false, msg: '读不到文件：' + (e && e.message), count: 0 }
  }
  let buf
  try { buf = fs.readFileSync(file) } catch (e) { return { ok: false, msg: '读不到文件：' + (e && e.message), count: 0 } }
  return importBankBuffer(targetDir, buf, path.basename(file))
}

/** 面板上的自检项：使用宿主 deepseekAuth 结果与受管运行时状态，不再查 ctl.sh 或 .credentials.yaml */
export function selfCheck (targetDir, { running, authStatus, bankOnly = false } = {}) {
  const items = []
  const entry = path.join(targetDir, 'watch.mjs')
  items.push({
    id: 'deploy',
    label: '运行时已部署',
    ok: fs.existsSync(entry),
    hint: '重启 DSH Go 引擎会自动部署；仍失败就看 plugin-err.log',
  })
  items.push({
    id: 'bridge',
    label: '手机桥接可用',
    ok: fs.existsSync('/var/lib/dsh-app/phone/bridge.json'),
    hint: '在 DSH Go 设置里打开「手机操控」，并允许无障碍',
  })

  const authOk = authStatus ? Boolean(authStatus.ok) : false
  const authDetail = authOk
    ? (authStatus.kinds && authStatus.kinds.length ? `已就绪（${authStatus.kinds.join(' / ')}）` : '已就绪')
    : (bankOnly ? '仅本地题库模式（未配置模型）' : '未配置')
  items.push({
    id: 'cred',
    label: '模型鉴权（deepseekAuth）',
    ok: bankOnly ? true : authOk,
    detail: authDetail,
    hint: '在 DSH 设置 → 模型里登录 DeepSeek 账号或配置 API Key',
  })

  const bank = readBankInfo(targetDir)
  items.push({
    id: 'bank',
    label: '题库',
    ok: !!bank && bank.count > 0,
    detail: bank ? `${bank.count} 题` : (bankOnly ? '未导入（仅题库模式必须导入）' : '未导入（可只用模型）'),
    hint: '点「选择本地题库」导入 csv / xlsx / json 题库',
  })
  items.push({
    id: 'notify',
    label: '通知横幅',
    ok: null,
    detail: '建议设为「横幅」，否则答案只在通知栏',
    hint: '设置 → 通知 → DSH Go → 横幅/紧急',
  })
  if (running !== undefined) {
    items.push({ id: 'run', label: '后台监考', ok: !!running, detail: running ? '运行中' : '未开始' })
  }
  return items
}
