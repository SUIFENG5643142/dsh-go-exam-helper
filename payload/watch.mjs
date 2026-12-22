// 考试助手 v5（DSH 0.3.0-rc.2+ IPC 受管运行时）：盯屏 → 认题 → 答题 → 顶部横幅。
// 架构要点：
//   1. 由宿主插件通过 child_process.fork 启动，子进程零凭据，所有模型/视觉调用经 IPC 委托宿主 ctx.deepseekAuth；
//   2. 状态变化、作答结果与故障通过结构化 IPC 实时推给宿主（面板 / 原生 Dock / 网页端），不再靠宿主扫日志正则；
//   3. 收到 shutdown 或父进程断连（disconnect）时先关闭手机桥接再退出，彻底杜绝残留悬浮条与孤儿进程；
//   4. 识别、防抖、题库对位与指纹缓存逻辑保持高可靠性。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { connect } from './phone.mjs'
import { parseScreen, signature, looksLikeQuestion, classifyScreenError } from './lib/parse.mjs'
import { createAnswerer } from './lib/model.mjs'
import { analyze, analyzeFast } from './lib/pipeline.mjs'
import { readAndAnswer } from './lib/vision.mjs'
import { loadBank, norm } from './lib/bank.mjs'

const DIR = process.env.DSH_EXAM_DIR || path.dirname(fileURLToPath(import.meta.url))
const IPC_MODE = process.env.DSH_EXAM_IPC === '1' && typeof process.send === 'function'
const LOCK = process.env.DSH_EXAM_LOCK || path.join(os.homedir(), '.dsh', 'exam-helper-watch.pid')
const LOG = path.join(DIR, 'watch.log')
const MIN_STABLE = 2

let bank = loadBank(DIR)
let stopping = false
let runtimeConfig = {
  bankOnly: process.env.DSH_EXAM_BANK_ONLY === '1',
  model: 'deepseek-chat',
}

function sendIpc (msg) {
  if (!IPC_MODE || !process.connected) return
  try { process.send(msg) } catch {}
}

// IPC 模型调用 RPC：所有模型请求在宿主进程中通过 ctx.deepseekAuth 完成
let rpcSeq = 1
const pendingRpc = new Map()

function requestChatViaIpc (payload) {
  if (!IPC_MODE || !process.connected) {
    return Promise.reject(new Error('IPC 通道未连接'))
  }
  const id = 'm' + (rpcSeq++)
  const timeoutMs = Number(payload.timeoutMs) || 25000
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingRpc.delete(id)) reject(new Error('宿主模型代理超时'))
    }, timeoutMs + 5000)
    if (typeof timer.unref === 'function') timer.unref()
    pendingRpc.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v) },
      reject: (e) => { clearTimeout(timer); reject(e) },
    })
    sendIpc({ type: 'rpc:model', id, payload: { ...payload, model: payload.model || runtimeConfig.model } })
  })
}

function failAllRpc (reason) {
  for (const [id, p] of pendingRpc) {
    pendingRpc.delete(id)
    p.reject(new Error(reason))
  }
}

function bankLetter (hit, opts) {
  const target = norm(hit.text)
  if (!target || !opts || !opts.length) return hit.answer
  for (const o of opts) {
    const t = norm(o.text)
    if (t && (t === target || t.includes(target) || target.includes(t))) return o.letter
  }
  return null
}

async function tryBank (question, opts, key) {
  bank = loadBank(DIR)
  if (!bank || !question) return null
  const hit = bank.lookup(question, opts)
  if (!hit) return null
  const letter = bankLetter(hit, opts)
  if (letter) return { ...hit, answer: letter }
  if (runtimeConfig.bankOnly) return null
  const mapped = await answer.pick(key || signature(question, opts), question, opts, hit.text)
  if (!mapped) return null
  return { ...hit, answer: mapped, match: hit.match + '+对位' }
}

const LOG_MAX = 2 * 1024 * 1024
let logWrites = 0
let lastErrMsg = ''
let lastErrAt = 0
let errRepeat = 0

function rotateIfNeeded () {
  try {
    if (fs.statSync(LOG).size > LOG_MAX) fs.renameSync(LOG, LOG + '.1')
  } catch {}
}

