// 手机端的 WorkBuddy 入口：dsh-connect-workbuddy 的设置卡片是 web 组件，Flutter 界面里
// 看不到；它自带的 /v1 网关又只绑在插件进程内的随机端口。这里把积分、签到、账号
// 搬到原生胶囊和面板里，数据来自同目录下自带的本地桥（bridge/bridge.mjs），桥用
// --preserve-symlinks 起独立进程，直连插件的 WorkBuddyCredentialStore / UpstreamClient。
import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const name = 'local-workbuddy'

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
      await runOnce(process.execPath, [farmPath], { cwd: join(pkgDir, 'bridge') })
    }
    const token = await ensureToken()
    try {
      const child = spawn(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', bridgePath], {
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

// ── 本地状态 ──────────────────────────────────────────────────────────────

let region = 'cn'
const SEL_FILE = () => join(homedir(), '.workbuddy-bridge-account.json')
function loadAccount() {
  try { return JSON.parse(readFileSync(SEL_FILE(), 'utf8')).account ?? '' } catch { return '' }
}
let accountId = loadAccount()
const ADD_ACCOUNT = '__add__'
let logoutArmed = ''
function saveAccount(id) {
  try { writeFileSync(SEL_FILE(), JSON.stringify({ account: id }), 'utf8') } catch {}
}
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
const WB_SETTINGS_NS = 'dsh-connect-workbuddy'   // provider 的 entry id（settingsNamespaceOf 用它）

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
      return { refresh: 'wb-main', toast: clip(zh ? `今天已经签过了，连续 ${Number(before.streakDays ?? 0)} 天` : 'Already checked in today', 40) }
    }
    const answer = await api(`/api/checkin?region=${region}${accountQuery()}`, { method: 'POST', body: '{}' })
    const credit = Number(answer?.claim?.credit ?? 0)
    await pushStrip()
    return { refresh: 'wb-main', toast: clip(zh ? `签到成功，+${fmt(credit)} 积分` : `Checked in +${fmt(credit)}`, 40) }
  } catch (error) {
    if (error?.code === 'not_logged_in') return { toast: clip(zh ? '还没登录 WorkBuddy' : 'Not signed in', 40) }
    return { toast: clip(zh ? `签到失败：${error?.code ?? '网络'}` : 'Check-in failed', 40) }
  }
}

// 自动签到开关：写在 DSH_HOME，默认开启（保持现在的行为）。
const AUTO_FILE = () => join(homedir(), '.workbuddy-auto-checkin.json')
async function autoEnabled() {
  try {
    const doc = JSON.parse(await readFile(AUTO_FILE(), 'utf8'))
    return doc.enabled !== false
  } catch {
    return true
  }
}
async function setAutoEnabled(on) {
  try {
    await writeFile(AUTO_FILE(), JSON.stringify({ enabled: on }, null, 2), 'utf8')
  } catch {}
}

