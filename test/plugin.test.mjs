import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { ensureDeployed, readVersion } from '../lib/deploy.js'
import { importBankBuffer, readBankInfo, selfCheck } from '../lib/bankimport.js'
import { createSettingsStore } from '../lib/settings.js'
import { createModelProxy } from '../lib/model-proxy.js'
import { createWorkerManager } from '../lib/worker-manager.js'
import { registerWeb } from '../lib/web.js'
import { apply, name as PLUGIN_NAME } from '../lib/index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PAYLOAD_DIR = path.join(ROOT, 'payload')
const SAMPLE_CSV = Buffer.from(
  '序号,题干,答案A,答案B,答案C,答案D,正确答案\n' +
  '1,结售汇业务授权原则上多久一定?,每季度一次,每半年一次,每年一次,每两年一次,C\n' +
  '2,中华人民共和国的根本法是?,民法典,刑法,宪法,行政法,C\n' +
  '3,HTTP POST 常用于?,只读查询,状态变更,DNS 解析,NTP 校时,B\n',
  'utf8',
)

function mkTempDir (prefix = 'exam-helper-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function measureView (node, depth = 1) {
  if (!node || typeof node !== 'object') return { nodes: 0, maxDepth: depth - 1 }
  let nodes = typeof node.type === 'string' ? 1 : 0
  let maxDepth = nodes ? depth : depth - 1
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const m = measureView(c, depth + 1)
      nodes += m.nodes
      if (m.maxDepth > maxDepth) maxDepth = m.maxDepth
    }
  }
  return { nodes, maxDepth }
}