const CORPUS_KEEP = 200
const FAIL_KEEP = 60
function pruneOld (dir, keep, filter) {
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => filter(f))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    for (const { f } of files.slice(keep)) {
      try { fs.unlinkSync(path.join(dir, f)) } catch {}
    }
  } catch {}
}
pruneOld(path.join(DIR, 'corpus', 'auto'), CORPUS_KEEP, () => true)
pruneOld(DIR, FAIL_KEEP * 2, (f) => /^fail-/.test(f))

const log = (...a) => {
  const line = new Date().toISOString().slice(11, 19) + ' ' + a.join(' ')
  try {
    fs.appendFileSync(LOG, line + '\n')
    logWrites += 1
    if (logWrites % 500 === 0) rotateIfNeeded()
  } catch {}
}

function pushStatus (extra = {}) {
  sendIpc({
    type: 'status',
    state: {
      connected: Boolean(p),
      examSeen: Boolean(state.examSeen),
      fault: Boolean(state.fault),
      faultMessage: state.fault ? (state.faultMessage || '读屏会话被系统停止了：请在 设置 → 手机操控 关闭再打开。') : '',
      secure: Boolean(state.secure),
      bankCount: bank ? bank.size : 0,
      ...extra,
    },
  })
}

function logErr (msg) {
  const now = Date.now()
  if (msg === lastErrMsg && now - lastErrAt < 30000) { errRepeat += 1; return }
  log('ERR', msg, errRepeat > 0 ? `(同类又 ${errRepeat} 次)` : '')
  lastErrMsg = msg
  lastErrAt = now
  errRepeat = 0
  pushStatus({ lastError: { at: new Date().toISOString().slice(11, 19), text: String(msg).slice(0, 120) } })
}

rotateIfNeeded()

function isWatcherPid (pid) {
  try {
    process.kill(pid, 0)
  } catch (e) {
    if (e.code !== 'EPERM') return false
  }
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ')
    return /watch\.mjs/.test(cmd)
  } catch {
    return true
  }
}

function takeLock () {
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'))
    if (pid && pid !== process.pid && isWatcherPid(pid)) {
      console.error('已有实例在跑：' + pid)
      process.exit(0)
    }
  } catch {}
  try {
    fs.mkdirSync(path.dirname(LOCK), { recursive: true })
    fs.writeFileSync(LOCK, String(process.pid))
  } catch {}
}

function releaseLock () {
  try {
    if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.unlinkSync(LOCK)
  } catch {}
}

function withTimeout (promise, ms, what) {
  let timer
  const guard = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(what + ' 超时')), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

// 独立运行兜底凭据（不再正则扫描 ~/.dsh/.credentials.yaml）
const standaloneApiKey = !IPC_MODE ? (process.env.DEEPSEEK_API_KEY || '').trim() : ''
const standaloneToken = !IPC_MODE ? (process.env.DSH_TOKEN || '').trim() : ''
const standaloneBaseURL = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').trim()

if (!IPC_MODE && !runtimeConfig.bankOnly && !standaloneApiKey && !standaloneToken) {
  log('独立模式缺少模型凭据：请通过 DSH Go 宿主启动，或设置 DEEPSEEK_API_KEY / DSH_TOKEN')
  console.error('没有可用的模型凭据')
  process.exit(2)
}

takeLock()
process.on('exit', releaseLock)

let p = null
let pc = null

const shutdown = () => {
  if (stopping) return
  stopping = true
  failAllRpc('worker 正在退出')
  releaseLock()
  try { if (pc && typeof pc.close === 'function') pc.close() } catch {}
  setTimeout(() => process.exit(0), 80)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
if (IPC_MODE) {
  process.on('disconnect', shutdown)
  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'shutdown') {
      shutdown()
      return
    }
    if (msg.type === 'config' && msg.settings) {
      runtimeConfig = { ...runtimeConfig, ...msg.settings }
      log('配置同步', `bankOnly=${runtimeConfig.bankOnly}`, `model=${runtimeConfig.model}`)
      pushStatus()
      return
    }
    if (msg.type === 'bank:reload') {
      bank = loadBank(DIR)
      log('题库重载', bank ? bank.size + ' 题' : '无题库')
      pushStatus()
      return
    }
    if (msg.type === 'rpc:model:res' && msg.id) {
      const waiter = pendingRpc.get(msg.id)
      if (!waiter) return
      pendingRpc.delete(msg.id)
      if (msg.ok) waiter.resolve(msg.content || '')
      else waiter.reject(new Error(msg.error || '宿主模型调用失败'))
    }
  })
}

