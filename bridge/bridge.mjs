#!/usr/bin/env node
// WorkBuddy 本地桥：把上游（已并入 lib/core.js）的登录态 + 上游客户端包成
// 一个 OpenAI 兼容的 HTTP 服务，任何软件都能直接调用 WorkBuddy 的模型与积分。
//
// 用法：
//   node tools/farm.mjs          # 一次性：建依赖链接
//   node bridge.mjs              # 启动，默认 127.0.0.1:8791
//
// 接口：
//   GET  /health
//   GET  /api/accounts?region=cn|global
//   GET  /api/credits?region=cn&account=ID
//   GET  /api/checkin?region=cn      POST /api/checkin?region=cn
//   GET  /v1/models?region=cn
//   POST /v1/chat/completions        （OpenAI 兼容，支持 stream:true）
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import * as oauth from './oauth.mjs'

const here = dirname(fileURLToPath(import.meta.url))

let wb
try {
  // 上游整份代码已并入本包的 lib/core.js（没有第二个包）。
  wb = await import('../lib/core.js')
} catch (error) {
  console.error('[bridge] 载入 lib/core.js 失败：', error.message)
  console.error('[bridge] 先跑 `node bridge/tools/farm.mjs`，或设置 DSH_HOST_NODE_MODULES 指向宿主 node_modules。')
  process.exit(1)
}

const {
  WorkBuddyCredentialStore,
  WorkBuddyUpstreamClient,
  workbuddyOwnAuthPath,
  WORKBUDDY_CONNECT_VERSION,
  workbuddyAccountId,
  sortModelsForPicker,
} = wb

const PORT = Number(process.env.WB_BRIDGE_PORT || 8792)
const HOST = process.env.WB_BRIDGE_HOST || '127.0.0.1'
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')

// 插件原生面板切号时写入的选中账号文件；任何走本桥的 agent 都要跟它一致。
function selectedAccountOf(region) {
  const file = join(homedir(), `.workbuddy-bridge-account.${region === 'global' ? 'global' : 'cn'}.json`)
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')).account
    if (typeof v === 'string' && v !== '') return v
  } catch {}
  return ''
}

// 账号池开启时 provider 会把当前轮换到的号写在这里；桥优先跟随它。
function poolSelectedAccountOf(region) {
  const file = join(DSH_HOME, `.workbuddy-pool-selected.${region === 'global' ? 'global' : 'cn'}.json`)
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')).account
    if (typeof v === 'string' && v !== '') return v
  } catch {}
  return ''
}

function saveAccountSelection(region, id) {
  const file = join(homedir(), `.workbuddy-bridge-account.${region === 'global' ? 'global' : 'cn'}.json`)
  try { writeFileSync(file, JSON.stringify({ account: id }), 'utf8') } catch {}
}

// ——— 桥自己的 Bearer ——
function loadToken() {
  const file = join(homedir(), '.workbuddy-bridge-token')
  // 兼容历史上手动重启命令使用的 $DSH_HOME/.workbuddy-bridge-token：
  // 两份文件必须一致，否则插件读一份、桥读另一份，所有请求都会 401，
  // 界面上会被误判为「登录已失效」。
  const dshFile = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.workbuddy-bridge-token')
  const envToken = typeof process.env.WB_BRIDGE_TOKEN === 'string' ? process.env.WB_BRIDGE_TOKEN.trim() : ''
  const fromFile = (path) => {
    try {
      const text = readFileSync(path, 'utf8').trim()
      return text === '' ? '' : text
    } catch { return '' }
  }
  let token = envToken || fromFile(file) || fromFile(dshFile)
  if (token === '') {
    token = 'wb-' + randomBytes(24).toString('hex')
  }
  for (const path of [file, dshFile]) {
    try {
      if (fromFile(path) !== token) writeFileSync(path, token + '\n', { mode: 0o600 })
    } catch {}
  }
  return token
}
const TOKEN = loadToken()


const client = new WorkBuddyUpstreamClient()
const creditCache = new Map()
const checkinCache = new Map()

