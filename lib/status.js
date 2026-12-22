// 结构化状态持久化（state.json）：替代旧版对 watch.log 正则解析，
// 仅在首次升级且尚无 state.json 时从旧 watch.log 迁移最近作答记录。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function stateFilePath (dir) {
  return path.join(dir, 'state.json')
}

export function lockPath () {
  return process.env.DSH_EXAM_LOCK || path.join(os.homedir(), '.dsh', 'exam-helper-watch.pid')
}

export function isAlive (pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (e) {
    if (e.code !== 'EPERM') return false
  }
  try {
    const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8')
    return cmd.includes('watch.mjs')
  } catch {
    return true
  }
}

export function readPid (dir) {
  for (const file of [lockPath(), path.join(dir, 'watcher.pid')]) {
    try {
      const n = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10)
      if (Number.isInteger(n) && n > 0) return n
    } catch {}
  }
  return null
}

// 兼容升级迁移：如果目录里只有旧版 watch.log、还没有 state.json，读出最后几条作答记录。
export function recentAnswersFromLog (dir, limit = 5) {
  let text = ''
  try {
    text = fs.readFileSync(path.join(dir, 'watch.log'), 'utf8')
  } catch {
    return []
  }
  const out = []
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const m = lines[i].match(/^\S+ 作答 (第\s*\d+\s*题\s*·\s*(?:📚\s*)?[A-F]+\??)\s*(.*?)\s*\|\s*(.*)$/)
    if (!m) continue
    const opt = m[2].replace(/\s+/g, ' ').trim()
    out.push({ title: m[1].replace(/\s+/g, ' '), subtitle: opt === '' ? m[3] : opt.slice(0, 40) })
  }
  return out
}

export function readPersistedState (dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFilePath(dir), 'utf8'))
    if (raw && typeof raw === 'object') {
      return {
        recent: Array.isArray(raw.recent) ? raw.recent : [],
        lastError: raw.lastError || null,
        updatedAt: Number(raw.updatedAt) || 0,
      }
    }
  } catch {}
  return {
    recent: recentAnswersFromLog(dir, 5),
    lastError: null,
    updatedAt: 0,
  }
}

export function savePersistedState (dir, data) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const file = stateFilePath(dir)
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(data))
    fs.renameSync(tmp, file)
  } catch {}
}

export function readStatus (dir, limit = 5, liveState = null) {
  if (liveState) {
    return {
      running: Boolean(liveState.running),
      pid: liveState.running ? liveState.pid : null,
      connected: Boolean(liveState.connected),
      examSeen: Boolean(liveState.examSeen),
      fault: Boolean(liveState.fault),
      faultMessage: liveState.faultMessage || '',
      secure: Boolean(liveState.secure),
      recent: (liveState.recent || []).slice(0, limit),
      error: liveState.lastError || null,
    }
  }
  const pid = readPid(dir)
  const running = isAlive(pid)
  const persisted = readPersistedState(dir)
  return {
    running,
    pid: running ? pid : null,
    connected: false,
    examSeen: false,
    fault: false,
    faultMessage: '',
    secure: false,
    recent: persisted.recent.slice(0, limit),
    error: persisted.lastError,
  }
}