const requestChat = IPC_MODE ? requestChatViaIpc : null
const answer = createAnswerer({
  requestChat,
  token: standaloneToken,
  apiKey: standaloneApiKey,
  baseURL: standaloneBaseURL,
  cacheFile: path.join(DIR, 'answers.json'),
  log,
})

let lastQKey = ''
let lastNo = '?'
const qKey = (t) => String(t || '').replace(/\s+/g, '')
const stemNo = (t) => {
  const m = String(t || '').trim().match(/^第\s*(\d{1,4})\s*题/)
  return m ? Number(m[1]) : 0
}
function questionNo (screen) {
  if (screen && screen.noOverride) return screen.noOverride
  const key = qKey(screen.question)
  const cur = (screen.prog && screen.prog.current) || state.ocrProg || 0
  if (cur) { lastNo = cur; lastQKey = key; return cur }
  const sn = stemNo(screen.question)
  if (sn) { lastNo = sn; lastQKey = key; return sn }
  if (key && key === lastQKey) return lastNo
  const now = (screen.opts || []).map((o) => String(o.text || '').replace(/\s+/g, ''))
  const prev = state.lastOptsTexts || []
  if (now.length && now.length === prev.length && now.every((t, i) => t === prev[i])) return lastNo
  return '?'
}

const state = {
  examSeen: false,
  sig: '',
  stable: 0,
  screen: null,
  attempts: new Map(),
  lastRejected: '',
  lastApp: '',
  lastAt: 0,
  ocrProg: 0,
  shownSig: '',
  fault: false,
  faultMessage: '',
  faultNotified: false,
  faultTimes: [],
  lastExamAt: 0,
  secure: false,
  secureSince: 0,
  secureNotified: false,
  shownAt: 0,
  hbAt: 0,
}

async function shoot (conn) {
  const r = await withTimeout(conn.callTool('screen', { image: true }), 8000, '截图')
  const img = (r.images || [])[0]
  if (!img || !img.data) return null
  const file = path.join(DIR, 'shot.jpg')
  fs.writeFileSync(file, Buffer.from(img.data, 'base64'))
  return file
}

function noteReadFault (why) {
  const first = !state.fault
  state.fault = true
  state.faultMessage = '读屏会话被系统停止了（多半是息屏导致）：打开 设置 → 手机操控，把顶部开关关一下再打开，然后回到考试页。'
  if (first) {
    log('读屏被系统停止', String(why || '').slice(0, 40))
    pushStatus()
  }
  if (state.faultNotified) return
  const now = Date.now()
  state.faultTimes = (state.faultTimes || []).filter((t) => now - t < 3600_000)
  if (state.faultTimes.length >= 3) return
  state.faultNotified = true
  state.faultTimes.push(now)
  state.faultAt = now
  if (pc) pc.callTool('notify', { title: '答题助手：读屏停了', text: '打开 设置→手机操控 关一下再打开（或对我说一句“读一下屏幕”），再回考试页' }).catch(() => {})
}

function clearReadFault () {
  if (!state.fault) return
  state.fault = false
  state.faultMessage = ''
  state.faultAt = 0
  state.faultNotified = false
  log('读屏恢复')
  pushStatus()
}