// ——— 本机用量账本（与 provider 的 .workbuddy-usage.json 同格式）———
// 上游按每次请求返回 usage.credit；这里把经本桥发出的请求也累计到同一本账，
// 字段（credit / turns / hours / accounts）与 provider 完全一致，避免 agent 请求
// 在面板上显示成 0 或记到 unknown。
const USAGE_FILE = join(DSH_HOME, '.workbuddy-usage.json')
const USAGE_RETENTION_DAYS = 30
function localDay(at = Date.now()) {
  const d = new Date(at), p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
function localHour(at = Date.now()) { return String(new Date(at).getHours()).padStart(2, '0') }
function addTurn(into, credit, hour) {
  into.credit = Number(into.credit || 0) + credit
  into.turns = Number(into.turns || 0) + 1
  into.hours ||= {}
  const cell = into.hours[hour] ||= { credit: 0, turns: 0 }
  cell.credit = Number(cell.credit || 0) + credit
  cell.turns = Number(cell.turns || 0) + 1
}
function readUsageBook() {
  try { const d = JSON.parse(readFileSync(USAGE_FILE, 'utf8')); return d && typeof d === 'object' && d.days ? d : { version: 1, days: {} } }
  catch { return { version: 1, days: {} } }
}
let usageWriteQueue = Promise.resolve()
function recordUsage(raw, account, model) {
  if (!raw) return
  const credit = typeof raw.credit === 'number' && Number.isFinite(raw.credit) ? raw.credit : 0
  const acct = account || 'unknown'
  usageWriteQueue = usageWriteQueue.then(() => {
    try {
      const book = readUsageBook()
      const day = localDay(), hour = localHour()
      const d = book.days[day] || (book.days[day] = { credit: 0, turns: 0, hours: {}, accounts: {} })
      d.accounts ||= {}
      addTurn(d, credit, hour)
      addTurn(d.accounts[acct] ||= { credit: 0, turns: 0, hours: {} }, credit, hour)
      // 只留最近 N 天
      const keys = Object.keys(book.days).sort()
      while (keys.length > USAGE_RETENTION_DAYS) delete book.days[keys.shift()]
      writeFileSync(USAGE_FILE, JSON.stringify(book), 'utf8')
    } catch {}
  })
}

// 一个区一个 store；refresh 直接借上游客户端的刷新接口
const stores = new Map()
function storeOf(region) {
  if (region !== 'cn' && region !== 'global') throw new Error(`unknown region: ${region}`)
  let s = stores.get(region)
  if (s === undefined) {
    s = new WorkBuddyCredentialStore({
      region,
      refresh: (credential) => client.refreshToken(credential),
    })
    stores.set(region, s)
  }
  return s
}

// 每次解析前同步插件写入的选中账号：面板切号后，所有 agent 的下一条请求立刻跟着切。
// 选中的号不在本区 vault 里时交由 store 回退到默认账号（最新登录），不让请求挂死。
function syncSelection(region) {
  const store = storeOf(region)
  const selected = poolSelectedAccountOf(region) || selectedAccountOf(region)
  const want = selected === '' ? undefined : selected
  if (store.selectedAccountId() !== want) store.selectAccount(selected)
  return store
}

async function credentialOf(region, accountId) {
  const store = syncSelection(region)
  if (accountId) {
    const c = await store.credentialFor(accountId)
    if (c === undefined) throw Object.assign(new Error('account not found'), { status: 404 })
    return c
  }
  return await store.resolve()
}

async function accountsOf(region) {
  const store = syncSelection(region)
  const selected = store.selectedAccountId()
  const accounts = await store.accounts()
  let defaultId = ''
  if (selected === undefined || !accounts.some((a) => String(a?.id ?? '') === selected)) {
    try { defaultId = workbuddyAccountId(await store.resolve()) } catch {}
  }
  const effective = selected !== undefined && accounts.some((a) => String(a?.id ?? '') === selected) ? selected : defaultId
  return accounts.map((a) => ({ ...a, selected: String(a?.id ?? '') === effective }))
}

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
  res.end(text)
}

function fail(res, status, code, message) {
  send(res, status, { error: { code, message, type: 'workbuddy_bridge' } })
}

function authorized(req) {
  const raw = req.headers.authorization || ''
  return raw.startsWith('Bearer ') && raw.slice(7).trim() === TOKEN
}

// 区的三种指定方式：?region= / X-WB-Region 头 / 模型名前缀 global:xxx
function regionOf(req, url, modelId) {
  const direct = url.searchParams.get('region') || req.headers['x-wb-region']
  if (direct === 'cn' || direct === 'global') return direct
  if (typeof modelId === 'string' && modelId.startsWith('global:')) return 'global'
  return 'cn'
}

