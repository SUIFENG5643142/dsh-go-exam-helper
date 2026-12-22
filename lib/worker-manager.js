// 受管子进程生命周期管理（替代 ctl.sh + nohup + spawnSync + watch.log 正则轮询）：
// - 通过 child_process.fork 启动 payload/watch.mjs，建立双向 Node IPC 通道；
// - 子进程不接触任何凭据，所有模型/视觉请求通过 rpc:model 转发到宿主 modelProxy；
// - 插件停用、重载或卸载时，通过 Cordis ctx.effect 优雅下发 shutdown 并关闭手机桥接。
import fs from 'node:fs'
import path from 'node:path'
import { fork } from 'node:child_process'
import { readPersistedState, savePersistedState } from './status.js'

const SHUTDOWN_GRACE_MS = 1800

export function createWorkerManager ({
  targetDir,
  modelProxy,
  settingsStore,
  ensureDeployed,
  entryScript,
  warn = () => {},
}) {
  let child = null
  let stopping = null
  const listeners = new Set()

  const persisted = readPersistedState(targetDir)
  let state = {
    running: false,
    pid: null,
    connected: false,
    examSeen: false,
    fault: false,
    faultMessage: '',
    secure: false,
    recent: Array.isArray(persisted.recent) ? persisted.recent.slice(0, 10) : [],
    lastError: persisted.lastError || null,
    bankCount: 0,
    startedAt: null,
    updatedAt: Date.now(),
  }

  const notify = () => {
    state.updatedAt = Date.now()
    const snap = getState()
    for (const fn of listeners) {
      try { fn(snap) } catch {}
    }
  }

  const persist = () => {
    savePersistedState(targetDir, {
      recent: state.recent.slice(0, 10),
      lastError: state.lastError,
      updatedAt: state.updatedAt,
    })
  }

  function getState () {
    return {
      ...state,
      recent: state.recent.map((r) => ({ ...r })),
      lastError: state.lastError ? { ...state.lastError } : null,
    }
  }

  function sendToChild (msg) {
    if (!child || !child.connected) return false
    try {
      child.send(msg)
      return true
    } catch {
      return false
    }
  }

  async function handleModelRpc (proc, msg) {
    const { id, payload = {} } = msg
    if (!id) return
    const cfg = settingsStore ? settingsStore.get() : {}
    try {
      const res = await modelProxy.chatCompletion({
        messages: payload.messages,
        model: payload.model || cfg.model || 'deepseek-chat',
        temperature: payload.temperature ?? 0,
        maxTokens: payload.maxTokens ?? 64,
        timeoutMs: payload.timeoutMs ?? 20000,
        billing: cfg.billing || 'auto',
      })
      if (proc === child && proc.connected) {
        proc.send({ type: 'rpc:model:res', id, ok: true, content: res.content, kind: res.kind })
      }
    } catch (e) {
      const message = String((e && e.message) || e)
      state.lastError = { at: new Date().toISOString().slice(11, 19), text: message.slice(0, 120) }
      persist()
      notify()
      if (proc === child && proc.connected) {
        proc.send({ type: 'rpc:model:res', id, ok: false, error: message })
      }
    }
  }

  function handleMessage (proc, msg) {
    if (proc !== child || !msg || typeof msg !== 'object') return

    if (msg.type === 'ready') {
      state.running = true
      state.pid = proc.pid || null
      if (typeof msg.bankCount === 'number') state.bankCount = msg.bankCount
      sendToChild({ type: 'config', settings: settingsStore ? settingsStore.get() : {} })
      notify()
      return
    }

    if (msg.type === 'status' && msg.state && typeof msg.state === 'object') {
      const s = msg.state
      if (typeof s.connected === 'boolean') state.connected = s.connected
      if (typeof s.examSeen === 'boolean') state.examSeen = s.examSeen
      if (typeof s.fault === 'boolean') state.fault = s.fault
      if (typeof s.faultMessage === 'string') state.faultMessage = s.faultMessage
      if (typeof s.secure === 'boolean') state.secure = s.secure
      if (typeof s.bankCount === 'number') state.bankCount = s.bankCount
      if (s.lastError) {
        state.lastError = {
          at: String(s.lastError.at || new Date().toISOString().slice(11, 19)),
          text: String(s.lastError.text || '').slice(0, 120),
        }
        persist()
      }
      notify()
      return
    }

    if (msg.type === 'answer' && msg.item) {
      const item = {
        title: String(msg.item.title || ''),
        subtitle: String(msg.item.subtitle || ''),
      }
      if (item.title) {
        state.recent = [item, ...state.recent].slice(0, 10)
        persist()
        notify()
      }
      return
    }

    if (msg.type === 'rpc:model') {
      void handleModelRpc(proc, msg)
    }
  }

  async function start () {
    if (child && child.exitCode === null && !child.killed) {
      return { ok: true, alreadyRunning: true, pid: child.pid, message: `已在运行：${child.pid}` }
    }
    if (stopping) await stopping

    if (typeof ensureDeployed === 'function') {
      ensureDeployed()
    }

    const script = entryScript || path.join(targetDir, 'watch.mjs')
    if (!fs.existsSync(script)) {
      return { ok: false, message: '运行时脚本未部署好，请重启引擎后重试' }
    }

    const cfg = settingsStore ? settingsStore.get() : {}
    const env = {
      ...process.env,
      DSH_EXAM_IPC: '1',
      DSH_EXAM_DIR: targetDir,
      DSH_EXAM_BANK_ONLY: cfg.bankOnly ? '1' : '0',
    }
    // 子进程完全不需要宿主凭据环境变量，防止泄露
    delete env.DSH_TOKEN
    delete env.DEEPSEEK_API_KEY

    const proc = fork(script, [], {
      cwd: targetDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })

    child = proc
    state.running = true
    state.pid = proc.pid || null
    state.connected = false
    state.fault = false
    state.faultMessage = ''
    state.secure = false
    state.startedAt = Date.now()
    notify()

    proc.stderr?.on('data', (chunk) => {
      const line = String(chunk || '').trim()
      if (!line) return
      warn(`[exam-helper:worker] ${line.slice(0, 160)}`)
    })

    proc.on('message', (msg) => handleMessage(proc, msg))

    proc.on('error', (err) => {
      if (proc !== child) return
      const text = String((err && err.message) || err)
      state.running = false
      state.pid = null
      state.connected = false
      state.lastError = { at: new Date().toISOString().slice(11, 19), text: text.slice(0, 120) }
      child = null
      persist()
      notify()
    })

    proc.on('exit', (code, signal) => {
      if (proc !== child) return
      const unexpected = !stopping && code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGINT'
      state.running = false
      state.pid = null
      state.connected = false
      if (unexpected) {
        state.lastError = {
          at: new Date().toISOString().slice(11, 19),
          text: `监考进程异常退出（code=${code ?? '-'} signal=${signal ?? '-'}）`,
        }
        persist()
      }
      child = null
      notify()
    })

    return { ok: true, pid: proc.pid, message: `已启动：${proc.pid}` }
  }

  async function stop () {
    if (stopping) return stopping
    const proc = child
    if (!proc || proc.exitCode !== null) {
      child = null
      if (state.running) {
        state.running = false
        state.pid = null
        state.connected = false
        notify()
      }
      return { ok: true, message: '已停止' }
    }

    stopping = new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(t1)
        clearTimeout(t2)
        if (child === proc) child = null
        state.running = false
        state.pid = null
        state.connected = false
        stopping = null
        notify()
        resolve({ ok: true, message: '已停止' })
      }

      proc.once('exit', finish)

      // 优先走 IPC 优雅停机，让子进程先关闭桥接连接，防止残留顶部悬浮条
      if (!sendToChild({ type: 'shutdown' })) {
        try { proc.kill('SIGTERM') } catch {}
      }

      const t1 = setTimeout(() => {
        if (!done && proc.exitCode === null) {
          try { proc.kill('SIGTERM') } catch {}
        }
      }, SHUTDOWN_GRACE_MS)
      if (typeof t1.unref === 'function') t1.unref()

      const t2 = setTimeout(() => {
        if (!done && proc.exitCode === null) {
          try { proc.kill('SIGKILL') } catch {}
        }
        finish()
      }, SHUTDOWN_GRACE_MS + 1200)
      if (typeof t2.unref === 'function') t2.unref()
    })

    return stopping
  }

  function pushSettings (settings) {
    sendToChild({ type: 'config', settings })
  }

  function reloadBank () {
    sendToChild({ type: 'bank:reload' })
  }

  function subscribe (fn) {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }

  const unsubSettings = settingsStore ? settingsStore.subscribe((s) => pushSettings(s)) : null

  return {
    start,
    stop,
    reloadBank,
    pushSettings,
    getState,
    subscribe,
    async dispose () {
      if (unsubSettings) unsubSettings()
      listeners.clear()
      await stop()
    },
  }
}