async function tick (conn) {
  if (stopping) return
  const t0 = Date.now()
  state.ocrProg = 0
  const r = await withTimeout(conn.callTool('screen', {}), 6000, '读屏')
  const dump = r.text || ''

  if (/· DSH Go ·/.test(dump) && dump.length > 400) {
    clearReadFault()
    state.secure = false
    state.sig = ''
    state.stable = 0
    return
  }

  const errKind = classifyScreenError(dump)
  if (errKind === 'secure') {
    if (state.secure !== true) {
      state.secure = true
      state.secureSince = Date.now()
      state.secureNotified = false
      log('安全页面，暂时跳过', String(dump).replace(/\s+/g, ' ').slice(0, 40))
      pushStatus()
    }
    const examRecently = state.lastExamAt && Date.now() - state.lastExamAt < 10 * 60 * 1000
    if (!state.secureNotified && examRecently && Date.now() - state.secureSince > 3000) {
      state.secureNotified = true
      log('安全窗口提示已发')
      try {
        await pc.callTool('notify', {
          title: '答题助手：这页禁止读取',
          text: '这一页有防截屏保护，我看不到题目。换网页版，或把题干复制给我。',
        })
      } catch (e) { log('提示发送失败', e.message) }
    }
    clearReadFault()
    state.sig = ''
    state.stable = 0
    return
  }
  if (state.secure) {
    state.secure = false
    state.secureSince = 0
    state.secureNotified = false
    pushStatus()
  }
  if (errKind === 'session' || errKind === 'permission' || (r.raw && r.raw.isError)) {
    noteReadFault(dump)
    return
  }
  clearReadFault()
  if (!dump || /DSH 自己的界面/.test(dump) || /· DSH Go ·/.test(dump)) { state.sig = ''; state.stable = 0; return }

  let screen = parseScreen(dump)

  const looksLikeQuiz = screen.opts.length >= 3 || screen.opts.length === 2 || !!screen.prog
  if (!screen.isQuestion && screen.app && looksLikeQuiz) {
    const shot = await shoot(conn)
    const got = shot ? await analyze(shot, []) : null
    const judgeScreen = /判断题/.test(dump)
    if (got && !got.weak && got.question.length >= 8 && got.options.length >= (judgeScreen ? 2 : 3)) {
      screen = {
        ...screen,
        isQuestion: true,
        question: got.question,
        opts: got.options.length >= screen.opts.length ? got.options : screen.opts,
        ocr: true,
      }
      log('OCR 兜底', got.how, got.question.slice(0, 24))
    }
  }

  if (screen.isQuestion && !screen.question) {
    try { fs.writeFileSync(path.join(DIR, 'debug-noq.txt'), dump) } catch {}
  }
  const NAV = /下一题|上一题|答题卡|单选题|多选题|判断题|提交试卷|交卷/
  const examish = screen.isQuestion &&
    (!!screen.prog || NAV.test(dump) || /[？?]\s*$/.test(screen.question || '') || !!screen.ocr)
  if (examish && !screen.prog && !state.ocrProg) {
    try { fs.writeFileSync(path.join(DIR, 'debug-noprog.txt'), dump) } catch {}
  }
  const multi = MULTI.test(dump)

  const optsKey = screen.opts.length
    ? screen.opts.map((o) => o.letter + ':' + String(o.text || '').replace(/\s+/g, '')).join('|')
    : ''
  const normOpt = (t) => String(t || '').replace(/\s+/g, '')
  const nowTexts = screen.opts.map((o) => normOpt(o.text))
  const prevTexts = state.lastOptsTexts || []
  const optsGrew = prevTexts.length > 0 && nowTexts.length > prevTexts.length &&
    prevTexts.every((t, i) => t === nowTexts[i]) && Date.now() - (state.lastNotifyAt || 0) < 90_000
  if (optsGrew) screen = { ...screen, optsGrew: true }
  const scrollSame = !optsGrew && !!optsKey && optsKey === state.lastOptsKey && Date.now() - (state.lastNotifyAt || 0) < 30_000
  if (scrollSame) {
    screen = { ...screen, noOverride: state.lastNo }
    state.sig = 'scroll:' + optsKey
    state.stable = 1
    state.examSeen = true
    state.lastExamAt = Date.now()
    return
  }

  const prevExamSeen = state.examSeen
  state.examSeen = examish
  if (examish !== prevExamSeen) pushStatus()
  if (examish) state.lastExamAt = Date.now()
  if (!examish) {
    state.sig = ''
    state.stable = 0
    return
  }

  if (Date.now() - (state.hbAt || 0) > 20000) {
    state.hbAt = Date.now()
    log('心跳', screen.app || '?',
      '题目页=' + (screen.isQuestion ? '是' : '否'),
      '题号=' + (screen.prog ? screen.prog.current : state.ocrProg || '?'),
      '选项=' + (screen.opts ? screen.opts.length : 0),
      '题干' + ((screen.question || '').length) + '字')
  }

  const sig = screen.isQuestion
    ? signature(screen)
    : 'app:' + screen.app + ':q' + (screen.prog ? screen.prog.current : '?')

  if (sig !== state.sig) {
    state.sig = sig
    state.attempts.delete(sig)
    state.stable = 1
    state.screen = screen
    return
  }
  state.stable++
  if (state.stable < (screen.prog ? 1 : MIN_STABLE)) return

  if (sig === state.shownSig && Date.now() - state.shownAt < 8000) return
  const att = state.attempts.get(sig)
  const tries = att && Date.now() - att.at < 10000 ? att.n : 0
  if (tries >= 2) { state.lastRejected === sig || log('跳过', sig.slice(0, 6), '连续试过' + tries + '次'); state.lastRejected = sig; return }
  state.attempts.set(sig, { n: tries + 1, at: Date.now() })

  let graphicReason = ''
  let question = screen.question
  let opts = screen.opts
  let letter = null
  let conf = 'high'
  let ocrMs = 0
  let visionMs = 0
  let tOcr = 0
  let fromBank = null

  const cKey = createHash('sha1')
    .update(question + '|' + opts.map((o) => o.letter + o.text).join('|'))
    .digest('hex').slice(0, 12)

  if (question) {
    fromBank = await tryBank(question, opts, cKey)
    if (fromBank) {
      letter = fromBank.answer
      conf = 'high'
      log('题库', fromBank.match, letter, question.slice(0, 24))
    }
  }

  if (!letter && !runtimeConfig.bankOnly && question && opts.length >= 3 && looksLikeQuestion(question)) {
    if (!blankOpts(opts)) {
      const a = await answer(cKey, question, opts, multi)
      if (a) { letter = a.letter; conf = a.confidence }
    }
  }

  if (!letter) {
    const shot = await shoot(conn)
    if (!shot) { log('截图失败', sig.slice(0, 6)); return }

    state.ocrProg = 0
    tOcr = Date.now()
    const quick = await analyzeFast(shot, screen.opts)
    ocrMs = Date.now() - tOcr
    if (quick && quick.prog) state.ocrProg = quick.prog.current
    if (quick && quick.ok) {
      const qOpts = screen.opts.length >= 3 ? screen.opts : quick.options
      fromBank = await tryBank(quick.question, qOpts, cKey)
      if (!fromBank && quick.questionAlt) fromBank = await tryBank(quick.questionAlt, qOpts, cKey)
      if (fromBank) {
        opts = qOpts
        letter = fromBank.answer
        conf = 'high'
        log('题库-fast', fromBank.match, letter, quick.question.slice(0, 24))
      }
    }

    const noText = !question || !looksLikeQuestion(question)
    const isGraphic = GRAPHIC.test(question || '') || (noText && (blankOpts(screen.opts) || screen.opts.length === 0))

    let v = null
    const tV = Date.now()
    if (!letter && !runtimeConfig.bankOnly) {
      try {
        v = await readAndAnswer(shot, {
          requestChat,
          token: standaloneToken,
          apiKey: standaloneApiKey,
          baseURL: standaloneBaseURL,
          fs,
          multi,
          graphic: isGraphic,
        })
      } catch (e) { log('视觉失败', e.message) }
    }
    visionMs = Date.now() - tV

    if (letter) {
      // 题库已命中
    } else if (v) {
      question = v.question
      opts = v.options
      fromBank = await tryBank(question, opts, cKey)
      if (fromBank) {
        letter = fromBank.answer
        conf = 'high'
        log('题库', fromBank.match, letter, question.slice(0, 24))
      }
      if (!letter) {
        letter = v.answer
        conf = v.confidence || 'high'
        if (v.reason) graphicReason = v.reason
      }
      log('视觉', question.slice(0, 26), letter, conf === 'low' ? '(存疑)' : '')
      try {
        fs.mkdirSync(path.join(DIR, 'corpus', 'auto'), { recursive: true })
        const name = String(Date.now()).slice(-7)
        fs.copyFileSync(shot, path.join(DIR, 'corpus', 'auto', name + '.jpg'))
        fs.writeFileSync(path.join(DIR, 'corpus', 'auto', name + '.json'),
          JSON.stringify({ question, options: opts, answer: letter, how: 'vision' }))
      } catch {}
    } else {
      const got = await analyze(shot, screen.opts)
      if (!got || got.weak) {
        const tag = String(Date.now()).slice(-7)
        try { fs.copyFileSync(shot, path.join(DIR, 'fail-' + tag + '.jpg')) } catch {}
        try { fs.copyFileSync(shot.replace(/\.jpg$/, '-ocr.txt'), path.join(DIR, 'fail-' + tag + '.txt')) } catch {}
        log('切不出题干', sig.slice(0, 6), got ? '分数' + got.score : '', '→ fail-' + tag)
        return
      }
      question = got.question
      if (got.prog && got.prog.current && !state.ocrProg) state.ocrProg = got.prog.current
      opts = screen.opts.length >= 3 ? screen.opts : got.options
      log('OCR', got.score, got.how, question.slice(0, 24))
      fromBank = await tryBank(question, opts, cKey)
      if (fromBank) {
        letter = fromBank.answer
        conf = 'high'
        log('题库', fromBank.match, letter, question.slice(0, 24))
      }
      if (!letter && !runtimeConfig.bankOnly) {
        const a2 = await answer(cKey, question, opts, multi)
        if (a2) { letter = a2.letter; conf = a2.confidence }
      }
    }
  }

  if (!letter) {
    log('没拿到答案', sig.slice(0, 6), runtimeConfig.bankOnly ? '(仅题库模式未命中)' : '')
    if (sig !== state.shownSig) {
      const no0 = questionNo(screen)
      await conn.callTool('notify', {
        title: `第 ${no0} 题 · ${runtimeConfig.bankOnly ? '题库未命中' : '没把握'}`,
        text: runtimeConfig.bankOnly ? '仅本地题库模式下未命中，已跳过模型' : '这题没答出来，先自己判断',
      })
      state.shownSig = sig
      state.shownAt = Date.now()
      state.lastAt = Date.now()
      log('未答', `第 ${no0} 题`, '（已提示用户）')
    }
    return
  }

  if (sig === state.shownSig) return

  const picked = opts.filter((o) => String(letter).includes(o.letter))
  const no = questionNo(screen)
  const doubt = conf === 'low'
  const title = `第 ${no} 题 · ${fromBank ? '📚 ' : ''}${letter}${doubt ? '?' : ''}`
  const body = Array.from(picked.map((o) => o.text).join('；') || graphicReason || '').slice(0, 60).join('')
  const text = fromBank ? `题库：${body}` : doubt ? `存疑：${body}` : body
  if (screen.optsGrew && letter === state.lastLetter) {
    state.shownSig = sig
    state.lastOptsKey = optsKey
    state.lastOptsTexts = nowTexts
    state.lastNotifyAt = Date.now()
    log('跳过', '补全选项后答案未变', letter)
    return
  }
  await conn.callTool('notify', { title, text })
  state.shownSig = sig
  state.shownAt = Date.now()
  state.lastOptsKey = optsKey
  state.lastOptsTexts = nowTexts
  state.lastLetter = letter
  state.lastNotifyAt = Date.now()
  state.lastNo = no
  state.lastApp = screen.app
  state.lastAt = Date.now()
  log('作答', title, body, '|', question.slice(0, 30), doubt ? '| 存疑' : fromBank ? '| 题库' : '',
    '| ' + (Date.now() - t0) + 'ms', '| ocr ' + ocrMs + ' vision ' + visionMs + 'ms')

  sendIpc({
    type: 'answer',
    item: {
      title,
      subtitle: (body || question || '').slice(0, 40),
      letter,
      fromBank: Boolean(fromBank),
      doubt,
      no,
      at: Date.now(),
    },
  })
}