// 自动签到：引擎在线时每 30 分钟检查一次，遍历本区域所有账号逐个签到（全账号）。
// 去重 key = 日期 + 账号，互不影响；服务端也按天去重，重载后重复检查不会重复领取。
const autoCheckinDays = new Set()
async function autoCheckin() {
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
    api('/api/usage'),
  ])
  void cr
  const usage = u.status === 'fulfilled' ? u.value : null
  const credits = c.status === 'fulfilled' ? c.value : null
  const checkin = k.status === 'fulfilled' ? k.value : null
  const accounts = a.status === 'fulfilled' && Array.isArray(a.value?.accounts) ? a.value.accounts : []
  const sel = acct === '' ? accounts.find((x) => x.selected === true) ?? accounts[0] : accounts.find((x) => String(x.id) === acct)
  const packages = Array.isArray(credits?.packages) ? credits.packages : []
  const total = Number(credits?.total ?? 0)
  return {
    totalText: credits === null ? '—' : fmt(total),
    totalTone: credits === null ? 'warn' : total <= 0 ? 'bad' : 'good',
    totalCaption: credits === null ? (zh ? '还没读到' : 'not read') : zh ? `共 ${packages.length} 个积分包` : `${packages.length} packages`,
    regionText: region === 'cn' ? (zh ? '国内版' : 'CN') : (zh ? '国际版' : 'Global'),
    accountText: sel === undefined ? '—' : clip(String(sel.accountName || sel.id || '—'), 18),
    checkinText: checkin === null ? '—' : checkin.todayCheckedIn === true ? (zh ? '已签' : 'done') : (zh ? '未签' : 'pending'),
    streakText: checkin === null ? '—' : `${Number(checkin.streakDays ?? 0)} 天`,
    todayCreditText: checkin === null ? '—' : fmt(Number(checkin.todayCredit ?? 0)),
    expiringText: credits === null ? '—' : `${fmt(Number(credits.expiringSoon ?? 0))} · ${dayText(credits.nearestExpiryMs)}`,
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
    usageVals: (() => { const h = usage?.hours ?? {}; return Object.keys(h).sort((x, y) => Number(x) - Number(y)).map((k) => Number(h[k]?.totalTokens ?? 0)) })(),
    usageRequests: Number(usage?.requests ?? 0),
    usageTokens: Number(usage?.totalTokens ?? 0),
    hasUsage: usage !== null && Object.keys(usage?.hours ?? {}).length > 0,
    note: zh ? `数据来自本机 WorkBuddy 登录态 · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} 更新` : 'Updated',
    noteTone: credits === null ? 'warn' : 'info',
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
          { type: 'metric', label: zh ? '剩余积分' : 'Credits left', value: { $: 'data.totalText' }, tone: { $: 'data.totalTone' }, caption: { $: 'data.totalCaption' } },
          { type: 'keyValue', items: [
            [zh ? '区域' : 'Region', { $: 'data.regionText' }],
            [zh ? '账号' : 'Account', { $: 'data.accountText' }],
            [zh ? '今日签到' : 'Checked in', { $: 'data.checkinText' }],
            [zh ? '连续天数' : 'Streak', { $: 'data.streakText' }],
            [zh ? '今日获得' : 'Earned today', { $: 'data.todayCreditText' }],
            [zh ? '即将过期' : 'Expiring', { $: 'data.expiringText' }],
          ] },
          { type: 'keyValue', items: [
            [zh ? '今日请求' : 'Requests today', { $: 'data.usageRequests' }],
            [zh ? '今日 tokens' : 'Tokens today', { $: 'data.usageTokens' }],
          ] },
          { type: 'chart', kind: 'bar', categories: { $: 'data.usageCats' }, series: [{ values: { $: 'data.usageVals' } }], unit: 'tokens', caption: zh ? '今日按小时（本机账本）' : 'today by hour (local ledger)' },
          { type: 'list', items: { $: 'data.packages' } },
          { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
          { type: 'text', text: { $: 'data.accountNote' }, tone: 'muted' },
          { type: 'list', items: { $: 'data.accountItems' } },
          { type: 'actions', items: [
            { label: zh ? '刷新' : 'Refresh', action: 'refresh', style: 'primary' },
            { label: zh ? '签到' : 'Check in', action: 'checkin' },
            { label: zh ? '加账号' : 'Add account', action: 'add' },
            { label: zh ? '退出账号' : 'Sign out', action: 'logout' },
          ] },
          { type: 'text', text: { $: 'data.autoNote' }, tone: 'muted' },
          { type: 'options', id: 'autoToggle', multi: true, options: [{ label: { $: 'data.autoLabel' }, value: 'on' }], selected: { $: 'data.autoSelected' } },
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
          if (!stopped) emit({ ...patch, autoNote: zh ? '自动签到：引擎在线时每天检查一次，勾选后会自动领取当日积分。' : 'Auto check-in daily while the engine runs.', autoLabel: zh ? '开启自动签到' : 'Enable auto check-in', autoSelected: (await autoEnabled()) ? ['on'] : [] })
        } catch {}
      }
      void tick()
      const timer = setInterval(() => void tick(), 3000)
      return () => { stopped = true; clearInterval(timer) }
    },
    actions: {
      refresh: async (scope, event) => {
        const zh = isZh(event)
        await pushStrip()
        try { return { patch: await buildPatch(zh), toast: clip(zh ? '已刷新' : 'Refreshed', 40) } }
        catch { return { refresh: 'wb-main' } }
      },
      checkin: (scope, event) => doCheckin(isZh(event)),
      autoToggle: async (scope, event) => {
        const zh = isZh(event)
        const raw = event?.value?.value
        const on = Array.isArray(raw) ? raw.includes('on') : raw === 'on'
        await setAutoEnabled(on)
        return { refresh: 'wb-main', toast: clip(zh ? (on ? '已开启自动签到' : '已关闭自动签到') : (on ? 'Auto check-in on' : 'Auto check-in off'), 40) }
      },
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
          return { refresh: 'wb-main', toast: clip(zh ? '切换中…' : 'Switching…', 40) }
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
        accountId = ''
        saveAccount('')
        try {
          return { patch: await buildPatch(zh), toast: clip(zh ? `已切到${region === 'cn' ? '国内版' : '国际版'}` : `Switched to ${region}`, 40) }
        } catch { return { refresh: 'wb-main' } }
      },
    },
  })
}

// ── 入口 ──────────────────────────────────────────────────────────────────

export function apply(ctx) {
  // settings 是 cordis 子注入服务：用 root ctx.inject(['settings']) 拿（同官方插件写法），
  // 不用 ctx.settings 直接属性，避免服务未挂载时拿到 undefined。
  ctx.inject(['settings'], (sctx) => { settingsRef = sctx.settings ?? null })
  ctx.inject(['dshGo'], (ctx) => {
    dshGoRef = ctx.dshGo
    ctx.dshGo.on('login', (scope, event) => startLogin(isZh(event)))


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