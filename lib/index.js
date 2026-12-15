// 手机端的 WorkBuddy 入口：上游整份服务端代码已并入 lib/core.js（并入前叫 connect），
// 看不到；它自带的 /v1 网关又只绑在插件进程内的随机端口。这里把积分、签到、账号
// 搬到原生胶囊和面板里，数据来自同目录下自带的本地桥（bridge/bridge.mjs），桥用
// 起独立进程，直连插件的 WorkBuddyCredentialStore / UpstreamClient。
import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
// 上游 WorkBuddy 服务端整份代码已并入本包（lib/core.js）。
// 注意：core.js 需要宿主 node_modules（@earendil-works/pi-ai 等），必须先跑
// __ensureHostDeps() 建好链接再动态载入；静态 import 会在建链接之前解析，必然失败。

// ── 宿主依赖自愈 ──────────────────────────────────────────────────────────
// 上游的依赖几乎全是宿主提供的 peerDependencies。
// `dsh plugin add` 把本插件装下来时，pnpm 只会装 provider 包本身，
// 它自己的 node_modules 是空的，于是 import 时抛
// "Cannot find package '@deepseek-ai/dsh-llm'" / "@earendil-works/pi-ai"，
// 整个插件起不来。这里在模块加载阶段（早于 provider 被 import）给它补一条
// 指向宿主 node_modules 的链接；补过就跳过，pnpm 重装后会自动再补。
import { existsSync as __exists, symlinkSync as __link } from 'node:fs'
import { join as __join, dirname as __dirname, basename as __basename } from 'node:path'
import { fileURLToPath as __fileURL } from 'node:url'
import { linkHostDeps, resolveHostModules, hostModulesOrThrow } from './host.mjs'

function __hostModules() {
  return resolveHostModules()
}

// 本插件直接依赖的宿主包（core.js 里的 import 全集）。
const HOST_DEPS = [
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/schemastery',
  '@earendil-works/pi-ai',
]

function __ensureHostDeps() {
  hostModulesOrThrow('dsh-go-workbuddy')
  const here = __dirname(__fileURL(import.meta.url))
  const nm = __dirname(__dirname(here))
  // 只处理真正装在 <profile>/node_modules 下的情况；link 到开发目录时跳过。
  if (__basename(nm) !== 'node_modules') return
  // 只按包名逐个建软链，不把整个宿主 node_modules 链进来：
  // 否则插件目录里跑一次 npm install 就会顺着软链把宿主依赖清空。
  linkHostDeps(__dirname(here), HOST_DEPS)
}

__ensureHostDeps()
// schemastery 也由宿主提供，必须在自愈建好链接之后才能解析，所以改成动态载入。
let Schema
let core
try {
  ;({ default: Schema } = await import('@deepseek-ai/schemastery'))
  core = await import('./core.js')
} catch (error) {
  throw new Error(
    `[dsh-go-workbuddy] 加载宿主依赖失败：${error && error.message ? error.message : error}。` +
      `请确认是以 dsh plugin add 装进 <profile>/node_modules（开发目录需自备 node_modules 链接），` +
      `或设置 DSH_HOST_NODE_MODULES=<DSH 的 node_modules 绝对路径>。`,
  )
}
// ──────────────────────────────────────────────────────────────────────────


export const name = 'dsh-go-workbuddy'
// 上游 provider 需要 llm 与 settings；合并后由本 entry 声明。
export const inject = core.inject

const here = dirname(fileURLToPath(import.meta.url))
const pkgDir = dirname(here)
const bridgePath = join(pkgDir, 'bridge', 'bridge.mjs')
const farmPath = join(pkgDir, 'bridge', 'tools', 'farm.mjs')

const PORT = Number(process.env.WB_BRIDGE_PORT || 8792)
const BASE = `http://127.0.0.1:${PORT}`
const TOKEN_FILE = join(homedir(), '.workbuddy-bridge-token')
// 裸 3080 一定 401：dsh web 的鉴权靠启动时打印的一次性 token（每次重启都变）。
// 所以这里不复制 URL，只指向 App 自带的「网页版」入口，那条路会带上令牌。
const WEB_ENTRY = 'dshgo://open/interface'

// ── 桥：保活与鉴权 ────────────────────────────────────────────────────────

let bridgeReady = null

async function ensureToken() {
  const fromEnv = process.env.WB_BRIDGE_TOKEN
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  try {
    const text = (await readFile(TOKEN_FILE, 'utf8')).trim()
    if (text !== '') return text
  } catch {}
  const token = 'wb-' + randomBytes(24).toString('hex')
  await writeFile(TOKEN_FILE, token + '\n', { mode: 0o600 })
  return token
}

async function health(timeoutMs = 1200) {
  try {
    const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

function runOnce(cmd, args, opts) {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', ...opts })
      child.on('exit', resolve)
      child.on('error', resolve)
    } catch {
      resolve(null)
    }
  })
}

async function startBridge() {
  // 每次先探活：桥进程若已死，缓存的 true 会挡住重启，这里放到前面保证自愈
  if ((await health()) !== null) return true
  if (bridgeReady !== null) return bridgeReady
  bridgeReady = (async () => {
    if ((await health()) !== null) return true
    if (!existsSync(bridgePath)) return false
    if (!existsSync(join(pkgDir, 'bridge', 'node_modules'))) {
      if (!existsSync(farmPath)) throw new Error('[dsh-go-workbuddy] 缺少 bridge/tools/farm.mjs，无法链接宿主依赖')
      await runOnce(process.execPath, [farmPath], { cwd: join(pkgDir, 'bridge') })
      const probe = join(pkgDir, 'bridge', 'node_modules', '@deepseek-ai', 'dsh-llm')
      if (!existsSync(probe)) throw new Error('[dsh-go-workbuddy] farm 之后仍找不到宿主依赖，请设置 DSH_HOST_NODE_MODULES')
    }
    const token = await ensureToken()
    try {
      const child = spawn(process.execPath, [bridgePath], {
        cwd: join(pkgDir, 'bridge'),
        env: { ...process.env, WB_BRIDGE_TOKEN: token },
        stdio: 'ignore',
        detached: true,
      })
      child.unref()
    } catch {
      return false
    }
    for (let i = 0; i < 25; i += 1) {
      await new Promise((r) => setTimeout(r, 400))
      if ((await health(800)) !== null) return true
    }
    return false
  })()
  const ok = await bridgeReady
  if (!ok) bridgeReady = null
  return ok
}

class BridgeError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function api(path, init = {}) {
  const up = await startBridge()
  if (!up) throw new BridgeError(0, 'bridge_down', '本地桥没起来')
  const token = await ensureToken()
  const res = await fetch(BASE + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(12_000),
  })
  const text = await res.text()
  let body = null
  try {
    body = text === '' ? null : JSON.parse(text)
  } catch {
    body = { raw: text.slice(0, 300) }
  }
  if (!res.ok) {
    const err = body?.error ?? {}
    throw new BridgeError(res.status, String(err.code ?? 'http', String(err.message ?? text.slice(0, 200))))
  }
  return body
}

// ── 思考深度 ──────────────────────────────────────────────────────────────
// provider 用 regions.<slot>.defaultThinkingEfforts[模型id] 存「这个模型默认用哪档」，
// 空字符串 / 缺项 = 跟随上游默认。原生列表点一行循环切档。
const EFFORT_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_NAMES = {
  off: { zh: '不思考', en: 'Off' },
  low: { zh: '低', en: 'Low' },
  medium: { zh: '中', en: 'Medium' },
  high: { zh: '高', en: 'High' },
  xhigh: { zh: '超高', en: 'X-High' },
  max: { zh: '最高', en: 'Max' },
}
function effortName(level, zh) {
  if (level === '' || level === undefined || level === null) return zh ? '跟随默认' : 'Follow'
  const n = EFFORT_NAMES[level]
  return n ? (zh ? n.zh : n.en) : String(level)
}

// ── 本地状态 ──────────────────────────────────────────────────────────────

