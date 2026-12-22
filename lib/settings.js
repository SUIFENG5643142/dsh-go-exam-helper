// 插件偏好设置管理：优先使用 DSH Go NA v1.5 私有 KV 存储（ctx.dshGo.storage），
// 卸载时由宿主自动 GC；在不支持 storage 的旧桥或测试环境中优雅回退到 targetDir/settings.json。
import fs from 'node:fs'
import path from 'node:path'

export const VALID_BILLING = new Set(['auto', 'account', 'api-key'])

export const DEFAULT_SETTINGS = Object.freeze({
  billing: 'auto',
  bankOnly: false,
  model: 'deepseek-chat',
})

const STORAGE_KEY = 'exam.settings.v1'

export function normalizeSettings (raw, base = DEFAULT_SETTINGS) {
  const next = { ...base }
  if (!raw || typeof raw !== 'object') return next
  if (typeof raw.billing === 'string' && VALID_BILLING.has(raw.billing)) {
    next.billing = raw.billing
  }
  if (typeof raw.bankOnly === 'boolean') {
    next.bankOnly = raw.bankOnly
  }
  if (typeof raw.model === 'string' && raw.model.trim().length > 0 && raw.model.trim().length <= 64) {
    next.model = raw.model.trim()
  }
  return next
}

export function createSettingsStore ({ targetDir, warn = () => {} }) {
  const filePath = path.join(targetDir, 'settings.json')
  let kv = null
  let current = { ...DEFAULT_SETTINGS }
  const listeners = new Set()

  // 启动时先同步读一次本地回退文件，避免首帧闪烁
  try {
    const text = fs.readFileSync(filePath, 'utf8')
    current = normalizeSettings(JSON.parse(text), current)
  } catch {}

  const emit = () => {
    const snap = { ...current }
    for (const fn of listeners) {
      try { fn(snap) } catch {}
    }
  }

  function writeFallbackFile (snap) {
    try {
      fs.mkdirSync(targetDir, { recursive: true })
      const tmp = filePath + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(snap, null, 2))
      fs.renameSync(tmp, filePath)
    } catch (e) {
      warn(`[exam-helper] 写入本地 settings.json 失败：${e && e.message}`)
    }
  }

  return {
    get () {
      return { ...current }
    },

    hasNativeStorage () {
      return Boolean(kv && typeof kv.get === 'function' && typeof kv.set === 'function')
    },

    async bindStorage (storage) {
      kv = storage || null
      if (!this.hasNativeStorage()) return this.get()
      try {
        const stored = await kv.get(STORAGE_KEY)
        if (stored && typeof stored === 'object') {
          current = normalizeSettings(stored, current)
          emit()
        } else {
          // 首次挂载且原生 KV 为空时，把已有本地设置同步进去
          await kv.set(STORAGE_KEY, current)
        }
      } catch (e) {
        warn(`[exam-helper] 读取 dshGo.storage 失败：${e && e.message}`)
      }
      return this.get()
    },

    unbindStorage () {
      kv = null
    },

    async update (patch) {
      const next = normalizeSettings(patch, current)
      const changed = next.billing !== current.billing || next.bankOnly !== current.bankOnly || next.model !== current.model
      current = next
      if (this.hasNativeStorage()) {
        try {
          await kv.set(STORAGE_KEY, current)
        } catch (e) {
          warn(`[exam-helper] 写入 dshGo.storage 失败，回退到本地文件：${e && e.message}`)
          writeFallbackFile(current)
        }
      } else {
        writeFallbackFile(current)
      }
      if (changed) emit()
      return this.get()
    },

    subscribe (fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}
