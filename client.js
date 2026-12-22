// 网页界面里的答题助手（DSH 0.3.0-rc.2+ / React 19 兼容，非 immediately 加载）：
// - 常驻小胶囊（● 答题），点开后展开状态、题库导入、仅题库开关与开始 / 停止；
// - GET /plugin-exam/status 只读拉取，POST /plugin-exam/ctl 变更状态，POST /plugin-exam/import 内存上传；
// - 显式处理 0.3.0 dsh-host-webserver 的 401/403/503 鉴权响应；
// - 只依赖 react，样式全内联，不引任何宿主内部组件。
window.__ModuleLoader__.load({
  id: 'dsh-go-exam-helper',
  factory (require) {
    const React = require('react')
    const h = React.createElement
    const API_STATUS = '/plugin-exam/status'
    const API_CTL = '/plugin-exam/ctl'
    const API_IMPORT = '/plugin-exam/import'
    const zh = String((typeof navigator !== 'undefined' && navigator.language) || '').toLowerCase().startsWith('zh')
    const t = (a, b) => (zh ? a : b)

    function authErrorText (status) {
      if (status === 401) return t('未登录或会话已过期', 'Unauthorized - sign in again')
      if (status === 403) return t('无权限访问答题助手接口', 'Forbidden')
      if (status === 503) return t('宿主鉴权服务暂不可用', 'Auth service unavailable')
      return t(`请求失败（HTTP ${status}）`, `Request failed (HTTP ${status})`)
    }

    function useExam () {
      const [state, setState] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')

      const load = React.useCallback(async (signal) => {
        try {
          const r = await fetch(API_STATUS, { cache: 'no-store', credentials: 'same-origin', signal })
          if (r.ok) {
            const j = await r.json()
            setState(j)
            return
          }
          if (r.status === 401 || r.status === 403 || r.status === 503) {
            setNotice(authErrorText(r.status))
          }
        } catch (e) {
          if (e && e.name === 'AbortError') return
        }
      }, [])

      React.useEffect(() => {
        let alive = true
        let ctrl = new AbortController()
        const tick = async () => {
          if (!alive) return
          ctrl.abort()
          ctrl = new AbortController()
          await load(ctrl.signal)
        }
        tick()
        const timer = setInterval(tick, 3000)
        return () => {
          alive = false
          ctrl.abort()
          clearInterval(timer)
        }
      }, [load])

      const upload = React.useCallback(async (file) => {
        if (!file) return
        setBusy(true)
        try {
          const r = await fetch(API_IMPORT + '?name=' + encodeURIComponent(file.name), {
            method: 'POST',
            body: file,
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/octet-stream' },
          })
          if (!r.ok) {
            setNotice(authErrorText(r.status))
          } else {
            const j = await r.json().catch(() => null)
            if (j) {
              setNotice(j.ok
                ? t(`已导入 ${j.imported} 题`, `Imported ${j.imported}`)
                : t(`导入失败：${j.message || ''}`, `Import failed: ${j.message || ''}`))
            }
          }
        } catch (e) {
          setNotice(t('上传失败：' + (e && e.message), 'Upload failed'))
        } finally {
          setBusy(false)
          await load()
        }
      }, [load])

      const postCtl = React.useCallback(async (payload) => {
        setBusy(true)
        try {
          const r = await fetch(API_CTL, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          if (!r.ok) {
            setNotice(authErrorText(r.status))
          } else {
            const j = await r.json().catch(() => null)
            if (j) {
              setState(j)
              if (j.message) setNotice(j.message)
            }
          }
        } catch (e) {
          setNotice(t('操作失败：' + (e && e.message), 'Action failed'))
        } finally {
          setBusy(false)
        }
      }, [])

      return { state, busy, notice, setNotice, postCtl, upload }
    }

    function Dock () {
      const { state, busy, notice, setNotice, postCtl, upload } = useExam()
      const fileRef = React.useRef(null)
      const [open, setOpen] = React.useState(false)
      const running = Boolean(state && state.running)
      const fault = Boolean(state && state.fault)
      const bankOnly = Boolean(state && state.settings && state.settings.bankOnly)
      const bank = state && state.bank ? t(`题库 ${state.bank} 题`, `${state.bank} Qs`) : ''
      const latest = state && Array.isArray(state.recent) && state.recent[0] ? state.recent[0].title : ''

      React.useEffect(() => {
        if (!open) return undefined
        const timer = setTimeout(() => setOpen(false), 12000)
        return () => clearTimeout(timer)
      }, [open, busy, notice])

      const chip = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        border: '1px solid rgba(127,127,127,.35)',
        background: 'transparent',
        color: 'inherit',
        borderRadius: '999px',
        padding: '0 9px',
        height: '18px',
        boxSizing: 'border-box',
        fontSize: '11px',
        lineHeight: '16px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }
      const dotColor = fault ? '#d97706' : (running ? '#1a9c58' : 'rgba(127,127,127,.6)')
      const dot = h('span', {
        style: {
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          flex: 'none',
          background: dotColor,
        },
      })
      const tip = fault
        ? (state.faultMessage || t('读屏中断，请检查手机操控', 'Screen read paused - check Phone Control'))
        : running
          ? t('答题助手监考中，点开操作', 'Exam helper is watching - tap for controls')
          : t('答题助手未运行，点开操作', 'Exam helper is idle - tap for controls')

      return h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          flexWrap: 'wrap',
          minHeight: '18px',
          padding: '0 2px',
          fontSize: '11px',
          lineHeight: '18px',
        },
      },
      h('button', {
        type: 'button',
        style: chip,
        title: tip,
        onClick: () => setOpen((v) => !v),
        'aria-expanded': open ? 'true' : 'false',
      },
      dot,
      fault
        ? t('答题 · 读屏停了', 'Exam · paused')
        : running
          ? t('答题 · 监考中', 'Exam · watching')
          : t('答题', 'Exam'),
      h('span', { style: { opacity: 0.45, fontSize: '9px' } }, open ? '▲' : '▼')),
      open ? h('input', {
        ref: fileRef,
        type: 'file',
        accept: '.csv,.tsv,.txt,.json,.xlsx,.xlsm',
        style: { display: 'none' },
        onChange: (e) => {
          const f = e.target.files && e.target.files[0]
          e.target.value = ''
          if (f) upload(f)
        },
      }) : null,
      open && bank ? h('span', { style: { opacity: 0.55, whiteSpace: 'nowrap' } }, bank) : null,
      open && latest ? h('span', { style: { opacity: 0.7, whiteSpace: 'nowrap' } }, latest) : null,
      open ? h('button', {
        type: 'button',
        style: { ...chip, opacity: busy ? 0.45 : 1 },
        disabled: busy,
        onClick: () => { setNotice(''); if (fileRef.current) fileRef.current.click() },
      }, t('导入', 'Import')) : null,
      open ? h('button', {
        type: 'button',
        style: { ...chip, opacity: busy ? 0.45 : 1 },
        disabled: busy,
        onClick: () => postCtl({ action: 'settings', settings: { bankOnly: !bankOnly } }),
      }, bankOnly ? t('仅题库：开', 'Bank-only: on') : t('仅题库：关', 'Bank-only: off')) : null,
      open && !running ? h('button', {
        type: 'button',
        style: { ...chip, opacity: busy ? 0.45 : 1 },
        disabled: busy,
        onClick: () => postCtl({ action: 'start' }),
      }, t('开始', 'Start')) : null,
      open && running ? h('button', {
        type: 'button',
        style: { ...chip, opacity: busy ? 0.45 : 1 },
        disabled: busy,
        onClick: () => postCtl({ action: 'stop' }),
      }, t('停止', 'Stop')) : null,
      open && notice ? h('span', {
        style: {
          opacity: 0.65,
          maxWidth: '180px',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        },
      }, notice) : null)
    }

    return {
      inject: ['slots'],
      apply (ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'exam-helper-dock',
          order: 4,
        }, Dock))
      },
    }
  },
})
