// 宿主侧模型鉴权与代理请求：
// 1. 优先通过 DSH 0.3.0-rc.2+ 的 ctx.deepseekAuth.authorize(...) 拿合法部署地址与请求头；
//    同时尊重 authorization.revoked（登出中止）与 HTTP 401 时的 authorization.reject()（失效清理）；
// 2. 无 deepseekAuth 服务时（独立测试 / 环境变量运行），回退到 DEEPSEEK_API_KEY / DSH_TOKEN，
//    不再硬编码正则抓取 ~/.dsh/.credentials.yaml；
// 3. 所有凭据只停留在宿主进程，不向 worker 子进程泄露。

const CONSUMER = 'dsh-go-exam-helper'
const DEFAULT_BASE_URL = 'https://api.deepseek.com'
const CHAT_PATH = '/chat/completions'

function envFallbackAuth (billing = 'auto') {
  const baseURL = (process.env.DEEPSEEK_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '')
  const apiKey = (process.env.DEEPSEEK_API_KEY || '').trim()
  const dshToken = (process.env.DSH_TOKEN || '').trim()

  const useApiKey = () => apiKey ? {
    kind: 'api-key',
    endpoint: baseURL + CHAT_PATH,
    headers: { Authorization: 'Bearer ' + apiKey },
    source: 'env:DEEPSEEK_API_KEY',
  } : null

  const useAccount = () => dshToken ? {
    kind: 'account',
    endpoint: baseURL + CHAT_PATH,
    headers: { 'x-dsh-auth-token': dshToken },
    source: 'env:DSH_TOKEN',
  } : null

  if (billing === 'api-key') return useApiKey()
  if (billing === 'account') return useAccount()
  return useApiKey() || useAccount()
}

function combineSignals (timeoutMs, revokedSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (!revokedSignal) return timeoutSignal
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, revokedSignal])
  }
  return timeoutSignal
}

export function createModelProxy ({ fetchImpl = fetch, warn = () => {} } = {}) {
  let deepseekAuth = null

  function buildAuthRequest (billing = 'auto') {
    return {
      consumer: CONSUMER,
      accepts: ['account', 'api-key'],
      billing,
      destination: { path: CHAT_PATH },
    }
  }

  return {
    bindAuth (service) {
      deepseekAuth = service || null
    },

    unbindAuth (service) {
      if (!service || deepseekAuth === service) deepseekAuth = null
    },

    hasHostAuth () {
      return Boolean(deepseekAuth && typeof deepseekAuth.authorize === 'function')
    },

    /** 供自检面板检查凭据是否就绪，不触发外部网络请求，也不读取 .credentials.yaml 文件。 */
    async checkAuth (billing = 'auto') {
      if (this.hasHostAuth()) {
        try {
          if (typeof deepseekAuth.candidates === 'function') {
            const list = deepseekAuth.candidates(buildAuthRequest(billing)) || []
            const configuredKinds = []
            for (const c of list) {
              if (!c || 'unresolved' in c) continue
              if (typeof c.configured === 'function' && await c.configured()) {
                configuredKinds.push(c.kind)
              }
            }
            if (configuredKinds.length > 0) {
              return { ok: true, source: 'deepseekAuth', kinds: configuredKinds }
            }
          } else {
            const auth = await deepseekAuth.authorize(buildAuthRequest(billing))
            if (auth) return { ok: true, source: 'deepseekAuth', kinds: [auth.kind] }
          }
        } catch (e) {
          warn(`[exam-helper] deepseekAuth 自检异常：${e && e.message}`)
          return { ok: false, source: 'deepseekAuth', error: String((e && e.message) || e) }
        }
      }

      const fb = envFallbackAuth(billing)
      if (fb) return { ok: true, source: fb.source, kinds: [fb.kind] }

      return {
        ok: false,
        source: this.hasHostAuth() ? 'deepseekAuth' : 'none',
        kinds: [],
      }
    },

    async resolveAuthorization (billing = 'auto', signal) {
      if (this.hasHostAuth()) {
        const auth = await deepseekAuth.authorize(buildAuthRequest(billing), signal)
        if (auth) return auth
      }
      const fb = envFallbackAuth(billing)
      if (fb) return fb
      throw new Error('没有可用的模型凭据：请在 DSH 设置 → 模型中登录 DeepSeek 账号或配置 API Key')
    },

    /**
     * 供 IPC worker 调用的统一聊天/视觉补全入口。
     * @param {{ messages: Array, model?: string, temperature?: number, maxTokens?: number, timeoutMs?: number, billing?: string }} params
     */
    async chatCompletion ({ messages, model = 'deepseek-chat', temperature = 0, maxTokens = 64, timeoutMs = 20000, billing = 'auto' }) {
      if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error('messages 不能为空')
      }
      const auth = await this.resolveAuthorization(billing)
      const signal = combineSignals(timeoutMs, auth.revoked)
      const headers = {
        ...auth.headers,
        'Content-Type': 'application/json',
      }
      const res = await fetchImpl(auth.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          temperature,
          max_tokens: maxTokens,
          messages,
        }),
        signal,
      })

      if (res.status === 401 && typeof auth.reject === 'function') {
        try { await auth.reject() } catch {}
      }
      if (!res.ok) {
        const snippet = await res.text().catch(() => '')
        throw new Error(`model HTTP ${res.status}${snippet ? ' ' + snippet.slice(0, 120) : ''}`)
      }
      const j = await res.json()
      const content = String(j?.choices?.[0]?.message?.content ?? '').trim()
      return { content, kind: auth.kind, model }
    },
  }
}