test('deploy: 初次部署与升级迁移用户数据（不使用 fs.cpSync）', () => {
  const tmp = mkTempDir()
  try {
    const target = path.join(tmp, 'runtime')
    const r1 = ensureDeployed({ payloadDir: PAYLOAD_DIR, targetDir: target })
    assert.equal(r1.action, 'deploy')
    assert.equal(readVersion(target), '2.0.0')
    assert.ok(fs.existsSync(path.join(target, 'watch.mjs')))
    assert.equal(fs.existsSync(path.join(target, 'ctl.sh')), false)

    // 模拟老版本升级并带走用户数据
    fs.writeFileSync(path.join(target, 'VERSION'), '1.7.16\n')
    fs.writeFileSync(path.join(target, 'bank.json'), '{"items":[{"q":"t"}]}')
    fs.writeFileSync(path.join(target, 'settings.json'), '{"bankOnly":true}')
    fs.mkdirSync(path.join(target, 'corpus', 'auto'), { recursive: true })
    fs.writeFileSync(path.join(target, 'corpus', 'auto', '1.json'), '{"ok":true}')

    const r2 = ensureDeployed({ payloadDir: PAYLOAD_DIR, targetDir: target })
    assert.equal(r2.action, 'upgrade')
    assert.equal(readVersion(target), '2.0.0')
    assert.equal(fs.readFileSync(path.join(target, 'bank.json'), 'utf8'), '{"items":[{"q":"t"}]}')
    assert.equal(fs.readFileSync(path.join(target, 'settings.json'), 'utf8'), '{"bankOnly":true}')
    assert.ok(fs.existsSync(path.join(target, 'corpus', 'auto', '1.json')))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('bankimport: importBankBuffer 内存导入与 selfCheck', () => {
  const tmp = mkTempDir()
  try {
    const bad = importBankBuffer(tmp, SAMPLE_CSV, 'notes.exe')
    assert.equal(bad.ok, false)

    const empty = importBankBuffer(tmp, Buffer.alloc(0), 'empty.csv')
    assert.equal(empty.ok, false)

    const ok = importBankBuffer(tmp, SAMPLE_CSV, 'demo.csv')
    assert.equal(ok.ok, true)
    assert.equal(ok.count, 3)

    const info = readBankInfo(tmp)
    assert.equal(info.count, 3)
    assert.equal(info.source, 'demo.csv')

    fs.writeFileSync(path.join(tmp, 'watch.mjs'), '// stub')
    const checks = selfCheck(tmp, {
      running: false,
      authStatus: { ok: true, kinds: ['account'] },
      bankOnly: false,
    })
    const cred = checks.find((c) => c.id === 'cred')
    assert.equal(cred.ok, true)
    assert.match(cred.detail, /account/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('settings: NA v1.5 ctx.dshGo.storage 持久化与本地回退', async () => {
  const tmp = mkTempDir()
  try {
    const backing = new Map()
    const mockStorage = {
      async get (k) { return backing.get(k) },
      async set (k, v) { backing.set(k, structuredClone(v)) },
    }
    const store = createSettingsStore({ targetDir: tmp })
    const seen = []
    store.subscribe((s) => seen.push(s))

    await store.bindStorage(mockStorage)
    assert.equal(store.hasNativeStorage(), true)
    await store.update({ billing: 'api-key', bankOnly: true })

    assert.equal(backing.get('exam.settings.v1').billing, 'api-key')
    assert.equal(backing.get('exam.settings.v1').bankOnly, true)
    assert.equal(seen.at(-1).billing, 'api-key')

    // 解绑后回退到本地 settings.json
    store.unbindStorage()
    await store.update({ billing: 'account' })
    const disk = JSON.parse(fs.readFileSync(path.join(tmp, 'settings.json'), 'utf8'))
    assert.equal(disk.billing, 'account')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('model-proxy: 使用 DSH 0.3.0 ctx.deepseekAuth 鉴权、401 失效回收与 candidates 自检', async () => {
  let rejected = false
  let lastReq = null
  const mockAuth = {
    candidates (req) {
      assert.equal(req.consumer, 'dsh-go-exam-helper')
      assert.deepEqual(req.destination, { path: '/chat/completions' })
      return [{ kind: 'account', configured: async () => true }]
    },
    async authorize (req) {
      lastReq = req
      return {
        kind: 'account',
        endpoint: 'https://custom.deepseek.test/chat/completions',
        headers: { 'x-dsh-auth-token': 'secret-host-token', 'x-dsh-platform': 'android' },
        async reject () { rejected = true },
      }
    },
  }

  let fetchCalledWith = null
  const proxy = createModelProxy({
    fetchImpl: async (url, init) => {
      fetchCalledWith = { url, init }
      if (init.body.includes('FORCE_401')) {
        return new Response('unauthorized', { status: 401 })
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"answer":"C","confidence":"high"}' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  proxy.bindAuth(mockAuth)

  const check = await proxy.checkAuth('auto')
  assert.equal(check.ok, true)
  assert.deepEqual(check.kinds, ['account'])

  const res = await proxy.chatCompletion({
    messages: [{ role: 'user', content: 'test' }],
    billing: 'account',
  })
  assert.equal(lastReq.billing, 'account')
  assert.equal(fetchCalledWith.url, 'https://custom.deepseek.test/chat/completions')
  assert.equal(fetchCalledWith.init.headers['x-dsh-auth-token'], 'secret-host-token')
  assert.equal(res.content, '{"answer":"C","confidence":"high"}')

  await assert.rejects(
    () => proxy.chatCompletion({ messages: [{ role: 'user', content: 'FORCE_401' }] }),
    /model HTTP 401/,
  )
  assert.equal(rejected, true)
})

test('worker-manager: 真实 fork IPC 通信、零凭据隔离、模型代理 RPC 与优雅停机', async () => {
  const tmp = mkTempDir()
  const prevToken = process.env.DSH_TOKEN
  const prevKey = process.env.DEEPSEEK_API_KEY
  process.env.DSH_TOKEN = 'should-not-leak-to-worker'
  process.env.DEEPSEEK_API_KEY = 'should-not-leak-key'

  const mockWorkerPath = path.join(tmp, 'mock-worker.mjs')
  fs.writeFileSync(mockWorkerPath, `
    const leaked = Boolean(process.env.DSH_TOKEN || process.env.DEEPSEEK_API_KEY)
    process.send({ type: 'ready', pid: process.pid, bankCount: 12 })
    process.send({ type: 'status', state: { connected: true, examSeen: true, fault: false, bankCount: 12 } })
    process.on('message', (msg) => {
      if (msg.type === 'config') {
        process.send({ type: 'rpc:model', id: 'req1', payload: { messages: [{ role: 'user', content: leaked ? 'LEAKED' : 'CLEAN' }] } })
      } else if (msg.type === 'rpc:model:res' && msg.id === 'req1') {
        process.send({ type: 'answer', item: { title: '第 1 题 · ' + msg.content, subtitle: 'IPC ok' } })
      } else if (msg.type === 'bank:reload') {
        process.send({ type: 'status', state: { bankCount: 99 } })
      } else if (msg.type === 'shutdown') {
        process.exit(0)
      }
    })
  `)

  try {
    const settingsStore = createSettingsStore({ targetDir: tmp })
    const modelProxy = {
      async chatCompletion ({ messages }) {
        assert.equal(messages[0].content, 'CLEAN', '凭据环境变量绝不能泄漏到 worker 子进程')
        return { content: 'C', kind: 'account' }
      },
      async checkAuth () { return { ok: true, kinds: ['account'] } },
    }
    const mgr = createWorkerManager({
      targetDir: tmp,
      modelProxy,
      settingsStore,
      entryScript: mockWorkerPath,
    })

    const answered = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('等待 IPC answer 超时')), 5000)
      mgr.subscribe((s) => {
        if (s.recent.length > 0 && s.recent[0].title === '第 1 题 · C') {
          clearTimeout(t)
          resolve(s)
        }
      })
    })

    const started = await mgr.start()
    assert.equal(started.ok, true)
    const snap = await answered
    assert.equal(snap.connected, true)
    assert.equal(snap.examSeen, true)

    const reloaded = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('等待 bank:reload 超时')), 3000)
      mgr.subscribe((s) => {
        if (s.bankCount === 99) {
          clearTimeout(t)
          resolve(s)
        }
      })
    })
    mgr.reloadBank()
    await reloaded

    const stopped = await mgr.stop()
    assert.equal(stopped.ok, true)
    assert.equal(mgr.getState().running, false)
    await mgr.dispose()
  } finally {
    if (prevToken === undefined) delete process.env.DSH_TOKEN
    else process.env.DSH_TOKEN = prevToken
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('web.js: DSH 0.3.0 auth: required、POST 语义与内存导入', async () => {
  const tmp = mkTempDir()
  try {
    const routes = new Map()
    let reloaded = 0
    let started = 0
    const settingsStore = createSettingsStore({ targetDir: tmp })
    const workerManager = {
      getState: () => ({ running: started > 0, pid: started > 0 ? 1234 : null, connected: false, recent: [] }),
      start: async () => { started += 1; return { ok: true, message: '已启动：1234' } },
      stop: async () => { started = 0; return { ok: true, message: '已停止' } },
      reloadBank: () => { reloaded += 1 },
    }
    const modelProxy = { checkAuth: async () => ({ ok: true, kinds: ['api-key'] }) }

    const ctx = {
      inject (deps, fn) {
        if (deps.includes('webServer')) {
          fn({
            webServer: {
              register (r) {
                routes.set(r.path, r)
                return () => routes.delete(r.path)
              },
            },
            effect (fn2) { return fn2() },
          })
        }
      },
    }

    registerWeb(ctx, { targetDir: tmp, workerManager, settingsStore, modelProxy })

    assert.equal(routes.size, 3)
    for (const r of routes.values()) {
      assert.equal(r.auth, 'required')
    }

    // GET /plugin-exam/status
    const statusRes = await routes.get('/plugin-exam/status').resource(new Request('http://localhost/plugin-exam/status'))
    const statusJson = await statusRes.json()
    assert.equal(statusJson.ok, true)
    assert.equal(statusJson.authReady, true)

    // GET /plugin-exam/ctl -> 405
    const makeReqRes = (method, url, bodyBuf) => {
      const req = new EventEmitter()
      req.method = method
      req.url = url
      req.destroy = () => {}
      let statusCode = 200
      let raw = ''
      const res = {
        writableEnded: false,
        writeHead (code) { statusCode = code },
        end (text) { raw = text; this.writableEnded = true },
      }
      queueMicrotask(() => {
        if (bodyBuf && bodyBuf.length) req.emit('data', bodyBuf)
        req.emit('end')
      })
      return { req, res, read: () => ({ statusCode, json: JSON.parse(raw) }) }
    }

    const r405 = makeReqRes('GET', '/plugin-exam/ctl', null)
    await routes.get('/plugin-exam/ctl').handler(r405.req, r405.res)
    assert.equal(r405.read().statusCode, 405)

    // POST /plugin-exam/ctl start
    const rStart = makeReqRes('POST', '/plugin-exam/ctl', Buffer.from(JSON.stringify({ action: 'start' })))
    await routes.get('/plugin-exam/ctl').handler(rStart.req, rStart.res)
    assert.equal(rStart.read().statusCode, 200)
    assert.equal(rStart.read().json.running, true)

    // POST /plugin-exam/import
    const rImp = makeReqRes('POST', '/plugin-exam/import?name=quiz.csv', SAMPLE_CSV)
    await routes.get('/plugin-exam/import').handler(rImp.req, rImp.res)
    assert.equal(rImp.read().statusCode, 200)
    assert.equal(rImp.read().json.ok, true)
    assert.equal(rImp.read().json.imported, 3)
    assert.equal(reloaded, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('index.js: 端到端 NA v1.5 集成（panel + pickFile + dock 上限校验 + settings.items + storage）', async () => {
  const tmp = mkTempDir()
  try {
    assert.equal(PLUGIN_NAME, 'dsh-go-exam-helper')
    const kv = new Map()
    const panels = new Map()
    const docks = new Map()
    const handlers = new Map()
    let settingsFn = null
    const cleanups = []

    const mockDshGo = {
      storage: {
        async get (k) { return kv.get(k) },
        async set (k, v) { kv.set(k, structuredClone(v)) },
      },
      panel (id, def) { panels.set(id, def); return () => panels.delete(id) },
      dock (id, def) { docks.set(id, def); return () => docks.delete(id) },
      settings (fn) { settingsFn = fn; return () => { settingsFn = null } },
      on (id, fn) { handlers.set(id, fn); return () => handlers.delete(id) },
      readPickedFile (handle) {
        assert.equal(handle, 'h-demo-1')
        return SAMPLE_CSV
      },
    }

    const mockCtx = {
      effect (fn) {
        const d = fn()
        if (typeof d === 'function') cleanups.push(d)
        return d
      },
      inject (deps, fn) {
        if (deps.includes('dshGo')) fn({ dshGo: mockDshGo, effect: this.effect })
        if (deps.includes('deepseekAuth')) {
          fn({
            deepseekAuth: {
              candidates: () => [{ kind: 'account', configured: async () => true }],
              authorize: async () => ({ kind: 'account', endpoint: 'https://api.deepseek.com/chat/completions', headers: {} }),
            },
            effect: this.effect,
          })
        }
      },
    }

    const runtimeDir = path.join(tmp, 'runtime')
    apply(mockCtx, { targetDir: runtimeDir })

    // 1. 面板注册 & NA v1.3 files 能力协商与降级
    const panel = panels.get('exam')
    assert.ok(panel, '应注册主面板 exam')
    const viewWithFiles = panel.view({}, { locale: 'zh-CN', features: ['files'] })
    assert.match(JSON.stringify(viewWithFiles), /pickBank/)
    const viewLegacy = panel.view({}, { locale: 'zh-CN', features: [] })
    assert.match(JSON.stringify(viewLegacy), /"action":"scan"/)

    // 2. NA v1.3 pickBank -> bankPicked
    const pickEff = panel.actions.pickBank({}, { locale: 'zh-CN' })
    assert.deepEqual(pickEff, { type: 'pickFile', action: 'bankPicked', maxFiles: 1 })
    const pickedRes = panel.actions.bankPicked({}, {
      locale: 'zh-CN',
      value: { status: 'selected', files: [{ handle: 'h-demo-1', name: 'picked.csv', bytes: SAMPLE_CSV.length }] },
    })
    assert.match(pickedRes.toast, /已导入 3 题/)
    assert.equal(readBankInfo(runtimeDir).count, 3)

    // 3. NA v1.5 Dock 严格满足节点/深度/字节上限（<=24 nodes, depth<=4, <=12288 bytes）
    const dock = docks.get('exam-dock')
    assert.ok(dock, '应注册原生 Dock exam-dock')
    const dockView = dock.view({}, { locale: 'zh-CN', features: ['files'] })
    const metrics = measureView(dockView)
    const dockBytes = Buffer.byteLength(JSON.stringify(dockView), 'utf8')
    assert.ok(metrics.nodes <= 24, `Dock 节点数 ${metrics.nodes} 超过上限 24`)
    assert.ok(metrics.maxDepth <= 4, `Dock 深度 ${metrics.maxDepth} 超过上限 4`)
    assert.ok(dockBytes <= 12288, `Dock 字节数 ${dockBytes} 超过上限 12288`)

    // 4. NA v1.5 settings.items 状态推送与切换持久化
    assert.ok(typeof settingsFn === 'function')
    const emitted = []
    const unsubSettings = settingsFn({}, (val) => emitted.push(val))
    assert.deepEqual(emitted[0], {
      'exam-billing': { value: 'auto' },
      'exam-bank-only': { checked: false },
    })

    await handlers.get('exam-billing')({}, { locale: 'zh-CN', value: 'api-key' })
    await handlers.get('exam-bank-only')({}, { locale: 'zh-CN', value: true })
    assert.deepEqual(emitted.at(-1), {
      'exam-billing': { value: 'api-key' },
      'exam-bank-only': { checked: true },
    })
    assert.equal(kv.get('exam.settings.v1').billing, 'api-key')
    assert.equal(kv.get('exam.settings.v1').bankOnly, true)

    unsubSettings()
    for (const c of cleanups) await c()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('client.js: 在 DSH 0.3.0 模块加载器下正确注册 conversation.composer.dock', () => {
  const code = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  let loaded = null
  const sandbox = {
    navigator: { language: 'zh-CN' },
    window: {
      __ModuleLoader__: {
        load (def) { loaded = def },
      },
    },
  }
  vm.runInNewContext(code, sandbox)
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-go-exam-helper')

  const fakeReact = {
    createElement: () => null,
    useState: (v) => [v, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
  }
  const mod = loaded.factory((id) => {
    assert.equal(id, 'react')
    return fakeReact
  })
  assert.deepEqual(Array.from(mod.inject), ['slots'])

  const registered = []
  mod.apply({
    slots: {
      inject (slotName, fn) {
        assert.equal(slotName, 'conversation.composer.dock')
        fn()
      },
      register (meta, Comp) {
        registered.push({ meta, Comp })
        return () => {}
      },
    },
  })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].meta.id, 'exam-helper-dock')
  assert.equal(typeof registered[0].Comp, 'function')
})