function modelIdOf(modelId) {
  if (typeof modelId === 'string' && modelId.includes(':')) return modelId.slice(modelId.indexOf(':') + 1)
  return modelId
}

async function readBody(req, limit = 8 << 20) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)
  const path = url.pathname
  try {
    if (path === '/health') {
      if (!authorized(req)) return fail(res, 401, 'unauthorized', 'Bearer token required')
      const out = { ok: true, plugin: WORKBUDDY_CONNECT_VERSION, features: ['accounts', 'credits', 'checkin', 'models', 'chat', 'login'], regions: {} }
      for (const region of ['cn', 'global']) {
        try {
          const accounts = await accountsOf(region)
          out.regions[region] = { accounts: accounts.length, authPath: workbuddyOwnAuthPath(region) }
        } catch (error) {
          out.regions[region] = { error: String(error && error.message) }
        }
      }
      return send(res, 200, out)
    }

    if (!authorized(req)) return fail(res, 401, 'unauthorized', 'Bearer token required')

    if (path === '/api/login/start' && (req.method === 'POST' || req.method === 'GET')) {
      const region = regionOf(req, url)
      const answer = await oauth.start(region)
      return send(res, 200, { region, ...answer })
    }

    if (path === '/api/login/poll' && req.method === 'POST') {
      const region = regionOf(req, url)
      const raw = await readBody(req)
      const payload = JSON.parse(raw || '{}')
      if (typeof payload.loginId !== 'string' || payload.loginId === '') return fail(res, 400, 'bad_login_id', 'loginId required')
      const answer = await oauth.poll(region, payload.loginId, storeOf(region))
      return send(res, 200, { region, ...answer })
    }

    if (path === '/api/account/remove' && req.method === 'POST') {
      const region = regionOf(req, url)
      const target = url.searchParams.get('account')
      if (target === null || target === '') return fail(res, 400, 'bad_account', 'account required')
      await storeOf(region).removeAccount(target)
      creditCache.clear()
      checkinCache.clear()
      return send(res, 200, { ok: true, account: target })
    }

    // 也允许 agent 直接切号（写同一份选中文件，原生面板同步看到）。
    if (path === '/api/account/select' && req.method === 'POST') {
      const region = regionOf(req, url)
      const payload = JSON.parse((await readBody(req)) || '{}')
      const id = String(payload.account ?? url.searchParams.get('account') ?? '')
      const accounts = await storeOf(region).accounts()
      if (id !== '' && !accounts.some((a) => String(a?.id ?? '') === id)) {
        return fail(res, 404, 'account_not_found', 'account is not in this region')
      }
      saveAccountSelection(region, id)
      syncSelection(region)
      creditCache.clear()
      checkinCache.clear()
      return send(res, 200, { ok: true, region, account: id })
    }

    if (path === '/api/cache/clear') {
      creditCache.clear()
      checkinCache.clear()
      return send(res, 200, { ok: true })
    }

    if (path === '/api/usage') {
      const book = readUsageBook()
      const day = localDay()
      const d = book.days[day] || {}
      // provider 与 bridge 共用这一本账（credit/turns/hours/accounts 同格式）。
      // account 参数存在时只返回该账号的数，否则返回该区域当天合计。
      // 指定了账号但这个号当天没有记录时，必须返回空，不能回落到当天合计：
      // 否则切到没数据的号会显示另一个号的轮次/积分，看起来像两个号数据重叠。
      //
      // 账本不记 region，但同一天里国内版和国际版的账号互不相交，
      // 所以「不指定账号」时按本区域现有的账号 id 求和，避免两区数据混在一起。
      const wantAcct = url.searchParams.get('account') || ''
      // 本区域现有的账号 id：既用于「不指定账号」时求和，也用于校验指定的账号确实在本区，
      // 避免带着另一区的账号 id 查过来时把那一区的数据显示在本区面板上。
      let regionIds
      try {
        const list = await accountsOf(regionOf(req, url))
        regionIds = Array.isArray(list) ? list.map((a) => String(a?.id ?? '')).filter((x) => x !== '') : undefined
      } catch {}
      let row
      if (wantAcct !== '') {
        // regionIds 为 undefined 表示取不到区域账号列表（桥异常），此时不多加限制；
        // 拿到了就以它为唯一依据——该区没有这个号就返回空。
        const inRegion = regionIds === undefined ? true : regionIds.includes(wantAcct)
        row = inRegion
          ? (d.accounts && typeof d.accounts === 'object' && d.accounts[wantAcct]) || {}
          : {}
      } else {
        const byAcct = d.accounts && typeof d.accounts === 'object' ? d.accounts : {}
        // 拿不到区域账号列表（未登录/桥异常）时退回顶层合计，保持旧行为
        const ids = regionIds
        if (ids === undefined || ids.length === 0) {
          row = d
        } else {
          row = { credit: 0, turns: 0, hours: {} }
          for (const id of ids) {
            const one = byAcct[id]
            if (!one || typeof one !== 'object') continue
            row.credit += Number(one.credit ?? 0)
            row.turns += Number(one.turns ?? 0)
            for (const [h, v] of Object.entries(one.hours ?? {})) {
              const cell = (row.hours[h] ??= { credit: 0, turns: 0 })
              cell.requests += Number(v?.requests ?? 0)
              cell.totalTokens += Number(v?.totalTokens ?? 0)
              cell.credit += Number(v?.credit ?? 0)
              cell.turns += Number(v?.turns ?? 0)
            }
          }
        }
      }
      const hours = row.hours || {}
      return send(res, 200, {
        account: wantAcct || null,
        accounts: d.accounts && typeof d.accounts === 'object' ? Object.keys(d.accounts) : [],
        credit: Number(row.credit || 0),
        turns: Number(row.turns || 0),
        requests: Number(row.requests || 0),
        totalTokens: Number(row.totalTokens || 0),
        hours,
      })
    }

    if (path === '/api/accounts') {
      const accounts = await accountsOf(regionOf(req, url))
      return send(res, 200, { accounts })
    }

    if (path === '/api/credits') {
      const region = regionOf(req, url)
      const acct = url.searchParams.get('account')
      const key = `${region}:${acct ?? ''}`
      const nowT = Date.now()
      const hit = creditCache.get(key)
      const force = url.searchParams.get('force') === '1'
      if (hit !== undefined && !force && nowT - hit.at < 300_000) {
        return send(res, 200, hit.value)
      }
      const credential = await credentialOf(region, acct)
      const credits = await client.fetchCredits(credential)
      creditCache.set(key, { at: nowT, value: credits })
      return send(res, 200, credits)
    }

    // 批量取本区域每个账号的积分：面板用它给账号列表显示「剩多少 / 哪天到期」，
    // 并在账号池启用时算池内合计。走 creditCache（不带 force）复用 5 分钟缓存，
    // 避免面板慢周期刷新时把上游打爆。
    if (path === '/api/pool-credits') {
      const region = regionOf(req, url)
      const ids = String(url.searchParams.get('accounts') ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x !== '')
      const force = url.searchParams.get('force') === '1'
      const nowT = Date.now()
      let names = new Map()
      try {
        const accounts = await accountsOf(region)
        names = new Map(accounts.map((a) => [a.id, a.accountName || a.id]))
      } catch {}
      const rows = await Promise.all(
        ids.map(async (id) => {
          const key = `${region}:${id}`
          const hit = creditCache.get(key)
          if (hit !== undefined && !force && nowT - hit.at < 300_000) {
            return { id, accountName: names.get(id) ?? id, credits: hit.value }
          }
          try {
            const credential = await credentialOf(region, id)
            const credits = await client.fetchCredits(credential)
            creditCache.set(key, { at: nowT, value: credits })
            return { id, accountName: names.get(id) ?? id, credits }
          } catch (error) {
            return {
              id,
              accountName: names.get(id) ?? id,
              error: String((error && error.message) || 'read failed'),
            }
          }
        }),
      )
      return send(res, 200, {
        region,
        accounts: rows.map((row) => ({
          id: row.id,
          accountName: row.accountName,
          ...(row.credits === undefined
            ? {}
            : {
                credits: Number(row.credits.total ?? 0),
                expiringSoon: Number(row.credits.expiringSoon ?? 0),
                nearestExpiryMs: row.credits.nearestExpiryMs,
              }),
          ...(row.error === undefined ? {} : { error: row.error }),
        })),
      })
    }

    if (path === '/api/checkin') {
      const region = regionOf(req, url)
      const acct = url.searchParams.get('account')
      const key = `${region}:${acct ?? ''}`
      const credential = await credentialOf(region, acct)
      if (req.method === 'POST') {
        const claim = await client.claimDailyCheckin(credential)
        checkinCache.delete(key)
        creditCache.delete(key)
        return send(res, 200, { claim })
      }
      const nowT = Date.now()
      const force = url.searchParams.get('force') === '1'
      const hit = checkinCache.get(key)
      if (hit !== undefined && !force && nowT - hit.at < 300_000) return send(res, 200, hit.value)
      const status = await client.fetchCheckinStatus(credential)
      checkinCache.set(key, { at: nowT, value: status })
      return send(res, 200, status)
    }

    if (path === '/v1/models') {
      const region = regionOf(req, url)
      const credential = await credentialOf(region, url.searchParams.get('account'))
      const read = await client.fetchModels(credential)
      const prefix = region === 'global' ? 'global:' : ''
      return send(res, 200, {
        object: 'list',
        region,
        data: sortModelsForPicker(read.models).map((m) => ({
          id: prefix + m.id,
          object: 'model',
          created: 0,
          owned_by: 'workbuddy',
          // 顶层 name 用完整名：App 的模型选择器若优先读 name，就不会只剩品牌后缀
          ...(typeof m.name === 'string' && m.name !== '' ? { name: m.name } : {}),
          raw: m,
        })),
      })
    }

    if (path === '/v1/chat/completions' && req.method === 'POST') {
      const raw = await readBody(req)
      const body = JSON.parse(raw)
      const region = regionOf(req, url, body.model)
      const credential = await credentialOf(region, url.searchParams.get('account'))
      const usedAccount = url.searchParams.get('account') || workbuddyAccountId(credential) || ''
      body.model = modelIdOf(body.model)
      // 上游只支持流式：无论客户端要 stream 与否，都按流式请求。
      const wantStream = body.stream !== false
      body.stream = true
      const result = await client.chatStream(credential, JSON.stringify(body))
      if (!result.ok) {
        return send(res, result.status || 502, {
          error: { code: result.kind, message: result.message, detail: result.detail },
        })
      }
      if (wantStream) {
        res.writeHead(200, {
          'Content-Type': result.response.headers.get('content-type') || 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        })
        // 上游回的 model 是真实 id（如 hy4-flash），和请求的别名（hy4flash）不同。
        // 有些客户端校验两者一致，这里把每个 chunk 的 model 改回请求值。
        const reader = result.response.body.getReader()
        const requestedModel = body.model
        const aid = url.searchParams.get('account') || ''
        let carry = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          let text = carry + Buffer.from(value).toString('utf8')
          const lines = text.split('\n')
          carry = lines.pop() ?? ''
          const fixed = lines.map((line) => {
            if (!line.startsWith('data:') || line.includes('[DONE]')) return line
            try {
              const j = JSON.parse(line.slice(5).trim())
              if (j.model !== undefined) j.model = requestedModel
              if (j.usage) recordUsage(j.usage, aid || usedAccount, requestedModel)
              return 'data: ' + JSON.stringify(j)
            } catch { return line }
          })
          if (fixed.length) res.write(fixed.join('\n') + '\n')
        }
        if (carry.trim()) res.write(carry + '\n')
        res.end()
        return
      }
      // 非流式：把 SSE 聚合成一条标准 OpenAI 响应
      const text = await result.response.text()
      const out = { id: 'chatcmpl-' + randomBytes(8).toString('hex'), object: 'chat.completion', created: Math.floor(Date.now()/1000), model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: undefined }
      let content = ''
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') continue
        try {
          const j = JSON.parse(data)
          const delta = j.choices?.[0]?.delta?.content
          if (typeof delta === 'string') content += delta
          if (j.usage) { out.usage = j.usage; recordUsage(j.usage, usedAccount, body.model) }
        } catch {}
      }
      out.choices[0].message.content = content
      return send(res, 200, out)
    }

    return fail(res, 404, 'not_found', `no such route: ${req.method} ${path}`)
  } catch (error) {
    const message = String((error && error.message) || error)
    if (/no signed-in WorkBuddy account/i.test(message)) {
      return fail(res, 409, 'not_logged_in', message)
    }
    if (/encrypted/i.test(message)) return fail(res, 409, 'credential_encrypted', message)
    const status = error && error.status ? error.status : 500
    return fail(res, status, 'bridge_error', message)
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[bridge] workbuddy ${WORKBUDDY_CONNECT_VERSION} 监听 http://${HOST}:${PORT}`)
  console.log(`[bridge] token: ${TOKEN}`)
})
