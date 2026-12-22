// 答题助手插件 v2.0（DSH 0.3.0-rc.2+ & DSH Go NA v1.5）：
// - 宿主侧通过 ctx.deepseekAuth 统一代理模型鉴权与请求，worker 子进程零凭据；
// - 用受管 IPC 子进程（child_process.fork）替代 ctl.sh / spawnSync / watch.log 正则解析；
// - 原生端全面升级至 NA v1.3 files（系统文件选择器）+ NA v1.5 composer.docks / settings.items / ctx.dshGo.storage；
// - 网页端升级至 dsh-host-webserver auth: 'required' 与 POST 语义。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDeployed } from './deploy.js'
import { readStatus } from './status.js'
import { registerWeb } from './web.js'
import { createSettingsStore, VALID_BILLING } from './settings.js'
import { createModelProxy } from './model-proxy.js'
import { createWorkerManager } from './worker-manager.js'
import {
  scanCandidates,
  importBankFile,
  importBankBuffer,
  readBankInfo,
  selfCheck,
  formatSize,
  formatTime,
} from './bankimport.js'

export const name = 'dsh-go-exam-helper'

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PAYLOAD_DIR = path.join(PLUGIN_DIR, 'payload')
const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8')).version } catch { return '?' }
})()

function resolveTargetDir () {
  return process.env.DSH_EXAM_DIR || path.join(os.homedir(), '.dsh', 'dsh-go', 'exam-helper')
}

function billingLabel (billing, en) {
  if (billing === 'account') return en ? 'DeepSeek account' : 'DeepSeek 账号'
  if (billing === 'api-key') return en ? 'DeepSeek API key' : 'DeepSeek API Key'
  return en ? 'Auto (follow route)' : '自动（跟随路由）'
}