const MULTI = /多选题/
const GRAPHIC = /图形|九宫格|问号处|折叠|展开图|截面|拼图|数图形/
const blankOpts = (opts) => opts.length >= 3 && opts.every((o) => !(o.text || '').trim())

log(`watcher 启动 v5 (${IPC_MODE ? 'ipc' : 'standalone'}) · pid ${process.pid}`)
log('题库', bank ? bank.size + ' 题' : '未加载（导入题库或放 bank.json 到目录里即可）')
sendIpc({ type: 'ready', pid: process.pid, bankCount: bank ? bank.size : 0 })

const isConnError = (msg) => /closed|ECONNREFUSED|EPIPE|ECONNRESET|ENOENT|超时|timeout/i.test(String(msg))

let restarts = 0
let backoff = 1000

for (; !stopping;) {
  try {
    if (!p) {
      p = await connect()
      await p.init()
      pc = p
      log(restarts === 0 ? '已连接桥接' : `已重连桥接 #${restarts}`)
      backoff = 1000
      pushStatus()
    }
    await tick(p)
  } catch (e) {
    if (stopping) break
    const msg = (e && e.message) || String(e)
    logErr(msg)
    if (!p || isConnError(msg)) {
      try { if (p && p.socket) p.socket.destroy() } catch {}
      p = null
      restarts += 1
      log('读屏无响应，重连桥接')
      pushStatus()
      await new Promise((res) => setTimeout(res, backoff))
      backoff = Math.min(backoff * 2, 5000)
      continue
    }
  }
  if (stopping) break
  await new Promise((res) => setTimeout(res, state.fault ? 3000 : (state.examSeen ? 350 : 900)))
}
