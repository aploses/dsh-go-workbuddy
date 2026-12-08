# dsh-go-workbuddy

WorkBuddy（CodeBuddy 国内版 / 国际版）在 **dsh-go 手机原生界面**里的完整入口：输入框上方
一条积分胶囊、一个登录胶囊，加上「积分 / 自动任务 / 模型」三个原生面板。数据全部来自
本机已登录的 WorkBuddy 账号，模型调用也走同一份登录态。

## 它能做什么

| 位置 | 内容 |
| --- | --- |
| 输入框上方胶囊 `WB` | 检查登录态；未登录时把网页版登录地址复制到剪贴板 |
| 输入框上方状态条 | `WB 余 N 积分`，5 分钟刷新一次 |
| 面板「WorkBuddy 积分」 | 剩余积分、今日签到、连续天数、今日消耗、今日轮次、积分包列表（含到期时间）、刷新 / 签到 / 切区 / 切号 |
| 面板「自动任务」 | 每天自动签到、自动兑换成长奖励、自动点亮今日活跃；改完立即写入 provider，与网页版同一份配置 |
| 面板「模型」 | 当前区域可用模型，显示上下文长度与积分倍率；点一行启用 / 关闭；可单独控制哪些模型能看图 |
| 加号面板 | 直接打开「模型」面板 |

三个面板都出现在对话详情页「插件」页签与「全部功能」里。

## 安装

前提：本机已有可用的 DSH 宿主，并且 WorkBuddy 账号已登录过。

```sh
dsh plugin --profile web add dsh-go-workbuddy
```

一个包带齐，没有任何外部依赖需要另外装：

- 上游 WorkBuddy 服务端已并入 `lib/core.js`
- 网页版设置卡在 `lib/client.js`
- 手机原生界面在 `lib/index.js`
- 本地桥在 `bridge/`

装完重启引擎，输入框上方就会出现 `WB` 胶囊。

## 登录

插件不自己发起登录，只读宿主已有的登录态：

- 国内版 `$DSH_HOME/.workbuddy-auth.cn.json`
- 国际版 `$DSH_HOME/.workbuddy-auth.global.json`

登录入口：手机浏览器打开 `http://127.0.0.1:3080` → 设置 → 能力 → WorkBuddy → 扫码。
点一下 `WB` 胶囊会把地址复制到剪贴板。

## 宿主依赖

`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-llm-pi-ai`、`@deepseek-ai/schemastery`、
`@earendil-works/pi-ai` 这 4 个由 **DSH 宿主**提供，插件自己不打包、也不声明成依赖
（`dependencies` 为空，安装时不会从 npm 下载任何额外包）。

装好后第一次加载时，插件会在包内按**单个包**建软链，指向宿主的同名包：

- `<插件目录>/node_modules/@deepseek-ai/dsh-llm` 等
- `<插件目录>/bridge/node_modules/` 下的同批包

补过就跳过。只链具体包目录、不链整个宿主 `node_modules`，所以父目录里再跑 npm 也不会
波及宿主。

宿主位置按以下顺序自动探测，命中即用：

1. 环境变量 `DSH_HOST_NODE_MODULES`
2. 从当前进程 `argv` 里的宿主主模块路径逐层向上找
3. 用 `require.resolve('@deepseek-ai/dsh-llm')` 反查
4. `/opt/dsh/node_modules`、`/opt/dsh-go/node_modules` 兜底

所以把 DSH 装在 `/usr/lib`、`~/.npm-global`、nvm、snap 等任意位置都能正常工作。如果你的
安装位置比较特殊，探测不到时会直接报错并提示设置 `DSH_HOST_NODE_MODULES`。

升级请用 `dsh plugin --profile web add dsh-go-workbuddy`。**不要在插件目录里直接跑
`npm install`**：包内的 `node_modules` 只是指向宿主依赖的软链，虽然现在已经按单个包
建链、不会波及宿主本体，但 npm 清理时仍会把这些链接删掉，插件会暂时加载失败
（下次加载会自动重建）。

## 本地桥（也可以单独用）

`bridge/bridge.mjs` 是个独立的 OpenAI 兼容服务，默认 `127.0.0.1:8792`（`WB_BRIDGE_PORT` 可改），
Bearer token 在 `$DSH_HOME/.workbuddy-bridge-token`。插件首次用到时会自动拉起它。

路由：

| 路由 | 作用 |
| --- | --- |
| `/v1/models` | 当前区域可用模型 |
| `/v1/chat/completions` | OpenAI 兼容对话（支持流式） |
| `/api/credits` | 剩余积分、积分包 |
| `/api/checkin` | 签到 |
| `/api/accounts` | 账号列表 |
| `/api/usage` | 按天 / 小时 / 账号的用量 |
| `/api/login/start`、`/api/login/poll` | 扫码登录流程 |
| `/api/account/remove` | 移除账号 |
| `/api/cache/clear` | 清缓存 |

手动起：

```sh
cd <插件目录>/bridge && node bridge.mjs
```

## 疑难排查

**装完看不到胶囊**：先看引擎日志里有没有 `[dsh-go-workbuddy]` 开头的报错。

- `找不到 DSH 宿主的 node_modules` → 说明自动探测没命中，按提示设：
  ```sh
  export DSH_HOST_NODE_MODULES=/你的/dsh/node_modules
  ```
- `Cannot find package '@deepseek-ai/...'` → 同上，宿主链接没建起来。
- 报 `缺少 bridge/tools/farm.mjs` → 包不完整，重装一次。

**积分一直是「还没读到」**：桥没起来。检查 `127.0.0.1:8792` 是否在监听，或看
`$DSH_HOME/.workbuddy-bridge-account.json` 是否存在。

**手机「设置 → 能力」里 WorkBuddy 那一栏是只读的**：那是引擎侧配置页，能不能改由 App
环境决定（需要宿主提供 `dshGoAsyncChange` 能力），有时候会整机所有插件都显示「引擎设置是
只读的」。这不影响插件本身，改设置请用下面两种方式之一：

- 手机原生面板：签到、切号、模型开关、自动任务都能直接改
- 网页版：手机浏览器打开 `http://127.0.0.1:3080` → 设置 → 能力 → WorkBuddy

## 卸载

```sh
dsh plugin --profile web remove dsh-go-workbuddy
```

## 代码归属

本插件自己写的部分（作者 aploses，MIT）：

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `lib/index.js` | 约 960 | 手机原生界面：胶囊、三个面板、切号、自动任务 |
| `lib/host.mjs` | 约 75 | 宿主 node_modules 探测 |
| `bridge/bridge.mjs` | 约 400 | 本地桥：把 provider 的登录态包成 HTTP |
| `bridge/oauth.mjs` | 约 170 | 扫码登录流程 |
| `bridge/tools/farm.mjs` | 约 70 | 建宿主依赖链接农场 |
| `cordis.patch.yml` | 5 | entry 声明 |

随包自带的 vendor 副本（作者 dingminhua，MIT）：
`lib/core.js` 与 `lib/client.js` 来自
[dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) 5.36.1，
负责模型调用、账号登录、积分接口、签到与网页设置卡。本插件不实现这些能力，只负责在手机
界面里把它们呈现出来。上游为 MIT 许可，允许随包分发；副本人为改动只有一处：在
`core.js` 里加了按天 / 小时 / 账号记录积分消耗的 `recordUsageLedger`。

## 更新记录

见 [CHANGELOG.md](./CHANGELOG.md)。