const REGION_FILE = () => join(homedir(), '.workbuddy-bridge-region.json')
function loadRegion() {
  try {
    const r = String(JSON.parse(readFileSync(REGION_FILE(), 'utf8')).region ?? '').toLowerCase()
    return r === 'global' ? 'global' : 'cn'
  } catch { return 'cn' }
}
function saveRegion(r) {
  try { writeFileSync(REGION_FILE(), JSON.stringify({ region: r }), 'utf8') } catch {}
}
let region = loadRegion()
// 账号选择按区域分开存：两区账号池互不相交，共用一个文件时切区会把对方的选择清掉。
const SEL_FILE = (r = region) => join(homedir(), `.workbuddy-bridge-account.${r === 'global' ? 'global' : 'cn'}.json`)
// 兼容旧版单一文件：只在对应区域第一次读取、且新文件不存在时回退。
const LEGACY_SEL_FILE = () => join(homedir(), '.workbuddy-bridge-account.json')
function loadAccount(r = region) {
  try {
    const v = JSON.parse(readFileSync(SEL_FILE(r), 'utf8')).account
    if (typeof v === 'string') return v
  } catch {}
  try {
    const legacy = JSON.parse(readFileSync(LEGACY_SEL_FILE(), 'utf8')).account
    // 旧文件里的账号只属于国内版（历史上只有 cn），别把它当成国际版的选中项
    if (typeof legacy === 'string' && legacy !== '' && (r === 'global' ? false : true)) return legacy
  } catch {}
  return ''
}
function saveAccount(id, r = region) {
  try { writeFileSync(SEL_FILE(r), JSON.stringify({ account: id }), 'utf8') } catch {}
}
let accountId = loadAccount()
const ADD_ACCOUNT = '__add__'
let logoutArmed = ''
let stripEmit = null
let stripLocale = 'zh'
let stripGen = 0   // strip 代次：dispose 后旧请求不能往新 strip 推，避免渲染错乱
let stripTimer = null

function isZh(caps) {
  return !String(caps?.locale ?? stripLocale ?? 'zh').startsWith('en')
}

function fmt(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return '—'
  if (Math.abs(v) >= 10000) return `${(v / 1000).toFixed(1)}k`
  return v % 1 === 0 ? String(v) : v.toFixed(2)
}

function clip(text, limit) {
  const s = String(text ?? '')
  return s.length <= limit ? s : `${s.slice(0, Math.max(0, limit - 1))}…`
}

