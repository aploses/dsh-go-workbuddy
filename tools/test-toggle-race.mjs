#!/usr/bin/env node
// 回归测试：连续点两个模型开关，前一行不能被后一行覆盖（2.1.3 修复）。
// 运行：cd publish/dsh-go-workbuddy && node tools/test-toggle-race.mjs
import assert from 'node:assert/strict'

const idx = await import('../lib/index.js')
const panels = {}
const cfg = {
  regions: {
    cn: {
      lastCatalog: [
        { id: 'fast-model', name: '快速', creditMultiplier: 0.15 },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditMultiplier: 0 },
        { id: 'glm-5.3', name: 'GLM-5.3', creditMultiplier: 0.69 },
        { id: 'kimi-k3', name: 'Kimi-K3', creditMultiplier: 1 },
      ],
      enabledModelIds: ['fast-model', 'deepseek-v4.1-flash', 'glm-5.3', 'kimi-k3'],
      imageModelIds: [],
      defaultThinkingEfforts: {},
    },
  },
}
const settings = {
  configure() {},
  describe: () => [{ ns: 'dsh-go-workbuddy', revision: 1, value: cfg }],
  async mutate(ns, ops) {
    // 模拟 settings.mutate 实际耗时，暴露「后台按旧快照重算」的竞态。
    await new Promise((resolve) => setTimeout(resolve, 30))
    for (const op of ops) {
      if (op.op === 'set' && op.path[0] === 'regions') {
        let ref = cfg
        for (let i = 0; i < op.path.length - 1; i++) ref = ref[op.path[i]]
        ref[op.path.at(-1)] = op.value
      }
    }
  },
}
const dshGo = { on() {}, panel(id, def) { panels[id] = def }, strip() {}, emit() {}, refresh() {} }
const fake = {
  settings,
  llm: {
    registerAdapter: () => () => {},
    registerConfigurableProviders: () => () => {},
    registerModelDiscovery: () => () => {},
  },
  logger: () => ({ info() {}, warn() {}, error() {} }),
  get(name) {
    if (name === 'settings') return settings
    if (name === 'dshGo') return dshGo
  },
  inject(names, cb) {
    if (names.includes('settings')) cb(fake)
    if (names.includes('dshGo')) cb(fake)
  },
  dshGo,
  effect(fn) {
    const cleanup = fn?.()
    if (typeof cleanup === 'function') cleanup()
  },
  on() { return () => {} },
}
idx.apply(fake, {})
const actions = panels['wb-models']?.actions
assert.ok(actions, 'wb-models panel actions must register')

const t0 = Date.now()
const r1 = await actions['toggle-model']({}, { value: { model: 'fast-model', on: false } }, { locale: 'zh' })
const r2 = await actions['toggle-model']({}, { value: { model: 'glm-5.3', on: false } }, { locale: 'zh' })
assert.ok(Date.now() - t0 < 500, 'actions must return well under the 3s limit')

const rows1 = Object.fromEntries((r1.patch?.modelRows ?? []).map((x) => [x.title, x.trailing]))
const rows2 = Object.fromEntries((r2.patch?.modelRows ?? []).map((x) => [x.title, x.trailing]))
assert.equal(rows1['快速  x0.15'], '已关闭')
assert.equal(rows2['快速  x0.15'], '已关闭', 'first toggle must stay off after second click')
assert.equal(rows2['GLM-5.3  x0.69'], '已关闭')

await new Promise((resolve) => setTimeout(resolve, 250))
assert.deepEqual(
  cfg.regions.cn.enabledModelIds,
  ['deepseek-v4.1-flash', 'kimi-k3'],
  'final written config must contain neither toggled-off model',
)
console.log('toggle race regression: OK')
