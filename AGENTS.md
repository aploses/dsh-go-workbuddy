# dsh-go-workbuddy 项目记忆（改原生面板开关前必读）

本文件是给后续在本目录工作的人/agent 的持久化实现约束。每次改 `lib/index.js` 的开关、面板 action、排序前先读它。

## 1. 配置唯一真相

- 唯一真相：`regions.<slot>.*`（`cn` / `global`）。禁止新增扁平镜像字段，禁止双向同步。
- 写入路径只有一条：`enqueueWrite(() => writeRegionPath(path, value, slot))`。
  - `enqueueWrite` 串行执行，避免连续 `settings.mutate` 撞 revision。
  - `mutateProvider` 捕获 `SETTINGS_CONFLICT` 后重新 `describe()` 并重试 3 次。
- 读取路径：`readRegionCfgFor(slot)` / `readRegionCfg()`，拿到的可能是**滞后快照**。

## 2. dsh-go 原生面板 action 的硬约束

App 规定一次面板 action 必须 **3 秒内返回**，否则提示「没有响应」，即便配置已经写进去。

因此：

- action 内**禁止** `await writeRegionPath()` / `await mutateProvider()` / `await buildPatch()` / `await pushStrip()`。
- 写配置、刷新状态条、刷新主面板一律 `void ...` 放后台；成功/失败通过下轮询体现。
- action 内必须等桥请求时，调用 `api(path, { timeoutMs })`，超时 1200–1500ms；累计不超过 3 秒。
- 返回 `patch` 本地重算结果，**不要** `return { refresh: true }` 去等 `describe()` 旧快照。

## 3. 自动任务开关（`wb-accounts`）

- 按区域缓存乐观值：`uiPoolBySlot`（`Map<slot, pool>`）。
- `toggle-auto` 每次基于 `uiPoolBySlot.get(slot) ?? readRegionCfg()?.pool` 增量改一个字段，再 `uiPoolBySlot.set(slot, pool)`；只把该次 `op` 交给 `enqueueWrite`。
- 写入失败：`uiPoolBySlot.clear()`，刷新 `wb-accounts`。
- 切区：清空乐观缓存，让新区域按真实配置重绘。
- 账号池首次开启且成员为空时，用本区现有账号补齐 `memberAccountIds`；登录/退出后异步 `syncAccountIds()` 清理失效成员。

## 4. 模型面板开关（`wb-models`）——连续点击互相覆盖的根因与正确实现

### 曾经踩过的坑（2.1.3 修复）

把 `toggle-model` 改成后台写后，如果在 `enqueueWrite(() => ...)` 里按 `readRegionCfg()` 的旧快照计算新数组：

1. 点「快速」关闭 → 后台从旧快照算出 `[deepseek, glm, kimi]` 排队写；
2. 紧接着点「GLM」关闭 → 后台又从**同一个旧快照**算出 `[fast, deepseek, kimi]`；
3. 后一个写入覆盖前一个，「快速」弹回启用。表现就是「切换一个，另一个跟着动」。

### 正确实现

- 按区域缓存模型面板乐观状态：`uiModelBySlot`（`Map<slot, { enabledModelIds, imageModelIds, defaultThinkingEfforts }>`）。
- `modelUiOf(slot, cfg)` 取当前乐观态（首次从 `cfg` 初始化）；`setModelUi(slot, patch)` 合并并写回缓存。
- `toggle-model` / `toggle-vision` / `cycle-effort` **全部**基于 `modelUiOf(slot, cfg)` 读、`setModelUi(slot, ...)` 写；后台 `writeRegionPath` 直接写这个已算好的数组，绝不再读 `readRegionCfg()` 重算。
- `enabledModelIds` 为空数组 = 全部启用。第一次关闭某个模型时，用 `localModelList(slot)` 展开为全集再删除；本地目录为空时才用 1.2s 短超时请求 `/v1/models` 兜底，结果复用给列表重算。
- `buildModelPayload(list, { ...cfg, ...ui }, zh)` 本地重算 `modelRows / visionRows / effortRows` 并直接返回 `patch`，不读旧快照。
- 面板 `data()` 在 `pendingWriteDepth > 0` 时直接 `return`，不用滞后 `describe()` 覆盖乐观 UI。
- 写入失败：`uiPoolBySlot.clear()` + `uiModelBySlot.clear()`，刷新 `wb-accounts` 与 `wb-models` 回退真实值。
- 切区：`uiModelBySlot.clear()`，不把旧区域乐观状态带到新区域。

### 回归测试

改完 `lib/index.js` 后跑：

```sh
cd /root/DeepSeek\ work/publish/dsh-go-workbuddy
node tools/test-toggle-race.mjs
```

断言连续关闭两行后，第一行保持「已关闭」，最终配置不含这两个 id。

## 5. 模型排序与上游新增模型

- 统一排序函数：`sortModelsForPicker(models)`，定义在 `lib/host-heartbeat-2vQU-XFF.js`，由 `lib/core.js` 导出；`lib/core.js`（`catalog.set` 与 `displayModels`）、`bridge/bridge.mjs`（`/v1/models`）、`lib/index.js`（`localModelList`）共用。
- 规则：`MODEL_VENDOR_ORDER = ["workbuddy","tencent","deepseek","zhipu","moonshot","minimax","alibaba","stepfun","xiaomi","other"]`。按 `id + name` 关键字自动分组；组内按 `creditMultiplier` 升序，缺倍率排组尾，同倍率保持上游相对顺序（稳定排序）。
- 上游新增模型：不筛选、不丢弃，只要目录刷新拿到就会显示。
  - 名称含已覆盖品牌关键字（如 `deepseek-v5`、`glm-6`、`minimax-m5`、`hy5`、`kimi…`）会自动进入对应组并按倍率排好。
  - 全新厂商或当前未单独列出的系列（例如 `gpt-*`）落入 `other`，排在所有已列品牌之后，组内仍按倍率升序。想让新厂商单独成组，只需在 `modelVendorOf` 加一条正则和 `MODEL_VENDOR_ORDER` 加一个名字。

## 6. 其它容易忘的点

- `deepseek-v4.1-flash` 等模型名显示规范化：`String(model.name).replace(/^DeepSeek-/, 'DeepSeek ')`（3 处投影）。
- 旧 vault 无 `owner` 记录默认按 `plugin` 解析，保证旧扫码号仍可续期；刷新前重读 vault，若同号已被别的进程刷新且未过期则直接用。
- 本地自定义补丁（国际版签到动态判断、用量账本、池轮换落盘、排序、乐观开关）在每次同步上游 `dsh-connect-workbuddy` 后都要重新打上。