function dayText(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function accountQuery() {
  return accountId === '' ? '' : `&account=${encodeURIComponent(accountId)}`
}

let stripFails = 0
async function pushStrip() {
  const emit = stripEmit
  const gen = stripGen
  if (typeof emit !== 'function') return
  const zh = !stripLocale.startsWith('en')
  // 异步取数期间 strip 可能已被销毁/重建；代次变了就丢弃这次结果
  const fresh = () => stripEmit === emit && stripGen === gen && typeof stripEmit === 'function'
  try {
    const credits = await api(`/api/credits?region=${region}${accountQuery()}`)
    stripFails = 0
    const total = Number(credits?.total ?? 0)
    if (fresh()) emit({ text: clip(zh ? `WB 余 ${fmt(total)} 积分` : `WB ${fmt(total)} left`, 24), tone: total <= 0 ? 'warn' : 'good' })
  } catch (error) {
    // 桥刚重启 / 网络抖动 / 限流都会让这次读取失败。偶发失败静默保留上一次的
    // 显示，连续 3 次都失败才提示异常：避免胶囊在「正常文字 ↔ 错误文字」之间反复闪。
    stripFails += 1
    if (stripFails < 3) return
    if (error?.code === 'not_logged_in') {
      if (fresh()) emit({ text: zh ? 'WB 未登录' : 'WB signed out', tone: 'warn' })
      return
    }
    if (error?.code === 'bridge_down') {
      if (fresh()) emit({ text: zh ? 'WB 桥未启动' : 'WB bridge off', tone: 'warn' })
      return
    }
    if (fresh()) emit({ text: clip(zh ? `WB 读取失败：${error?.code ?? '网络'}` : 'WB read failed', 24), tone: 'warn' })
  }
}

function restartStripTimer() {
  if (stripTimer !== null) clearInterval(stripTimer)
  stripTimer = setInterval(() => void pushStrip(), 5 * 60_000)
}

// 登录：调宿主上的插件 OAuth 路由，拿到扫码地址直接跳浏览器（和码道一样的体验）。
const pendingLogins = new Map()
let dshGoRef = null
let settingsRef = null   // 引擎 settings 服务：用于把面板切号写进 provider 的账号钉选
const WB_SETTINGS_NS = 'dsh-go-workbuddy'   // 合并后 provider 就挂在本 entry 上

function pollLogin(loginId) {
  const started = Date.now()
  const timer = setInterval(async () => {
    if (Date.now() - started > 10 * 60_000) {
      clearInterval(timer)
      pendingLogins.delete(loginId)
      return
    }
    try {
      const answer = await api(`/api/login/poll?region=${region}`, { method: 'POST', body: JSON.stringify({ loginId }) })
      if (answer?.done !== true) return
      clearInterval(timer)
      pendingLogins.delete(loginId)
      if (answer.error === undefined) {
        void pushStrip()
        try { dshGoRef?.refresh?.('wb-main', {}) } catch {}
      }
    } catch {}
  }, 3000)
  pendingLogins.set(loginId, timer)
}

async function startLogin(zh, force = false) {
  if (!force) {
    try {
      const snapshot = await api(`/api/accounts?region=${region}`)
      const n = Array.isArray(snapshot?.accounts) ? snapshot.accounts.length : 0
      if (n > 0) return { open: 'panel:wb-main', toast: clip(zh ? `已登录 ${n} 个账号` : `${n} accounts`, 40) }
    } catch {}
  }
  try {
    const answer = await api(`/api/login/start?region=${region}`, { method: 'POST', body: '{}' })
    if (typeof answer?.verificationUri !== 'string' || answer.verificationUri === '') {
      return { toast: clip(zh ? '上游没返回登录地址' : 'No sign-in URL', 40) }
    }
    if (typeof answer.loginId === 'string' && answer.loginId !== '') pollLogin(answer.loginId)
    return { link: answer.verificationUri, toast: clip(zh ? '浏览器里扫码登录，回来就生效' : 'Finish sign-in in the browser', 40) }
  } catch (error) {
    if (error?.code === 'bridge_down') return { toast: clip(zh ? '本地桥没起来' : 'Bridge did not start', 40) }
    return { toast: clip(zh ? `登录没起来：${error?.code ?? '网络'}` : 'Sign-in failed', 40) }
  }
}

// 签到（面板按钮与自动签到共用）：先查后领，已领不重复扣。
async function doCheckin(zh) {
  try {
    const before = await api(`/api/checkin?region=${region}${accountQuery()}`)
    if (before?.todayCheckedIn === true) {
      return { refresh: true, toast: clip(zh ? `今天已经签过了，连续 ${Number(before.streakDays ?? 0)} 天` : 'Already checked in today', 40) }
    }
    const answer = await api(`/api/checkin?region=${region}${accountQuery()}`, { method: 'POST', body: '{}' })
    const credit = Number(answer?.claim?.credit ?? 0)
    await pushStrip()
    return { refresh: true, toast: clip(zh ? `签到成功，+${fmt(credit)} 积分` : `Checked in +${fmt(credit)}`, 40) }
  } catch (error) {
    if (error?.code === 'not_logged_in') return { toast: clip(zh ? '还没登录 WorkBuddy' : 'Not signed in', 40) }
    return { toast: clip(zh ? `签到失败：${error?.code ?? '网络'}` : 'Check-in failed', 40) }
  }
}

// 自动签到开关：写在 DSH_HOME，默认开启（保持现在的行为）。
const AUTO_FILE = () => join(homedir(), '.workbuddy-auto-checkin.json')
async function autoEnabled() {
  // 与账号面板、网页版同一个开关：provider 的 regions.<slot>.pool.autoCheckin。
  try {
    const pool = readRegionCfg()?.pool
    if (pool !== undefined && typeof pool.autoCheckin === 'boolean') return pool.autoCheckin
  } catch {}
  // 兼容：旧版只写过本地文件
  try {
    const doc = JSON.parse(await readFile(AUTO_FILE(), 'utf8'))
    return doc.enabled !== false
  } catch {
    return false
  }
}
async function setAutoEnabled(on) {
  try {
    await writeRegionPath(['pool', 'autoCheckin'], on)
    return
  } catch {}
  try {
    await writeFile(AUTO_FILE(), JSON.stringify({ enabled: on }, null, 2), 'utf8')
    console.log('[local-workbuddy][diag] setAutoEnabled wrote ' + String(on))
  } catch (error) {
    console.log('[local-workbuddy][diag] setAutoEnabled failed: ' + String(error?.message ?? error))
  }
}

// 自动签到：引擎在线时每 30 分钟检查一次，遍历本区域所有账号逐个签到（全账号）。
// 去重 key = 日期 + 账号，互不影响；服务端也按天去重，重载后重复检查不会重复领取。
const autoCheckinDays = new Set()
async function autoCheckin() {
  // 国际版上游没有签到活动（checkin 返回 active:false），跳过，别白打请求。
  if (region !== 'cn') return
  if (!(await autoEnabled())) return
  const d = new Date()
  const dayKey = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  // 拉本区域所有账号；拿不到列表时退回只签当前账号
  let accounts = []
  try {
    const snap = await api(`/api/accounts?region=${region}`)
    accounts = Array.isArray(snap?.accounts) ? snap.accounts : []
  } catch {}
  if (accounts.length === 0 && accountId !== '') accounts = [{ id: accountId }]
  for (const acc of accounts) {
    const aid = String(acc?.id ?? '')
    if (aid === '') continue
    const key = `${region}-${dayKey}-${aid}`
    if (autoCheckinDays.has(key)) continue
    try {
      const q = `&account=${encodeURIComponent(aid)}`
      const before = await api(`/api/checkin?region=${region}${q}`)
      if (before?.todayCheckedIn === true) { autoCheckinDays.add(key); continue }
      const answer = await api(`/api/checkin?region=${region}${q}`, { method: 'POST', body: '{}' })
      if (answer?.claim !== undefined || before?.todayCheckedIn === true) {
        autoCheckinDays.add(key)
        await pushStrip()
      }
    } catch {}
  }
}

function noteOf(error, zh) {
  if (error?.code === 'not_logged_in') return zh ? '这台机器还没有 WorkBuddy 登录态' : 'No WorkBuddy sign-in on this machine'
  if (error?.code === 'bridge_down') return zh ? '本地桥没起来，检查插件目录是否完整' : 'Local bridge did not start'
  return String(error?.message ?? error).slice(0, 100)
}


// ── 原生配置读写 ──────────────────────────────────────────────────────────
// 让手机原生面板直接改 provider 配置，不用跳网页版。
// 走官方 settings.mutate(entryId, [{op:"set",path,value}], revision)：
// 和面板「切号」写 accounts.<region> 用的是同一条路径，写完 provider 收到
// loader/volatile-update 自行重载，下一条请求即生效，不需要重启引擎。

/** 读 provider 当前配置快照（只取原生面板关心的字段）。 */
async function readProviderConfig() {
  const svc = settingsRef
  if (svc?.describe === undefined) return null
  try {
    const row = svc.describe().find((r) => r.ns === WB_SETTINGS_NS)
    if (row === undefined) return null
    // describe() 的 value 已是投影后的生效配置（只含 volatile 字段），
    // settings 服务没有 get()，别去调它。
    const cfg = row.value
    if (cfg === undefined || cfg === null) return null
    const slot = region === "cn" ? "cn" : "global"
    const rs = cfg.regions?.[slot] ?? {}
    return {
      revision: row.revision,
      region: slot,
      enabled: rs.enabled !== false,
      showCredits: rs.showCreditsInMainUi !== false,
      imageToolEnabled: rs.imageToolEnabled === true,
      imageModelIds: Array.isArray(rs.imageModelIds) ? rs.imageModelIds : [],
      enabledModelIds: Array.isArray(rs.enabledModelIds) ? rs.enabledModelIds : [],
      offModelIds: Array.isArray(rs.offModelIds) ? rs.offModelIds : [],
      preferredImageModel: typeof rs.preferredImageModel === "string" ? rs.preferredImageModel : "",
    }
  } catch {
    return null
  }
}

/** 写一个字段。path 相对 provider Config 根；失败抛错由调用方兜住。 */
async function writeProviderConfig(path, value) {
  const svc = settingsRef
  if (svc?.mutate === undefined) throw new Error("settings service unavailable")
  const row = svc.describe?.().find((r) => r.ns === WB_SETTINGS_NS)
  await svc.mutate(WB_SETTINGS_NS, [{ op: "set", path, value }], row?.revision)
  return true
}

/** 读当前区域的 provider 配置（regions.<slot>）。 */
function readRegionCfg() {
  const svc = settingsRef
  if (svc?.describe === undefined) return {}
  const slot = region === 'cn' ? 'cn' : 'global'
  const row = svc.describe().find((r) => r.ns === WB_SETTINGS_NS)
  return row?.value?.regions?.[slot] ?? {}
}

/** 写当前区域配置的一个子路径（regions.<slot>.<path>）。 */
async function writeRegionPath(path, value) {
  const svc = settingsRef
  if (svc?.mutate === undefined) throw new Error('settings unavailable')
  const slot = region === 'cn' ? 'cn' : 'global'
  const row = svc.describe().find((r) => r.ns === WB_SETTINGS_NS)
  const ops = [{ op: 'set', path: ['regions', slot, ...path], value }]
  // 同一个 mutate 里把扁平镜像字段也写一遍，App 设置页与面板/网页版始终一致。
  const flatKey = flatKeyForPath(path, slot)
  if (flatKey !== undefined) ops.push({ op: 'set', path: [flatKey], value })
  await svc.mutate(WB_SETTINGS_NS, ops, row?.revision)
}

/**
 * 把配置里的 accounts.<slot> 对齐到 vault 里真实存在的账号 id。
 *
 * 为什么需要：重新登录（换号或退出重登）后上游会给一个新 id，而 provider 配置里
 * 还记着旧 id。provider 按旧 id 找不到凭据，就会回退去找桌面版 auth 文件，报
 * `no signed-in WorkBuddy account found`——看起来像「密钥过期」，其实 token 是好的。
 *
 * 只在该区配置的 id 不在 vault 里、且 vault 里确实有账号时才改；拿不到列表就跳过。
 */
async function syncAccountIds() {
  for (const slot of ['cn', 'global']) {
    try {
      const snap = await api(`/api/accounts?region=${slot}`)
      const ids = Array.isArray(snap?.accounts)
        ? snap.accounts.map((a) => String(a?.id ?? '')).filter((x) => x !== '')
        : []
      if (ids.length === 0) continue
      const svc = settingsRef
      if (svc?.describe === undefined) continue
      const row = svc.describe().find((r) => r.ns === WB_SETTINGS_NS)
      const cur = String(row?.value?.accounts?.[slot] ?? '')
      if (ids.includes(cur)) continue           // 已经对得上
      // 优先用 vault 里标了 selected 的那个，否则用第一个
      const picked = String(
        (snap.accounts.find((a) => a?.selected === true) ?? snap.accounts[0])?.id ?? '',
      )
      if (picked === '') continue
      await svc.mutate(WB_SETTINGS_NS, [{ op: 'set', path: ['accounts', slot], value: picked }], row?.revision)
      console.log(`[dsh-go-workbuddy] accounts.${slot} 已从 ${cur || '(空)'} 校正为 ${picked}`)
    } catch {}
  }
}

/** 一次写多个区域级路径：串行 mutate 会各自读一次 revision，既慢又容易冲突。 */
async function writeRegionPaths(entries) {
  const svc = settingsRef
  if (svc?.mutate === undefined) throw new Error('settings unavailable')
  const slot = region === 'cn' ? 'cn' : 'global'
  const row = svc.describe().find((r) => r.ns === WB_SETTINGS_NS)
  const ops = []
  for (const [path, value] of entries) {
    ops.push({ op: 'set', path: ['regions', slot, ...path], value })
    const flatKey = flatKeyForPath(path, slot)
    if (flatKey !== undefined) ops.push({ op: 'set', path: [flatKey], value })
  }
  await svc.mutate(WB_SETTINGS_NS, ops, row?.revision)
}

/** 切号：写顶层 accounts.<slot>。 */
async function writeSelectedAccount(id) {
  const svc = settingsRef
  if (svc?.mutate === undefined) throw new Error('settings unavailable')
  const slot = region === 'cn' ? 'cn' : 'global'
  const row = svc.describe().find((r) => r.ns === WB_SETTINGS_NS)
  await svc.mutate(WB_SETTINGS_NS, [{ op: 'set', path: ['accounts', slot], value: id }], row?.revision)
}

// ── 面板 ──────────────────────────────────────────────────────────────────

// 直接构造面板 patch：refresh 效果在分屏面板里不触发 data 重跑，用 patch 兜底。
async function buildPatch(zh) {
  const acct = accountId
  const q = `${acct === '' ? '' : '&account=' + encodeURIComponent(acct)}&force=1`
  const [c, k, a, cr, u] = await Promise.allSettled([
    api(`/api/credits?region=${region}${q}`),
    api(`/api/checkin?region=${region}${q}`),
    api(`/api/accounts?region=${region}`),
    api('/api/cache/clear'),
    api(`/api/usage?region=${region}${accountId === '' ? '' : '&account=' + encodeURIComponent(accountId)}`),
  ])
  void cr
  const usage = u.status === 'fulfilled' ? u.value : null
  // provider 的真实积分消耗（deps.turnCredits 出口）：total = 累计消耗积分量。
  const credits = c.status === 'fulfilled' ? c.value : null
  // 保留失败原因：上游拒绝凭据（401）和「还没读到」要分开提示，
  // 否则用户只看到一句「—」，分不清是没数据还是这个号的登录态已经失效。
  const creditErr = c.status === 'rejected' ? c.reason : null
  const creditRejected = creditErr !== null && creditErr !== undefined
    && (Number(creditErr.status) === 401 || /credential was rejected|未登录|凭据/i.test(String(creditErr.message ?? '')))
  const checkin = k.status === 'fulfilled' ? k.value : null
  // 国际版上游没有签到活动（fetchCheckinStatus 返回 active:false），
  // 该区不显示签到相关项，免得「未签 / 0 天」看着像坏了。
  const hasCheckin = region === 'cn' || checkin?.active === true
  const accounts = a.status === 'fulfilled' && Array.isArray(a.value?.accounts) ? a.value.accounts : []
  const sel = acct === '' ? accounts.find((x) => x.selected === true) ?? accounts[0] : accounts.find((x) => String(x.id) === acct)
  const packages = Array.isArray(credits?.packages) ? credits.packages : []
  const total = Number(credits?.total ?? 0)
  return {
    totalText: credits === null ? '—' : fmt(total),
    totalTone: credits === null ? 'warn' : total <= 0 ? 'bad' : 'good',
    totalCaption: credits === null
      ? (creditRejected
          ? (zh ? '这个账号的登录已失效，请点「退出账号」后重新添加' : 'Sign-in expired for this account — sign out and add it again')
          : (zh ? '还没读到' : 'not read'))
      : zh ? `共 ${packages.length} 个积分包` : `${packages.length} packages`,
    regionText: region === 'cn' ? (zh ? '国内版' : 'CN') : (zh ? '国际版' : 'Global'),
    accountText: sel === undefined ? '—' : clip(String(sel.accountName || sel.id || '—'), 18),
    // 主面板行与按钮按区域裁剪（见 hasCheckin）
    // 这里放的是最终字符串，不能再套 { $: 'data.xxx' }——那是视图层的绑定语法，
    // 放进 data 里会被当成字面对象，App 渲染成空白。
    headItems: [
      [zh ? '区域' : 'Region', region === 'cn' ? (zh ? '国内版' : 'CN') : (zh ? '国际版' : 'Global')],
      [zh ? '账号' : 'Account', sel === undefined ? '—' : clip(String(sel.accountName || sel.id || '—'), 18)],
      ...(hasCheckin ? [
        [zh ? '今日签到' : 'Checked in', checkin === null ? '—' : checkin.todayCheckedIn === true ? (zh ? '已签' : 'done') : (zh ? '未签' : 'pending')],
        [zh ? '连续天数' : 'Streak', checkin === null ? '—' : `${Number(checkin.streakDays ?? 0)} ${zh ? '天' : 'days'}`],
        [zh ? '今日获得' : 'Earned today', checkin === null ? '—' : `${fmt(Number(checkin.todayCredit ?? 0))} ${zh ? '积分' : 'credits'}`],
      ] : []),
      [zh ? '即将过期' : 'Expiring', credits === null ? '—' : `${fmt(Number(credits.expiringSoon ?? 0))} ${zh ? '积分' : 'credits'}`],
    ],
    mainActions: [
      { label: zh ? '刷新' : 'Refresh', action: 'refresh', style: 'primary' },
      ...(hasCheckin ? [{ label: zh ? '签到' : 'Check in', action: 'checkin' }] : []),
      { label: zh ? '加账号' : 'Add account', action: 'add' },
      { label: zh ? '退出账号' : 'Sign out', action: 'logout' },
    ],
    checkinText: checkin === null ? '—' : checkin.todayCheckedIn === true ? (zh ? '已签' : 'done') : (zh ? '未签' : 'pending'),
    streakText: checkin === null ? '—' : `${Number(checkin.streakDays ?? 0)} 天`,
    todayCreditText: checkin === null ? '—' : `${fmt(Number(checkin.todayCredit ?? 0))} ${zh ? '积分' : 'credits'}`,
    expiringText: credits === null ? '—' : `${fmt(Number(credits.expiringSoon ?? 0))} ${zh ? '积分' : 'credits'} · ${(() => { const ms = credits.nearestExpiryMs; if (!Number.isFinite(ms) || ms <= 0) return '—'; const dd = new Date(ms); return zh ? `${dd.getMonth() + 1}月${dd.getDate()}日` : `${dd.getMonth() + 1}/${dd.getDate()}`; })()}`,
    packages: packages.slice(0, 8).map((p) => ({
      title: clip(String(p.packageName || (p.monthly === true ? (zh ? '月度包' : 'Monthly') : (zh ? '积分包' : 'Package'))), 20),
      subtitle: `${dayText(p.monthly === true ? p.refreshAtMs : p.expiresAtMs)} ${p.monthly === true ? (zh ? '刷新' : 'reset') : (zh ? '到期' : 'expires')}`,
      trailing: fmt(Number(p.remain ?? 0)),
      tone: Number(p.remain ?? 0) <= 0 ? 'muted' : 'good',
    })),
    accountItems: accounts.map((x) => {
      const on = String(x.id) === String(acct === '' ? sel?.id ?? '' : acct)
      return {
        title: clip(String(x.accountName || x.id), 24),
        subtitle: on ? (zh ? '当前使用' : 'in use') : (zh ? '点一下切换到这个账号' : 'tap to switch'),
        trailing: on ? (zh ? '当前' : 'now') : (zh ? '切换' : 'switch'),
        tone: on ? 'good' : 'muted',
        action: { id: 'switch-account', args: { account: String(x.id) } },
      }
    }),
    usageCats: (() => { const h = usage?.hours ?? {}; return Object.keys(h).sort((x, y) => Number(x) - Number(y)).map((k) => `${Number(k)}时`) })(),
    usageVals: (() => { const h = usage?.hours ?? {}; return Object.keys(h).sort((x, y) => Number(x) - Number(y)).map((k) => Number(h[k]?.credit ?? 0)) })(),
    usageCreditText: (() => { const v = Number(usage?.credit ?? 0); return `${v > 0 ? v.toFixed(2) : '0'} ${zh ? '积分' : 'credits'}` })(),
    // 配置区：原生面板直接改 provider，写的是同一个 settings 存储。
    usageTurnsText: `${Number(usage?.turns ?? 0)} ${zh ? '轮' : 'turns'}`,
    hasUsage: Number(usage?.credit ?? 0) > 0 || Object.keys(usage?.hours ?? {}).length > 0,
    regionSwitchLabel: region === 'cn' ? (zh ? '切到国际版' : 'Switch to Global') : (zh ? '切到国内版' : 'Switch to CN'),
    note: zh ? `数据来自本机 WorkBuddy 登录态 · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} 更新` : 'Updated',
    noteTone: credits === null ? (creditRejected ? 'bad' : 'warn') : 'info',
  }
}

function mainPanel(ctx) {
  ctx.dshGo.panel('wb-main', {
    view: (scope, caps) => {
      const zh = isZh(caps)
      return {
        type: 'stack',
        title: zh ? 'WorkBuddy 积分' : 'WorkBuddy credits',
        children: [
          { type: 'actions', items: [
            { label: zh ? '自动任务' : 'Automation', action: 'open-accounts', icon: 'repeat' },
            { label: zh ? '模型' : 'Models', action: 'open-models', icon: 'model' },
          ] },
          { type: 'metric', label: zh ? '剩余积分' : 'Credits left', value: { $: 'data.totalText' }, tone: { $: 'data.totalTone' }, caption: { $: 'data.totalCaption' } },
          // 签到相关的三项只在国内版显示：国际版上游 checkin 返回 active=false，
          // 那个区没有签到活动，留着只会显示「未签 / 0 天」看起来像坏了。
          { type: 'keyValue', items: { $: 'data.headItems' } },
          { type: 'keyValue', items: [
            [zh ? '今日消耗' : 'Spent today', { $: 'data.usageCreditText' }],
            [zh ? '今日轮次' : 'Turns today', { $: 'data.usageTurnsText' }],
          ] },
          { type: 'chart', kind: 'bar', categories: { $: 'data.usageCats' }, series: [{ values: { $: 'data.usageVals' } }], unit: zh ? '积分' : 'credit', caption: zh ? '今日按小时消耗积分' : 'credits by hour today' },
          { type: 'list', items: { $: 'data.packages' } },
          { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
          { type: 'text', text: { $: 'data.accountNote' }, tone: 'muted' },
          { type: 'list', items: { $: 'data.accountItems' } },
          { type: 'actions', items: { $: 'data.mainActions' } },
          { type: 'callout', text: zh ? '详细参数（诊断、SDK等）请回到 网页版「我的→设置→ WorkBuddy」修改——原生界面不支持该格式。' : 'Detailed settings (diagnostics, SDK) are available in the web app under Me → Settings → WorkBuddy.', tone: 'info' },
          { type: 'actions', items: [
            { label: { $: 'data.regionSwitchLabel' }, action: 'region' },
            { label: zh ? '鼓励一下 ★' : 'Star on GitHub ★', action: 'cheer', style: 'plain' },
          ] },
        ],
      }
    },
    data: (scope, emit, caps) => {
      const zh = isZh(caps)
      let stopped = false
      const tick = async () => {
        if (stopped) return
        try {
          const patch = await buildPatch(zh)
          if (!stopped) emit({ ...patch })
        } catch {}
      }
      void tick()
      const timer = setInterval(() => void tick(), 3000)
      return () => { stopped = true; clearInterval(timer) }
    },
    actions: {
      'open-accounts': () => ({ open: 'panel:wb-accounts' }),
      'open-models': () => ({ open: 'panel:wb-models' }),
      // 「鼓励一下 ★」：点开作者自己的 GitHub 仓库（只收 https，App 会先确认）。
      cheer: () => ({ link: 'https://github.com/aploses/dsh-go-workbuddy' }),
      // 原生改配置：直接写 provider，不跳网页版。
      refresh: async (scope, event) => {
        const zh = isZh(event)
        await pushStrip()
        try { return { patch: await buildPatch(zh), toast: clip(zh ? '已刷新' : 'Refreshed', 40) } }
        catch { return { refresh: true } }
      },
      checkin: (scope, event) => doCheckin(isZh(event)),
      'switch-account': async (scope, event) => {
        const zh = isZh(event)
        const picked = String(event?.value?.account ?? '')
        if (picked === '') return { toast: clip(zh ? '没拿到账号' : 'No account', 40) }
        accountId = picked
        saveAccount(picked)
        // 把选择写进 provider 的账号钉选，让「聊天真正用的账号」跟着切（不只是积分面板）。
        // accounts.<region> 是 asVolatile 字段，mutate 是官方写路径；写完下一条请求即生效，无需重启。
        let pinned = false
        try {
          const slot = region === 'cn' ? 'cn' : 'global'
          const svc = settingsRef
          const row = svc?.describe?.().find((r) => r.ns === WB_SETTINGS_NS)
          await svc.mutate(WB_SETTINGS_NS, [{ op: 'set', path: ['accounts', slot], value: picked }], row?.revision)
          pinned = true
        } catch (e) {
          console.warn('[local-workbuddy] pin account failed:', String(e?.message ?? e))
        }
        void pushStrip()
        try {
          return { patch: await buildPatch(zh), toast: clip(zh ? (pinned ? '已切换账号，聊天也用这个号' : '已切换账号（显示）') : (pinned ? 'Switched chat account' : 'Switched view only'), 40) }
        } catch {
          return { refresh: true, toast: clip(zh ? '切换中…' : 'Switching…', 40) }
        }
      },
      logout: async (scope, event) => {
        const zh = isZh(event)
        let target = accountId
        if (target === '') {
          try {
            const list = await api(`/api/accounts?region=${region}`)
            const accs = Array.isArray(list?.accounts) ? list.accounts : []
            target = String(accs.find((x) => x.selected === true)?.id ?? accs[0]?.id ?? '')
          } catch {}
        }
        if (target === '') return { toast: clip(zh ? '没有可退出的账号' : 'No account', 40) }
        if (logoutArmed !== target) {
          logoutArmed = target
          setTimeout(() => { if (logoutArmed === target) logoutArmed = '' }, 8000)
          return { toast: clip(zh ? '再点一次「退出账号」确认' : 'Tap again to confirm', 40) }
        }
        logoutArmed = ''
        try {
          await api(`/api/account/remove?region=${region}&account=${encodeURIComponent(target)}`, { method: 'POST', body: '{}' })
        } catch (error) {
          return { toast: clip(zh ? `退出失败：${error?.code ?? '网络'}` : 'Sign out failed', 40) }
        }
        // 退出的若是当前账号，回到默认
        if (accountId === target) { accountId = ''; saveAccount('') }
        await pushStrip()
        return { patch: await buildPatch(zh), toast: clip(zh ? '已退出该账号（本机登录态已删）' : 'Signed out', 40) }
      },
      add: (scope, event) => startLogin(isZh(event), true),
      login: (scope, event) => startLogin(isZh(event), true),
      region: async (scope, event) => {
        const zh = isZh(event)
        region = region === 'cn' ? 'global' : 'cn'
        saveRegion(region)
        // 每个区域记住自己的账号选择，切回来时恢复，而不是一律清空。
        accountId = loadAccount(region)
        try {
          return { patch: await buildPatch(zh), toast: clip(zh ? `已切到${region === 'cn' ? '国内版' : '国际版'}` : `Switched to ${region}`, 40) }
        } catch { return { refresh: true } }
      },
    },
  })

  // ── 账号面板：切号 + 自动任务 ──────────────────────────────────────────
  ctx.dshGo.panel('wb-accounts', {
    view: (scope, caps) => {
      const zh = isZh(caps)
      return {
        type: 'stack',
        title: zh ? '自动任务' : 'Automation',
        children: [
          { type: 'text', text: zh ? '改完立即写入 provider。切换账号请回主面板。' : 'Changes apply immediately. Switch accounts from the main panel.', tone: 'muted' },
          { type: 'options', id: 'autoTasks', multi: true, options: { $: 'data.autoOptions' }, selected: { $: 'data.autoSelected' } },
          { type: 'actions', items: [{ label: zh ? '刷新' : 'Refresh', action: 'refresh' }] },
        ],
      }
    },
    data: (scope, emit, caps) => {
      const zh = isZh(caps)
      let stopped = false
      const tick = async () => {
        try {
          // 直接读 provider 的真实配置（regions.cn.pool.*），与网页版同一份。
          const pool = readRegionCfg()?.pool ?? {}
          if (!stopped) emit({
            // 国际版没有签到活动，不列这一项（国内版照旧）。
            autoOptions: [
              { label: zh ? '启用账号池' : 'Account pool', value: 'pool' },
              ...(region === 'cn' ? [{ label: zh ? '每天自动签到' : 'Daily check-in', value: 'checkin' }] : []),
              { label: zh ? '自动兑换成长奖励' : 'Redeem growth', value: 'redeem' },
              { label: zh ? '自动点亮今日活跃' : 'Light up activity', value: 'activity' },
            ],
            autoSelected: [
              ...(pool.enabled === true ? ['pool'] : []),
              ...(pool.autoCheckin === true ? ['checkin'] : []),
              ...(pool.growthRedeem === true ? ['redeem'] : []),
              ...(pool.growthActivity === true ? ['activity'] : []),
            ],
          })
        } catch {}
      }
      void tick()
      return () => { stopped = true }
    },
    actions: {
      autoTasks: async (scope, event) => {
        const zh = isZh(event)
        const raw = event?.value?.values ?? event?.value?.value ?? event?.value
        const picked = Array.isArray(raw) ? raw : []
        try {
          // 一次 mutate 写完，不再串行写 3–4 次（那是「延时好大」的主因）。
          const entries = [
            [['pool', 'enabled'], picked.includes('pool')],
            [['pool', 'growthRedeem'], picked.includes('redeem')],
            [['pool', 'growthActivity'], picked.includes('activity')],
          ]
          // 国际版没有签到活动，不碰 autoCheckin，保持该区原有值。
          if (region === 'cn') entries.push([['pool', 'autoCheckin'], picked.includes('checkin')])
          await writeRegionPaths(entries)
          // 直接回填勾选状态，不重新读（写入后 describe 可能还没刷新，重取会导致勾选闪一下又消失）
          return { patch: { autoSelected: picked }, toast: zh ? '自动任务已更新' : 'Updated' }
        } catch (e) {
          return { toast: clip(zh ? '保存失败：' + String(e?.message ?? e).slice(0, 12) : 'Save failed', 40) }
        }
      },
      refresh: () => ({ refresh: true }),
    },
  })

  // ── 模型面板：列表 + 点一行切换启用 ────────────────────────────────────
  ctx.dshGo.panel('wb-models', {
    view: (scope, caps) => {
      const zh = isZh(caps)
      return {
        type: 'stack',
        title: zh ? '模型' : 'Models',
        children: [
          { type: 'text', text: zh ? '点一行切换是否启用。上下文、推理强度、测速请回网页版。' : 'Tap a row to enable or disable. Details live in the web card.', tone: 'muted' },
          { type: 'list', items: { $: 'data.modelRows' } },
          { type: 'text', text: zh ? '可看图的模型（点一行切换）' : 'Vision models (tap to toggle)', tone: 'muted' },
          { type: 'list', items: { $: 'data.visionRows' } },
          { type: 'text', text: zh ? '思考深度（点一行切换档位，跟随=用上游默认）' : 'Thinking effort (tap a row to cycle; Follow = upstream default)', tone: 'muted' },
          { type: 'list', items: { $: 'data.effortRows' } },
          { type: 'actions', items: [{ label: zh ? '刷新' : 'Refresh', action: 'refresh' }] },
        ],
      }
    },
    data: (scope, emit, caps) => {
      const zh = isZh(caps)
      let stopped = false
      const tick = async () => {
        try {
          const res = await api('/v1/models?region=' + region).catch(() => ({ data: [] }))
          const list = Array.isArray(res?.data) ? res.data : []
          const cfg = readRegionCfg()
          const enabledIds = Array.isArray(cfg?.enabledModelIds) ? cfg.enabledModelIds : null
          const rows = list.map((m) => {
            const raw = m.raw ?? m
            const on = enabledIds === null || enabledIds.length === 0 ? true : enabledIds.includes(raw.id)
            const mult = typeof raw.creditMultiplier === 'number' ? 'x' + raw.creditMultiplier : ''
            const ctxK = typeof raw.contextWindow === 'number' ? Math.round(raw.contextWindow / 1000) + 'K' : ''
            return {
              title: (raw.name || raw.id) + (mult ? '  ' + mult : ''),
              subtitle: [ctxK + (zh ? ' 上下文' : ' ctx'), raw.supportsImages ? (zh ? '可看图' : 'vision') : ''].filter(Boolean).join(' · '),
              trailing: on ? (zh ? '已启用' : 'On') : (zh ? '已关闭' : 'Off'),
              action: { id: 'toggle-model', args: { model: raw.id, on: !on } },
            }
          })
          const imageIds = Array.isArray(cfg?.imageModelIds) ? cfg.imageModelIds : []
          const visionModels = list.filter((m) => (m.raw ?? m).supportsImages === true)
          const allVisionIds = visionModels.map((m) => (m.raw ?? m).id)
          // imageModelIds 为空 = 上游按「支持看图的全开」处理
          const visionRows = visionModels.map((m) => {
            const raw = m.raw ?? m
            const on = imageIds.length === 0 ? true : imageIds.includes(raw.id)
            const mult = typeof raw.creditMultiplier === 'number' ? 'x' + raw.creditMultiplier : ''
            return {
              title: raw.name || raw.id,
              subtitle: mult,
              trailing: on ? (zh ? '可看图' : 'Vision on') : (zh ? '不看图' : 'Vision off'),
              action: { id: 'toggle-vision', args: { model: raw.id, on: !on } },
            }
          })
          // 思考深度：只列支持多档的模型；档位来自各模型 reasoning.supportedEfforts。
          const savedEfforts = (cfg?.defaultThinkingEfforts && typeof cfg.defaultThinkingEfforts === 'object') ? cfg.defaultThinkingEfforts : {}
          const effortRows = []
          for (const m of list) {
            const raw = m.raw ?? m
            const supported = Array.isArray(raw.reasoning?.supportedEfforts) ? raw.reasoning.supportedEfforts : []
            const levels = EFFORT_LEVELS.filter((x) => supported.includes(x))
            // 只有 0 或 1 个非 off 档位的模型没有可调意义（比如 Hy4 只有 high），不显示。
            if (levels.filter((x) => x !== 'off').length < 2) continue
            const cur = typeof savedEfforts[raw.id] === 'string' ? savedEfforts[raw.id] : ''
            effortRows.push({
              title: (raw.name || raw.id).slice(0, 22),
              subtitle: zh ? '当前：' + effortName(cur, true) : 'Now: ' + effortName(cur, false),
              trailing: effortName(cur, zh),
              action: { id: 'cycle-effort', args: { model: raw.id } },
            })
          }
          if (!stopped) emit({ modelRows: rows, visionRows, effortRows })
        } catch {}
      }
      void tick()
      return () => { stopped = true }
    },
    actions: {
      'toggle-model': async (scope, event) => {
        const zh = isZh(event)
        const modelId = String(event?.value?.model ?? '')
        const wantOn = event?.value?.on === true
        if (modelId === '') return { toast: zh ? '没拿到模型' : 'No model' }
        try {
          // enabledModelIds 为空 = 「全部启用」（上游按全量处理）。空列表直接 filter 会
          // 得到空列表，重算后 item 仍是「已启用」，点关闭看起来毫无反应。
          // 所以空列表要先展开成本区域的全集，再增删 —— 与 toggle-vision 的处理保持一致。
          const cfg = readRegionCfg()
          let cur = Array.isArray(cfg?.enabledModelIds) ? cfg.enabledModelIds.slice() : []
          if (cur.length === 0) {
            const res0 = await api('/v1/models?region=' + region).catch(() => ({ data: [] }))
            const list0 = Array.isArray(res0?.data) ? res0.data : []
            cur = list0.map((m) => (m.raw ?? m).id)
          }
          let next
          if (wantOn) next = cur.includes(modelId) ? cur : [...cur, modelId]
          else next = cur.filter((x) => x !== modelId)
          await writeRegionPath(['enabledModelIds'], next)
          // 本地按 next 重算列表并 patch，不重读 describe（避免闪一下又还原）
          const res = await api('/v1/models?region=' + region).catch(() => ({ data: [] }))
          const list = Array.isArray(res?.data) ? res.data : []
          const rows = list.map((m) => {
            const raw = m.raw ?? m
            const on = next.length === 0 ? true : next.includes(raw.id)
            const mult = typeof raw.creditMultiplier === 'number' ? 'x' + raw.creditMultiplier : ''
            const ctxK = typeof raw.contextWindow === 'number' ? Math.round(raw.contextWindow / 1000) + 'K' : ''
            return {
              title: (raw.name || raw.id) + (mult ? '  ' + mult : ''),
              subtitle: [ctxK + (zh ? ' 上下文' : ' ctx'), raw.supportsImages ? (zh ? '可看图' : 'vision') : ''].filter(Boolean).join(' · '),
              trailing: on ? (zh ? '已启用' : 'On') : (zh ? '已关闭' : 'Off'),
              action: { id: 'toggle-model', args: { model: raw.id, on: !on } },
            }
          })
          return { patch: { modelRows: rows }, toast: zh ? (wantOn ? '已启用' : '已关闭') : (wantOn ? 'Enabled' : 'Disabled') }
        } catch (e) {
          return { toast: clip(zh ? '保存失败：' + String(e?.message ?? e).slice(0, 12) : 'Save failed', 40) }
        }
      },
      // 思考深度：点一行按「跟随 → 该模型支持的各档 → 跟随」循环，写入
      // regions.<slot>.defaultThinkingEfforts[模型id]，与网页设置卡同一份配置。
      'cycle-effort': async (scope, event) => {
        const zh = isZh(event)
        const modelId = String(event?.value?.model ?? '')
        if (modelId === '') return { toast: zh ? '没拿到模型' : 'No model' }
        try {
          const cfg = readRegionCfg()
          const saved = (cfg?.defaultThinkingEfforts && typeof cfg.defaultThinkingEfforts === 'object') ? { ...cfg.defaultThinkingEfforts } : {}
          // 从 /v1/models 读这个模型支持的档位（与列表渲染一致）
          const res = await api('/v1/models?region=' + region).catch(() => ({ data: [] }))
          const list = Array.isArray(res?.data) ? res.data : []
          const raw = list.map((m) => m.raw ?? m).find((m) => m.id === modelId)
          const supported = Array.isArray(raw?.reasoning?.supportedEfforts) ? raw.reasoning.supportedEfforts : []
          const levels = EFFORT_LEVELS.filter((x) => supported.includes(x))
          if (levels.length === 0) return { toast: zh ? '这个模型不支持调思考档位' : 'No effort levels for this model' }
          const cur = typeof saved[modelId] === 'string' ? saved[modelId] : ''
          // 循环顺序：''（跟随）→ levels[0] → ... → levels[n-1] → ''（跟随）
          let next = ''
          const idx = levels.indexOf(cur)
          if (idx === -1) next = levels[0]
          else if (idx < levels.length - 1) next = levels[idx + 1]
          else next = ''
          if (next === '') delete saved[modelId]
          else saved[modelId] = next
          await writeRegionPath(['defaultThinkingEfforts'], saved)
          // 本地按新的 saved 重算整段思考深度列表并 patch。
          // 不能只 return { refresh: true }：describe() 有快照延迟，重读会拿到旧值，
          // 于是提示变了、列表还是「跟随默认」。
          const effortRows = []
          for (const m of list) {
            const one = m.raw ?? m
            const sup = Array.isArray(one.reasoning?.supportedEfforts) ? one.reasoning.supportedEfforts : []
            const lv = EFFORT_LEVELS.filter((x) => sup.includes(x))
            if (lv.filter((x) => x !== 'off').length < 2) continue
            const c = typeof saved[one.id] === 'string' ? saved[one.id] : ''
            effortRows.push({
              title: (one.name || one.id).slice(0, 22),
              subtitle: zh ? '当前：' + effortName(c, true) : 'Now: ' + effortName(c, false),
              trailing: effortName(c, zh),
              action: { id: 'cycle-effort', args: { model: one.id } },
            })
          }
          return { patch: { effortRows }, toast: zh ? `思考深度：${effortName(next, true)}` : `Effort: ${effortName(next, false)}` }
        } catch (e) {
          return { toast: clip(zh ? '保存失败：' + String(e?.message ?? e).slice(0, 12) : 'Save failed', 40) }
        }
      },
      'toggle-vision': async (scope, event) => {
        const zh = isZh(event)
        const modelId = String(event?.value?.model ?? '')
        const wantOn = event?.value?.on === true
        if (modelId === '') return { toast: zh ? '没拿到模型' : 'No model' }
        try {
          // imageModelIds 为空表示「支持看图的全开」，先展开成全集再增删
          let cur = Array.isArray(readRegionCfg()?.imageModelIds) ? readRegionCfg().imageModelIds.slice() : []
          if (cur.length === 0) {
            const res = await api('/v1/models?region=' + region).catch(() => ({ data: [] }))
            const list = Array.isArray(res?.data) ? res.data : []
            cur = list.filter((m) => (m.raw ?? m).supportsImages === true).map((m) => (m.raw ?? m).id)
          }
          const next = wantOn ? [...new Set([...cur, modelId])] : cur.filter((x) => x !== modelId)
          await writeRegionPath(['imageModelIds'], next)
          // 本地重算看图列表并 patch
          const res2 = await api('/v1/models?region=' + region).catch(() => ({ data: [] }))
          const list2 = Array.isArray(res2?.data) ? res2.data : []
          const visionRows = list2.filter((m) => (m.raw ?? m).supportsImages === true).map((m) => {
            const raw = m.raw ?? m
            const on = next.length === 0 ? true : next.includes(raw.id)
            const mult = typeof raw.creditMultiplier === 'number' ? 'x' + raw.creditMultiplier : ''
            return {
              title: raw.name || raw.id,
              subtitle: mult,
              trailing: on ? (zh ? '可看图' : 'Vision on') : (zh ? '不看图' : 'Vision off'),
              action: { id: 'toggle-vision', args: { model: raw.id, on: !on } },
            }
          })
          return { patch: { visionRows }, toast: zh ? (wantOn ? '已允许看图' : '已禁止看图') : (wantOn ? 'Vision on' : 'Vision off') }
        } catch (e) {
          return { toast: clip(zh ? '保存失败：' + String(e?.message ?? e).slice(0, 12) : 'Save failed', 40) }
        }
      },
      refresh: () => ({ refresh: true }),
    },
  })

}


// ── 原生设置界面 ──────────────────────────────────────────────────────────
// dsh-go-bridge（App 侧）只给「导出 Config 且 toJSON 可用」的 entry 画原生设置页
// （plugin-config.js 里 schema = entry.fiber.runtime.Config，拿不到就判 no-schema，
//  界面回退成「在网页版打开」）。这里提供一组扁平、易渲染的开关，App 读 schema
// 就能生成原生页面；用户改动后由下面的同步逻辑写进 provider 的真实配置。
// 上游 26 个字段的中文说明。标题由 App 从字段名生成（改不了），
// 但每条下面的说明可以用 description() 覆盖成中文。
const ZH_DESC = {
  authFile: 'WorkBuddy 桌面授权文件路径（默认使用 App 自带位置）',
  accountId: '已废弃：分区前的账号选择器，归入其所属区域',
  accounts: '各区域使用哪个账号（cn / global）',
  regions: '各区域的模型目录与选择（cn / global）',
  lastCatalog: '已废弃：分区前的 CN 模型目录',
  enabledModelIds: '已废弃：分区前的 CN 模型启用列表',
  imageModelIds: '已废弃：分区前的 CN 读图模型',
  contextBudgets: '已废弃：分区前的 CN 上下文预算',
  cliBridge: '可选的 CodeBuddy CLI 通道；默认关闭，与主链路互不影响',
  webSearch: '让 DSH 的联网搜索使用已登录的 WorkBuddy 账号',
  sidebarPanel: '在 DSH 侧边栏加一个 WorkBuddy 面板（导航行，点开卡片）',
  channelPerturbation: '何时对扫描到的消息做不可见字符扰动：关 / failure / always',
  usageIdentity: '在出站请求里带上对话 id（官方客户端的 32 位 UUIDv7 形式）',
  stableConversationId: '路线 A（默认开）：把 X-Conversation-ID 固定为从请求体不变前缀派生的亲和键，以复用上游前缀缓存',
  sessionConversationId: '路线 B（默认关）：从宿主会话 id 派生上游的 X-Conversation-ID',
  wireProfile: '出站身份档位。balanced（默认）让每个请求走均衡档',
  pollIntervalMs: '卡片刷新账号表的间隔：60000（1 分钟）/ 300000（5 分钟）等',
  deviceSdkEnabled: '真机 SDK 总开关，默认关闭',
  deviceToken: '可选的 X-Device-Token，由文件提供并按 ttlMs 重新读取',
  keepPromptLast: '把宿主注入的运行上下文移到真实提示词之前，让提示词保持最后',
  extraInjectedPrefixes: '额外按「宿主注入前缀」处理的字面前缀',
  dropForeignThinking: '丢弃会被 pi-ai 当作正文发布的外来思考块',
  dropAllThinking: '请求发出前剥离全部历史思考块',
  trustedHosts: '反代部署时，设置卡路由额外接受的 Host 白名单',
  sessionTitle: '把宿主会话标题请求改到隐藏的轻量模型上',
  channelRejectContinue: '最后手段（不是 11128 的修复）：网关拒绝某轮后继续尝试',
}

// 这些字段是 dict/array 结构，App 只能渲染成「X 项」再跳网页版，原生页里没有意义，
// 直接 hidden 掉（配置仍然保留，只是不显示）。
const HIDDEN_FIELDS = new Set([
  'accountId',
  'accounts', 'regions', 'lastCatalog', 'enabledModelIds', 'imageModelIds',
  'contextBudgets', 'cliBridge', 'webSearch', 'deviceToken',
  'extraInjectedPrefixes', 'trustedHosts', 'sessionTitle', 'channelRejectContinue',
])

/** 给上游字段套上中文说明；没列到的保持原样。 */
const upstreamZh = {}
for (const [key, schema] of Object.entries(core.Config.dict)) {
  let next = ZH_DESC[key] !== undefined ? schema.description(ZH_DESC[key]) : schema
  if (HIDDEN_FIELDS.has(key)) next = next.hidden()
  upstreamZh[key] = next
}

export const Config = Schema.object({
  // 只保留上游自己的字段：App 原生设置页改的都是 provider 的真实配置，直接生效，
  // 不需要任何同步。账号/模型这类嵌套结构由原生面板直接读写 regions.*。
  ...upstreamZh,
  // ── 区域级开关的扁平镜像 ──────────────────────────────────────────────
  // regions.<区域>.* 是嵌套结构，App 原生设置页渲染不了。这里给当前区域最常用的
  // 几个开关做扁平副本：App 改的是这些，apply() 里再同步进 regions.<区域>。
  // 读的时候以 regions 里的真实值为准（见 syncRegionMirrors）。
  regionEnabled: Schema.boolean().default(true)
    .description('启用当前区域（关掉后这个区域的模型从模型选择器移除）'),
  regionShowCredits: Schema.boolean().default(true)
    .description('在输入框上方显示本区域剩余积分'),
  regionShowNewModels: Schema.boolean().default(false)
    .description('在模型名后显示「· N 新模型」标记'),
  regionCreditPosition: Schema.union(['composer', 'stats']).default('composer')
    .description('积分显示位置：composer（输入框上方）/ stats（统计区）'),
  poolEnabled: Schema.boolean().default(false)
    .description('启用本区域账号池：一次请求失败时在池内其他账号重试'),
  poolAutoCheckin: Schema.boolean().default(false)
    .description('每天自动签到（仅国内版有效；国际版没有签到活动）'),
  poolGrowthRedeem: Schema.boolean().default(false)
    .description('自动兑换成长奖励（两个区域都支持；只写网关标记为可领的档位）'),
  poolGrowthActivity: Schema.boolean().default(false)
    .description('每天点亮一次今日活跃，消耗少量积分（两个区域都支持）'),
}).description('这里只放常用开关。详细参数（账号池成员、模型目录、诊断、SDK）请回到网页版「设置 → 能力 → WorkBuddy」修改。')


// 区域级镜像字段 → regions.<slot> 的路径映射。
const REGION_MIRROR_MAP = [
  ['regionEnabled', ['enabled']],
  ['regionShowCredits', ['showCreditsInMainUi']],
  ['regionShowNewModels', ['showNewModelsInMainUi']],
  ['regionCreditPosition', ['creditPosition']],
  ['poolEnabled', ['pool', 'enabled']],
  ['poolAutoCheckin', ['pool', 'autoCheckin']],
  ['poolGrowthRedeem', ['pool', 'growthRedeem']],
  ['poolGrowthActivity', ['pool', 'growthActivity']],
]

/**
 * 把 regions 内的相对路径映射回扁平镜像字段名。
 * 例：['pool','autoCheckin'] → 'poolAutoCheckin'；没有对应则返回 undefined。
 * 只有当前区域的镜像字段才存在（global 的 poolAutoCheckin 不映射）。
 */
function flatKeyForPath(path, slot) {
  for (const [key, target] of REGION_MIRROR_MAP) {
    if (slot === 'global' && key === 'poolAutoCheckin') continue
    if (target.length !== path.length) continue
    let same = true
    for (let i = 0; i < path.length; i += 1) if (target[i] !== path[i]) { same = false; break }
    if (same) return key
  }
  return undefined
}

/**
 * ⚠️ 改这里前必读 —— 踩过的坑：
 *   - 面板/网页版设置卡写 regions.<slot>.*；App 设置页(能力页)写扁平字段
 *     poolAutoCheckin 等。同一份 config 的不同字段，互不相知。
 *   - 早期 apply() 拿扁平字段覆盖 regions，而 Schema 有 .default(false)，
 *     导致用户在面板勾的开关下次加载被冲回 false（自动签到反复自己关掉）。
 *   - 只做「regions 有值就跳过」也不行：设置页改扁平字段会失效。
 *   - 设置页改 config 走 fiber.resolveConfig，**不重新 apply**，所以只靠
 *     apply() 同步拿不到设置页改动；必须在 internal/config 钩子里捕获。
 *   - settings/document-updated 只在 describe() 里 raw 变化时 emit，不可靠。
 *   - 正确解法：写 regions 时同一次 mutate 写扁平字段（见 writeRegionPath）
 *     + internal/config 钩子反向同步 + 只在值不同时写 + 并发守卫防递归。
 *
 * 区域级镜像字段 → regions.<当前区域>，把设置页的改动同步进去。
 *
 * 背景：App 原生设置页改的是扁平字段（regionEnabled 等），provider 真正读的是
 * regions.<slot>.*。早期实现每次拿到 config 都比对并写回，导致两个问题：
 *
 * 1. Schema 的 `.default(false)` 让 poolAutoCheckin 这类布尔字段**永远**有值。
 *    用户在面板里勾上「每天自动签到」（写进 regions.cn.pool.autoCheckin=true），
 *    下次插件加载时这里又拿扁平字段的 false 覆盖回去 —— 就是「自动签到自己关掉」。
 * 2. 扁平字段与 regions.* 变成两个各自可写的权威来源，谁最后写谁生效。
 *
 * 现在只做单向迁移：某个 regions 路径**还没有值**时，才用扁平字段补一次；
 * 之后 regions.* 是唯一权威，面板与网页版都写它，这里不再反向覆盖。
 */
async function syncRegionMirrors(raw) {
  if (raw === null || typeof raw !== 'object') return
  const slot = region === 'cn' ? 'cn' : 'global'
  for (const [key, path] of REGION_MIRROR_MAP) {
    const v = raw[key]
    if (v === undefined) continue
    if (typeof v !== 'boolean' && typeof v !== 'string') continue
    // 只有签到是国际版没有的（上游 checkin 返回 active:false）；
    // growthRedeem / growthActivity 上游明确支持两个区域，照常迁移。
    if (slot === 'global' && key === 'poolAutoCheckin') continue
    try {
      const cfg = readRegionCfg()
      const cur = path.reduce((o, k) => (o === null || typeof o !== 'object' ? undefined : o[k]), cfg)
      // 设置页改过扁平字段才会与 regions 不一致；面板/网页版写 regions 时已经
      // 同步写回扁平字段，所以正常情况下两边相等，这里不会误覆盖。
      if (cur === v) continue
      await writeRegionPath(path, v)
    } catch {}
  }
}

/**
 * internal/config 钩子调用版：把被设置页改动的扁平字段同步进 regions。
 * 只在值确实不同的时候写，且失败静默（不能把配置解析搞挂）。
 */
let syncHookRunning = false
async function syncRegionMirrorsFromHook(raw) {
  // 钩子可能被同一批写入触发多次，串行化避免并发 mutate 撞 revision。
  if (syncHookRunning) return
  syncHookRunning = true
  try {
    await syncRegionMirrors(raw)
  } catch {} finally {
    syncHookRunning = false
  }
}

/** 把本插件 Config 的开关同步进 provider 的真实配置。
 *  只在字段是布尔或非空字符串时写，避免默认值覆盖掉 provider 已有的精细设置。 */

// ── 入口 ──────────────────────────────────────────────────────────────────

export function apply(ctx, rawConfig) {
  // 先跑上游：注册 provider、起 shim、挂全部 /plugins 路由。
  core.apply(ctx, rawConfig)
  // 能力页里的区域级开关是扁平镜像，写进 provider 真正读的 regions.<当前区域>。
  void syncRegionMirrors(rawConfig)

  // settings 是 cordis 子注入服务：用 root ctx.inject(['settings']) 拿（同官方插件写法），
  // 不用 ctx.settings 直接属性，避免服务未挂载时拿到 undefined。
  // 设置页（能力页）改的是扁平镜像字段，而面板/网页版写的是 regions.<slot>.*。
  // 设置页改 config 走 volatile 的 resolveConfig，不会重新 apply，所以在这里用
  // internal/config 钩子捕获「扁平字段被改」这件事，异步把新值写进 regions。
  ctx.on('internal/config', (fiber, next) => {
    const raw = next()
    if (fiber !== ctx.fiber) return raw
    if (raw !== null && typeof raw === 'object') {
      // 不能 await（waterfall 是同步的），fire-and-forget 即可。
      void syncRegionMirrorsFromHook(raw)
    }
    return raw
  }, { prepend: true })

  ctx.inject(['settings'], (sctx) => {
    settingsRef = sctx.settings ?? null
    // 这里不做首次同步：注入回调可能早于 provider entry 激活，那时 describe()
    // 还看不到它（会刷 "No configurable plugin entry"）。用户第一次改开关时
    // 由 loader/volatile-update 触发，那时 provider 一定已经 active。
  })
  ctx.inject(['dshGo'], (ctx) => {
    dshGoRef = ctx.dshGo
    ctx.dshGo.on('login', (scope, event) => startLogin(isZh(event)))
    // 启动时对齐一次账号 id：重新登录后 vault 里的 id 会变，而 provider 配置里
    // 还记着旧 id，于是 provider 找不到凭据、回退去找桌面版 auth 文件，报
    // "no signed-in WorkBuddy account found"。这里按 vault 的真实账号纠正配置。
    void syncAccountIds()


    ctx.dshGo.strip('wb-state', (scope, emit, caps) => {
      stripGen += 1
      stripEmit = typeof emit === 'function' ? emit : null
      stripLocale = String(caps?.locale ?? 'zh')
      stripFails = 0
      void pushStrip()
      void autoCheckin()
      restartStripTimer()
      const autoTimer = setInterval(() => void autoCheckin(), 30 * 60_000)
      return () => {
        if (stripTimer !== null) clearInterval(stripTimer)
        stripTimer = null
        clearInterval(autoTimer)
        stripEmit = null
        stripGen += 1   // 让在途的 pushStrip 结果作废
      }
    })

    mainPanel(ctx)
  })
}