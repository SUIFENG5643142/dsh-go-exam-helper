// 发布前自检（v2.0）：对齐 DSH 0.3.0-rc.2+ 与 DSH Go NA v1.5 协议上限与规范。
// 用法：node tools/preflight.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const src = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8')
const webSrc = fs.readFileSync(path.join(ROOT, 'lib', 'web.js'), 'utf8')
const deploySrc = fs.readFileSync(path.join(ROOT, 'lib', 'deploy.js'), 'utf8')
const watchSrc = fs.readFileSync(path.join(ROOT, 'payload', 'watch.mjs'), 'utf8')
const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')

const problems = []
const notes = []
const ok = (msg) => notes.push(`  ✓ ${msg}`)
const bad = (msg) => problems.push(`  ✗ ${msg}`)

const pick = (re, text) => [...text.matchAll(re)].map((m) => m[1])
const chars = (s) => Array.from(String(s || '')).length
const checkText = (val, max, label) => {
  if (typeof val === 'string') {
    if (chars(val) > max) bad(`${label} 超过 ${max} 字（当前 ${chars(val)}）`)
    return
  }
  if (val && typeof val === 'object') {
    for (const [lang, text] of Object.entries(val)) {
      if (chars(text) > max) bad(`${label}.${lang} 超过 ${max} 字（当前 ${chars(text)}）`)
    }
  }
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/
const SETTINGS_GROUPS = new Set(['ai', 'appearance', 'general', 'phone', 'host', 'plugins'])
const SETTINGS_KINDS = new Set(['toggle', 'select', 'action', 'panel'])
const PLACEMENTS = new Set(['session.tab', 'features', 'chat.panel', 'plugin'])

// 1. 模块名与版本规范
const pkgName = pkg.name
const patchNames = pick(/^\s*-?\s*name:\s*(\S+)\s*$/gm, patch)
const codeName = pick(/export const name\s*=\s*['"]([^'"]+)/g, src)[0]
if (patchNames.length === 0) bad('cordis.patch.yml 里没有 name')
else if (patchNames.some((n) => n !== pkgName)) bad(`cordis.patch.yml 的 name (${patchNames.join(',')}) ≠ package.json (${pkgName})`)
else ok(`模块名一致：${pkgName}`)
if (codeName !== pkgName) bad(`lib/index.js 的 name (${codeName}) ≠ package.json (${pkgName})`)
else ok(`代码 name 一致：${codeName}`)

// 2. DSH 0.3.0-rc.2+ 引擎与客户端模块规范
const dshRange = pkg.engines?.dsh || ''
if (!/0\.3\.0-rc\.2/.test(dshRange)) bad(`engines.dsh (${dshRange}) 未显式声明 0.3.0-rc.2+ 适配`)
else ok(`engines.dsh 合法：${dshRange}`)

const nodeRange = pkg.engines?.node || ''
if (!/24\.22\.3/.test(nodeRange) || !/26\.13\.1/.test(nodeRange)) bad(`engines.node (${nodeRange}) 未对齐 DSH 0.3.0 最低版本`)
else ok(`engines.node 合法：${nodeRange}`)

if (pkg.dsh?.client?.immediately === true) bad('dsh.client.immediately 不应设为 true（会阻断 0.3.0 客户端脚本隔离）')
else ok('dsh.client 未启用 immediately（兼容 0.3.0 隔离模式）')

for (const expKey of ['.', './client', './cordis.patch.yml', './package.json']) {
  if (!pkg.exports?.[expKey]) bad(`package.json exports 缺少 ${expKey}`)
  else ok(`exports 包含 ${expKey}`)
}

// 3. DSH Go NA v1.5 清单校验（字节上限、唯一 ID、字数限制、surface 注册）
const dshGo = pkg.dshGo || {}
const manBytes = Buffer.byteLength(JSON.stringify(dshGo), 'utf8')
if (dshGo.v !== 1) bad(`dshGo.v 必须为 1（当前 ${dshGo.v}）`)
else ok('dshGo.v = 1')
if (manBytes > 16384) bad(`dshGo 清单超过 16 KiB（当前 ${manBytes} B）`)
else ok(`dshGo 清单大小合规：${manBytes} B`)

const man = dshGo.contributes ?? {}
const allIds = new Set()
const registerId = (surface, id) => {
  if (!ID_RE.test(String(id || ''))) bad(`${surface} 的 id "${id}" 不符合协议正则`)
  if (allIds.has(id)) bad(`重复的贡献 id：${id}`)
  allIds.add(id)
}

const panelIds = new Set()
for (const p of man.panels ?? []) {
  registerId('panels', p.id)
  panelIds.add(p.id)
  checkText(p.title, 16, `panels.${p.id}.title`)
  for (const pl of p.placement ?? []) {
    if (!PLACEMENTS.has(pl)) bad(`panels.${p.id} 包含未知 placement: ${pl}`)
  }
}
for (const t of man['composer.tools'] ?? []) {
  registerId('composer.tools', t.id)
  checkText(t.label, 8, `composer.tools.${t.id}.label`)
  if (t.panel && !panelIds.has(t.panel)) bad(`composer.tools.${t.id} 指向不存在的面板 ${t.panel}`)
}
for (const a of man['composer.actions'] ?? []) {
  registerId('composer.actions', a.id)
  checkText(a.label, 10, `composer.actions.${a.id}.label`)
  if (a.effect?.type === 'open' && String(a.effect.page || '').startsWith('panel:')) {
    const pid = a.effect.page.slice('panel:'.length)
    if (!panelIds.has(pid)) bad(`composer.actions.${a.id} 打开不存在的面板 ${pid}`)
  }
}
for (const d of man['composer.docks'] ?? []) {
  registerId('composer.docks', d.id)
  checkText(d.title, 16, `composer.docks.${d.id}.title`)
}
for (const s of man['settings.items'] ?? []) {
  registerId('settings.items', s.id)
  if (!SETTINGS_GROUPS.has(s.group)) bad(`settings.items.${s.id} 的 group "${s.group}" 无效`)
  if (!SETTINGS_KINDS.has(s.kind)) bad(`settings.items.${s.id} 的 kind "${s.kind}" 无效`)
  checkText(s.label, 16, `settings.items.${s.id}.label`)
  if (s.subtitle) checkText(s.subtitle, 40, `settings.items.${s.id}.subtitle`)
  if (s.kind === 'select') {
    for (const o of s.options ?? []) checkText(o.label, 24, `settings.items.${s.id}.option.${o.value}`)
  }
  if (s.kind === 'panel' && !panelIds.has(s.panel)) bad(`settings.items.${s.id} 指向不存在的面板 ${s.panel}`)
}
ok(`清单内 ${allIds.size} 个贡献项 ID 唯一且字数合规`)

// 4. 代码注册与清单对齐
const codePanels = pick(/\.panel\(\s*['"]([^'"]+)/g, src)
for (const id of panelIds) codePanels.includes(id) ? ok(`面板 ${id} 已注册`) : bad(`清单声明了面板 ${id}，代码里没注册`)

const codeDocks = pick(/\.dock\(\s*['"]([^'"]+)/g, src)
for (const d of man['composer.docks'] ?? []) codeDocks.includes(d.id) ? ok(`原生 Dock ${d.id} 已注册`) : bad(`清单声明了 Dock ${d.id}，代码里没注册`)

const codeOn = pick(/\.on\(\s*['"]([^'"]+)/g, src)
const needSettingsStream = (man['settings.items'] ?? []).some((s) => s.kind === 'toggle' || s.kind === 'select')
if (needSettingsStream) {
  if (/\.settings\(/.test(src)) ok('settings.items 状态流已注册')
  else bad('声明了 toggle/select 设置项，但未调用 ctx.dshGo.settings(...)')
  for (const s of man['settings.items'] ?? []) {
    if (s.kind === 'toggle' || s.kind === 'select') {
      codeOn.includes(s.id) ? ok(`设置项处理器 ${s.id} 已注册`) : bad(`设置项 ${s.id} 未注册 ctx.dshGo.on("${s.id}")`)
    }
  }
}

// 5. Web 路由鉴权检查（DSH 0.3.0 dsh-host-webserver）
const authMatches = pick(/auth:\s*['"]([^'"]+)['"]/g, webSrc)
if (authMatches.length < 3 || authMatches.some((a) => a !== 'required')) {
  bad(`lib/web.js 应为全部 3 条路由显式声明 auth: 'required'（检测到 ${authMatches.length} 处）`)
} else {
  ok('lib/web.js 全部路由均显式声明 auth: "required"')
}

// 6. payload RUNTIME 与 VERSION 一致性
const runtime = pick(/RUNTIME\s*=\s*\[([^\]]*)\]/g, deploySrc)[0]
const wanted = runtime ? runtime.split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean) : []
for (const f of wanted) {
  fs.existsSync(path.join(ROOT, 'payload', f)) ? ok(`payload 有 ${f}`) : bad(`payload 缺少 RUNTIME 里的 ${f}`)
}
const version = fs.readFileSync(path.join(ROOT, 'payload', 'VERSION'), 'utf8').trim()
version === pkg.version ? ok(`VERSION 与 package.json 一致：${version}`) : bad(`payload/VERSION (${version}) ≠ package.json (${pkg.version})`)

// 7. 清理检查：不能再残留旧架构代码或隐患（去掉注释后检查真实代码）
const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
if (fs.existsSync(path.join(ROOT, 'lib', 'cost.js'))) bad('残留死文件 lib/cost.js 未清理')
else ok('已清理死文件 lib/cost.js')
if (fs.existsSync(path.join(ROOT, 'payload', 'ctl.sh'))) bad('残留旧脚本 payload/ctl.sh 未清理')
else ok('已移除旧脚本 payload/ctl.sh')
if (/fs\.cpSync/.test(stripComments(deploySrc))) bad('lib/deploy.js 仍包含 fs.cpSync（安卓 proot 下可能触发 EINVAL）')
else ok('lib/deploy.js 已完全使用 copyTree')
if (/\.credentials\.yaml/.test(stripComments(watchSrc))) bad('payload/watch.mjs 仍在直接读取 .credentials.yaml')
else ok('payload/watch.mjs 已移除 .credentials.yaml 抓取')

console.log(notes.join('\n'))
if (problems.length) {
  console.log('\n' + problems.join('\n'))
  console.log(`\n预检失败：${problems.length} 个问题`)
  process.exit(1)
}
console.log('\n预检通过')