export function apply (ctx, options = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return

  const targetDir = options.targetDir || resolveTargetDir()
  const runVersion = () => {
    try { return fs.readFileSync(path.join(targetDir, 'VERSION'), 'utf8').trim() } catch { return '-' }
  }

  let lastImport = null
  const warn = (msg) => console.warn(msg)

  const deploy = () => {
    try {
      return ensureDeployed({ payloadDir: PAYLOAD_DIR, targetDir, warn })
    } catch (e) {
      warn('[exam-helper] 部署失败：' + (e && e.message))
      return { action: 'error', error: e }
    }
  }

  const settingsStore = createSettingsStore({ targetDir, warn })
  const modelProxy = createModelProxy({ fetchImpl: options.fetchImpl, warn })
  const workerManager = createWorkerManager({
    targetDir,
    modelProxy,
    settingsStore,
    ensureDeployed: deploy,
    entryScript: options.entryScript,
    warn,
  })

  // Cordis 4 生命周期回收：停用、重载或卸载插件时优雅停掉受管子进程，避免残留顶部悬浮条
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { void workerManager.dispose() }, 'exam-helper: worker lifecycle')
  }

  // 挂载 DSH 0.3.0-rc.2+ 的宿主模型鉴权服务（ctx.deepseekAuth）
  ctx.inject(['deepseekAuth'], (authCtx) => {
    modelProxy.bindAuth(authCtx.deepseekAuth)
    if (typeof authCtx.effect === 'function') {
      authCtx.effect(() => () => modelProxy.unbindAuth(authCtx.deepseekAuth), 'exam-helper: deepseekAuth')
    }
  })

  async function doStart (event) {
    const en = String((event && event.locale) || '').startsWith('en')
    const r = await workerManager.start()
    return { toast: r.message || (r.ok ? (en ? 'Started' : '已启动') : (en ? 'Start failed' : '启动失败')), refresh: true }
  }

  async function doStop (event) {
    const en = String((event && event.locale) || '').startsWith('en')
    const r = await workerManager.stop()
    return { toast: r.message || (en ? 'Stopped' : '已停止'), refresh: true }
  }

  function doImportPath (event) {
    const en = String((event && event.locale) || '').startsWith('en')
    const raw = event && event.value
    let p = ''
    if (typeof raw === 'string') p = raw
    else if (raw && typeof raw === 'object') {
      p = raw.manualPath || raw.path || Object.values(raw).find((v) => typeof v === 'string') || ''
    }
    p = String(p || '').trim().replace(/^file:\/\//, '')
    if (!p) return { toast: en ? 'Paste a file path first' : '请先填文件路径', refresh: true }
    if (!fs.existsSync(p)) return { toast: (en ? 'Not found: ' : '找不到这个文件：') + p.slice(0, 40), refresh: true }
    const r = importBankFile(targetDir, p)
    lastImport = { ok: r.ok, msg: r.msg, file: path.basename(p) }
    if (!r.ok) return { toast: (en ? 'Import failed: ' : '导入失败：') + String(r.msg).slice(0, 40), refresh: true }
    workerManager.reloadBank()
    return { toast: (en ? 'Imported ' : '已导入 ') + r.count + (en ? ' Qs' : ' 题'), refresh: true }
  }

  function doImportCandidate (event) {
    const en = String((event && event.locale) || '').startsWith('en')
    const want = event && event.value && (event.value.file || event.value.value)
    if (!want) return { toast: en ? 'Tap a file in the list below' : '请点下面列表里的文件名导入', refresh: true }
    const r = importBankFile(targetDir, want)
    lastImport = { ok: r.ok, msg: r.msg, file: path.basename(want) }
    if (!r.ok) return { toast: (en ? 'Import failed: ' : '导入失败：') + String(r.msg).slice(0, 40), refresh: true }
    workerManager.reloadBank()
    return { toast: (en ? 'Imported ' : '已导入 ') + r.count + (en ? ' Qs' : ' 题'), refresh: true }
  }

  function handlePickedBank (dshGo, event) {
    const en = String((event && event.locale) || '').startsWith('en')
    const val = event && event.value
    if (!val || val.status === 'cancelled') {
      return { toast: en ? 'Cancelled' : '已取消选择' }
    }
    if (val.status !== 'selected' || !Array.isArray(val.files) || val.files.length === 0) {
      return { toast: en ? 'File pick failed' : '选择文件失败', refresh: true }
    }
    const file = val.files[0]
    try {
      const bytes = dshGo.readPickedFile(file.handle)
      const r = importBankBuffer(targetDir, bytes, file.name)
      lastImport = { ok: r.ok, msg: r.msg, file: file.name }
      if (!r.ok) {
        return { toast: (en ? 'Import failed: ' : '导入失败：') + String(r.msg).slice(0, 40), refresh: true }
      }
      workerManager.reloadBank()
      return { toast: (en ? 'Imported ' : '已导入 ') + r.count + (en ? ' Qs' : ' 题'), refresh: true }
    } catch (e) {
      return { toast: (en ? 'Read failed: ' : '读取文件失败：') + String((e && e.message) || e).slice(0, 32), refresh: true }
    }
  }

  // 只有在 DSH Go 宿主中才部署并注册原生界面
  ctx.inject(['dshGo'], (goCtx) => {
    deploy()

    // 绑定 NA v1.5 私有 KV 存储（旧桥无 storage 时自动回退本地 settings.json）
    try {
      const storage = goCtx.dshGo.storage
      if (storage) {
        void settingsStore.bindStorage(storage)
        if (typeof goCtx.effect === 'function') {
          goCtx.effect(() => () => settingsStore.unbindStorage(), 'exam-helper: storage')
        }
      }
    } catch {}

    const guard = (what, fn) => {
      try {
        return fn()
      } catch (e) {
        try { fs.appendFileSync(path.join(targetDir, 'plugin-err.log'), `${new Date().toISOString()} ${what}: ${e && e.message}\n`) } catch {}
        warn(`[exam-helper] ${what} 注册失败：` + (e && e.message))
      }
    }

    // 1. 主面板（NA v1.3 files 系统文件选择器 + 自动降级）
    guard('panel', () => goCtx.dshGo.panel('exam', {
      view: (scope, caps) => {
        const en = String((caps && caps.locale) || '').startsWith('en')
        const t = (zh, eng) => (en ? eng : zh)
        const hasFiles = Boolean(caps && Array.isArray(caps.features) && caps.features.includes('files'))

        const actionItems = [
          { label: t('开始', 'Start'), action: 'start', style: 'primary', icon: 'play' },
          { label: t('停止', 'Stop'), action: 'stop', icon: 'stop' },
        ]
        if (hasFiles) {
          actionItems.push({ label: t('选择本地题库', 'Pick bank'), action: 'pickBank', icon: 'file' })
        } else {
          actionItems.push({ label: t('重新扫描题库', 'Rescan'), action: 'scan', icon: 'refresh' })
        }

        const children = [
          { type: 'metric', label: t('当前状态', 'Status'), value: { $: 'data.state' }, tone: { $: 'data.tone' }, caption: { $: 'data.caption' } },
          { type: 'steps', items: { $: 'data.steps' } },
          { type: 'callout', text: { $: 'data.tip' }, tone: { $: 'data.tipTone' } },
          { type: 'callout', text: { $: 'data.faultHint' }, tone: 'warn' },
          { type: 'actions', items: actionItems },
          { type: 'text', text: t('运行模式与题库', 'Mode & answer bank') },
          { type: 'text', text: { $: 'data.modeLine' }, tone: 'muted' },
          { type: 'text', text: { $: 'data.bankLine' }, tone: 'muted' },
          {
            type: 'actions',
            items: [
              { label: t('切换「仅用本地题库」', 'Toggle bank-only'), action: 'toggleBankOnly', icon: 'book' },
            ],
          },
        ]

        if (!hasFiles) {
          children.push(
            { type: 'callout', text: { $: 'data.scanHint' }, tone: { $: 'data.scanHintTone' } },
            { type: 'list', items: { $: 'data.candidates' } },
          )
        }

        children.push(
          {
            type: 'collapsible',
            label: hasFiles
              ? t('大文件（>8 MB）或按路径导入', 'Large file (>8 MB) or import by path')
              : t('手动指定文件路径', 'Pick a file by path'),
            expanded: !hasFiles,
            children: [
              {
                type: 'form',
                label: t('手动指定文件', 'Pick a file by path'),
                children: [
                  { type: 'textField', label: t('文件完整路径（可长按粘贴）', 'Full path'), bind: 'data.manualPath', placeholder: '/sdcard/Download/题库.csv' },
                ],
                submit: 'importPath',
                submitLabel: t('导入这个文件', 'Import this file'),
              },
            ],
          },
          {
            type: 'collapsible',
            label: t('题库格式建议（点开看例子）', 'Bank format (tap to expand)'),
            expanded: false,
            children: [
              { type: 'text', text: t('支持 csv / tsv / xlsx / json / 纯文本；有表头最好。表头认这些名字：题干、答案A…答案F、正确答案。', 'csv/tsv/xlsx/json/txt. Header names: 题干, 答案A…F, 正确答案.') },
              {
                type: 'codeBlock',
                language: 'csv',
                code: '序号,题干,答案A,答案B,答案C,答案D,正确答案\n1,结售汇业务授权原则上多久一定?,每季度一次,每半年一次,每年一次,每两年一次,C',
              },
            ],
          },
          { type: 'text', text: { $: 'data.checksSummary' }, tone: 'muted' },
          { type: 'keyValue', items: { $: 'data.checks' } },
          { type: 'text', text: t(`版本 ${PKG_VERSION}（运行 ${runVersion()} · IPC）`, `Version ${PKG_VERSION} (runtime ${runVersion()} · IPC)`), tone: 'muted' },
          { type: 'text', text: t('最近作答', 'Recent answers') },
          { type: 'list', items: { $: 'data.recent' } },
        )

        return {
          v: 2,
          type: 'stack',
          title: t('答题助手', 'Exam helper'),
          children,
        }
      },
      data: (scope, emit, caps) => {
        const en = String((caps && caps.locale) || '').startsWith('en')
        const t = (zh, eng) => (en ? eng : zh)
        const hasFiles = Boolean(caps && Array.isArray(caps.features) && caps.features.includes('files'))
        let alive = true

        const push = async () => {
          if (!alive) return
          const settings = settingsStore.get()
          const s = readStatus(targetDir, 5, workerManager.getState())
          const authStatus = await modelProxy.checkAuth(settings.billing)
          if (!alive) return
          const all = selfCheck(targetDir, { running: s.running, authStatus, bankOnly: settings.bankOnly })
          const bank = readBankInfo(targetDir)
          const hasBank = Boolean(bank && bank.count)
          const candidates = hasFiles ? [] : scanCandidates(targetDir, 4, { validate: true })
          const bad = all.filter((c) => c.ok === false && c.id !== 'run')

          let tip
          let tipTone = 'info'
          if (!fs.existsSync(path.join(targetDir, 'watch.mjs'))) {
            tip = t('运行时还没部署好，重启一次引擎会自动装好。', 'Not deployed yet - restart the engine once.')
            tipTone = 'bad'
          } else if (bad.length) {
            tip = t('还差：', 'Missing: ') + bad.map((c) => c.label + '（' + c.hint + '）').join('；')
            tipTone = 'warn'
          } else if (!hasBank && settings.bankOnly) {
            tip = t('当前为「仅用本地题库」模式，请先导入题库文件。', 'Bank-only mode is on - import a bank file first.')
            tipTone = 'warn'
          } else if (!hasBank) {
            tip = t('未导入题库也可直接使用（模型自动作答）；如需标准答案，点「选择本地题库」导入。', 'Works without a bank; tap Pick bank to import official answers.')
          } else if (!s.running) {
            tip = t('一切就绪：打开考试页，再点「开始」。', 'All set - open the exam page, then tap Start.')
            tipTone = 'good'
          } else {
            tip = t('正在盯屏（IPC 受管模式）：切到下一题即弹答案。', 'Watching (managed IPC): switch to the next question.')
            tipTone = 'good'
          }

          const steps = [
            { label: t('点「开始」', 'Tap Start'), status: s.running ? 'done' : 'current', detail: s.running ? undefined : t('先开始盯屏，再切去考试页都行', 'Start first, then switch to the exam') },
            { label: t('打开考试页', 'Open exam page'), status: s.running ? (s.recent.length ? 'done' : 'current') : 'todo' },
            {
              label: t('看横幅拿答案', 'Read banner'),
              status: s.running ? (s.recent.length ? 'done' : 'current') : 'todo',
              detail: s.recent.length ? (s.recent[0].title + ' ' + (s.recent[0].subtitle || '')).trim() : undefined,
            },
          ]

          const faultHint = s.fault
            ? (s.faultMessage || t('读屏会话被系统停止了：请在 设置 → 手机操控 关闭再打开。', 'Phone control session stopped. Toggle Settings > Phone control off and on.'))
            : ''

          emit({
            state: s.fault
              ? t('读屏中断', 'Paused')
              : s.running
                ? (s.connected ? t('监考中', 'Watching') : t('连接桥接中', 'Connecting'))
                : t('未运行', 'Stopped'),
            tone: s.fault ? 'warn' : (s.running ? 'good' : 'info'),
            caption: s.running ? (s.pid ? 'pid ' + s.pid : '') : t('点下面的「开始」', 'Tap Start below'),
            steps,
            tip,
            tipTone,
            faultHint,
            modeLine: t(
              `模型凭据：${billingLabel(settings.billing, false)} · 仅用本地题库：${settings.bankOnly ? '开启' : '关闭'}`,
              `Auth: ${billingLabel(settings.billing, true)} · Bank-only: ${settings.bankOnly ? 'on' : 'off'}`,
            ),
            bankLine: hasBank
              ? t(`已导入 ${bank.count} 题（${bank.source}）`, `${bank.count} questions (${bank.source})`)
              : t('未导入题库', 'No bank imported'),
            scanHint: candidates.length
              ? t(`发现 ${candidates.length} 个题库文件，点任意一条导入`, `${candidates.length} bank file(s) found - tap to import`)
              : t('没找到题库文件：放到手机「下载」目录后点「重新扫描题库」', 'No bank file found in Downloads'),
            scanHintTone: candidates.length ? 'info' : 'warn',
            candidates: candidates.length
              ? candidates.map((c) => ({
                  title: (hasBank ? t('切换到：', 'Use: ') : t('导入：', 'Import: ')) + c.name,
                  trailing: t('导入', 'Import'),
                  tone: 'info',
                  icon: 'download',
                  subtitle: `${path.basename(path.dirname(c.file))} · ${formatSize(c.size)} · ${formatTime(c.mtime)}`,
                  action: { id: 'import', args: { file: c.file } },
                }))
              : [{
                  title: t('下载目录里没有题库文件', 'No bank file in Downloads'),
                  subtitle: t('把 csv / txt / json 放进手机「下载」目录，再点「重新扫描题库」', 'Put a csv/txt/json into Downloads, then Rescan'),
                }],
            manualPath: '',
            checksSummary: bad.length
              ? t('环境自检：', 'Checks:')
              : t('环境自检：全部正常', 'Checks: all good'),
            checks: all.map((c) => {
              const offline = c.id === 'run' && !s.running
              if (offline) return { label: '· ' + c.label, value: t('未运行，点上面的「开始」', 'Stopped - tap Start'), tone: 'muted' }
              return {
                label: (c.ok === true ? '✓ ' : c.ok === false ? '✗ ' : '· ') + c.label,
                value: c.ok === true ? (c.detail || t('已就绪', 'Ready')) : (c.hint || c.detail || ''),
                tone: c.ok === true ? 'good' : (c.ok === false ? 'bad' : 'muted'),
              }
            }),
            importNote: lastImport && !lastImport.ok
              ? t('上次导入没成功：', 'Last import failed: ') + lastImport.file + '：' + lastImport.msg
              : '',
            recent: s.recent.length ? s.recent : [{ title: t('还没有作答记录', 'No answers yet'), subtitle: '' }],
          })
        }

        void push()
        const unsubWorker = workerManager.subscribe(() => { void push() })
        const unsubSettings = settingsStore.subscribe(() => { void push() })
        const timer = setInterval(() => { void push() }, 5000)
        if (typeof timer.unref === 'function') timer.unref()
        return () => {
          alive = false
          unsubWorker()
          unsubSettings()
          clearInterval(timer)
        }
      },
      actions: {
        start: (scope, event) => doStart(event),
        stop: (scope, event) => doStop(event),
        pickBank: () => ({ type: 'pickFile', action: 'bankPicked', maxFiles: 1 }),
        bankPicked: (scope, event) => handlePickedBank(goCtx.dshGo, event),
        toggleBankOnly: async (scope, event) => {
          const en = String((event && event.locale) || '').startsWith('en')
          const next = !settingsStore.get().bankOnly
          await settingsStore.update({ bankOnly: next })
          return {
            toast: next
              ? (en ? 'Bank-only enabled' : '已开启仅用本地题库')
              : (en ? 'Model fallback enabled' : '已允许模型兜底作答'),
            refresh: true,
          }
        },
        import: (scope, event) => doImportCandidate(event),
        importPath: (scope, event) => doImportPath(event),
        scan: (scope, event) => {
          const en = String((event && event.locale) || '').startsWith('en')
          const n = scanCandidates(targetDir, 4, { validate: true, force: true }).length
          lastImport = null
          return {
            toast: n
              ? (en ? `${n} usable bank file(s)` : `扫描完成：可用题库文件 ${n} 个`)
              : (en ? 'No bank file in Downloads' : '下载目录里没有能识别的题库文件'),
            refresh: true,
          }
        },
      },
    }))

    // 2. NA v1.5 原生常驻 Dock（composer.docks，<= 24 节点 / 深度 <= 4，并与网页端插槽自动去重）
    if (typeof goCtx.dshGo.dock === 'function') {
      guard('dock', () => goCtx.dshGo.dock('exam-dock', {
        view: (scope, caps) => {
          const en = String((caps && caps.locale) || '').startsWith('en')
          const t = (zh, eng) => (en ? eng : zh)
          const hasFiles = Boolean(caps && Array.isArray(caps.features) && caps.features.includes('files'))
          const items = [
            { label: t('开始', 'Start'), action: 'start', style: 'primary', icon: 'play' },
            { label: t('停止', 'Stop'), action: 'stop', icon: 'stop' },
          ]
          if (hasFiles) {
            items.push({ label: t('导入题库', 'Import'), action: 'pickBank', icon: 'file' })
          }
          items.push({ label: t('详情', 'Panel'), action: 'openPanel', icon: 'chart' })

          return {
            v: 2,
            type: 'stack',
            children: [
              { type: 'metric', label: t('答题助手', 'Exam helper'), value: { $: 'data.status' }, tone: { $: 'data.tone' }, caption: { $: 'data.caption' } },
              { type: 'actions', items },
            ],
          }
        },
        data: (scope, emit, caps) => {
          const en = String((caps && caps.locale) || '').startsWith('en')
          const t = (zh, eng) => (en ? eng : zh)
          const push = () => {
            const s = readStatus(targetDir, 1, workerManager.getState())
            const bank = readBankInfo(targetDir)
            const bankText = bank && bank.count ? t(`题库 ${bank.count} 题`, `${bank.count} Qs`) : t('未导入题库', 'No bank')
            const latest = s.recent[0] ? s.recent[0].title : ''
            emit({
              status: s.fault ? t('读屏中断', 'Paused') : (s.running ? t('监考中', 'Watching') : t('未运行', 'Idle')),
              tone: s.fault ? 'warn' : (s.running ? 'good' : 'muted'),
              caption: latest ? `${bankText} · ${latest}` : bankText,
            })
          }
          push()
          const unsub = workerManager.subscribe(push)
          const timer = setInterval(push, 5000)
          if (typeof timer.unref === 'function') timer.unref()
          return () => { unsub(); clearInterval(timer) }
        },
        actions: {
          start: (scope, event) => doStart(event),
          stop: (scope, event) => doStop(event),
          pickBank: () => ({ type: 'pickFile', action: 'bankPicked', maxFiles: 1 }),
          bankPicked: (scope, event) => handlePickedBank(goCtx.dshGo, event),
          openPanel: () => ({ open: 'panel:exam' }),
        },
      }))
    }

    // 3. NA v1.5 设置中心集成（settings.items + ctx.dshGo.storage 持久化）
    if (typeof goCtx.dshGo.settings === 'function') {
      guard('settings', () => goCtx.dshGo.settings((scope, emit) => {
        const push = (s) => {
          emit({
            'exam-billing': { value: s.billing },
            'exam-bank-only': { checked: Boolean(s.bankOnly) },
          })
        }
        push(settingsStore.get())
        return settingsStore.subscribe(push)
      }))

      guard('settings:exam-billing', () => goCtx.dshGo.on('exam-billing', async (scope, event) => {
        const en = String((event && event.locale) || '').startsWith('en')
        const raw = event && event.value
        const next = typeof raw === 'string' ? raw : (raw && typeof raw.value === 'string' ? raw.value : '')
        if (!VALID_BILLING.has(next)) {
          return { toast: en ? 'Invalid billing mode' : '无效的模型凭据模式' }
        }
        await settingsStore.update({ billing: next })
        return { toast: (en ? 'Auth: ' : '已切换：') + billingLabel(next, en) }
      }))

      guard('settings:exam-bank-only', () => goCtx.dshGo.on('exam-bank-only', async (scope, event) => {
        const en = String((event && event.locale) || '').startsWith('en')
        const raw = event && event.value
        let next
        if (typeof raw === 'boolean') next = raw
        else if (raw && typeof raw.checked === 'boolean') next = raw.checked
        else if (raw && typeof raw.value === 'boolean') next = raw.value
        else next = !settingsStore.get().bankOnly
        await settingsStore.update({ bankOnly: next })
        return {
          toast: next
            ? (en ? 'Bank-only enabled' : '已开启仅用本地题库')
            : (en ? 'Model fallback enabled' : '已允许模型兜底'),
        }
      }))
    }
  })

  // 网页界面后端路由（DSH 0.3.0-rc.2+ auth: 'required'）
  try {
    registerWeb(ctx, { targetDir, workerManager, settingsStore, modelProxy })
  } catch (e) {
    warn('[exam-helper] 网页入口挂载失败：' + (e && e.message))
  }
}
