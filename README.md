# local-workbuddy

dsh-go 手机原生界面里的 WorkBuddy 入口：输入框上方一条积分胶囊、一个签到胶囊，
加上「积分」和「模型」两个原生面板。数据全部来自本机已登录的 WorkBuddy 账号。

## 为什么要有它

`dsh-connect-workbuddy` 本体是给 Harness 网页版用的：设置卡片是 web 组件，Flutter
界面里看不到；它自带的 `/v1` 网关只绑在插件进程内的随机端口，外部拿不到。
所以这里做了两件事：

1. `bridge/` 里放了一个本地桥，直连插件导出的 `WorkBuddyCredentialStore` /
   `WorkBuddyUpstreamClient`（复用登录态与自动续期，不碰任何账号状态）。
2. `lib/index.js` 把桥的数据画成原生胶囊和面板；首次用到时自动起桥。

结构照抄 `local-codearts` 那套：`package.json` 的 `dshGo.contributes` 声明界面，
`lib/index.js` 在 `ctx.inject(['dshGo'], …)` 里写处理逻辑。

## 界面

| 位置 | 内容 |
| --- | --- |
| 输入框上方胶囊 | `WB 登录`（检查登录态，没登录就复制网页版地址） |
| 输入框上方胶囊 | `WB 签到`（一键领今日积分，会真写账号） |
| 输入框上方状态条 | `WB 余 N 积分`，5 分钟刷新一次 |
| 面板「WorkBuddy 积分」 | 剩余积分、区域、账号、今日签到、连续天数、积分包列表、刷新 / 签到 / 切区 |
| 面板「WorkBuddy 模型」 | 当前区可用模型，点一行复制模型 id |
| 加号面板 `WB 模型` | 直接打开模型面板 |

面板出现在对话详情页「插件」页签和「全部功能」。

## 依赖

- 本机装 `dsh-connect-workbuddy`（web profile），且至少登录过一个区。
- 桥的 `node_modules` 是符号链接农场：`bridge/tools/farm.mjs` 会把 `/opt/dsh/node_modules`
  和各 profile 的 `node_modules` 链过来。首次用桥时插件会自动跑一次，也可以手动：

```sh
cd ~/.dsh/dsh-go/plugins/local-workbuddy/bridge
node tools/farm.mjs
node --preserve-symlinks --preserve-symlinks-main bridge.mjs
```

## 登录

插件不发起登录，只读登录态：

- 国内版 `/root/.dsh/.workbuddy-auth.cn.json`
- 国际版 `/root/.dsh/.workbuddy-auth.global.json`

登录入口：手机浏览器打开 `http://127.0.0.1:3080` → 设置 → WorkBuddy → 扫码。
点「WB 登录」胶囊会把地址复制到剪贴板。

## 对外还能单独用

`bridge/bridge.mjs` 本身就是个 OpenAI 兼容服务（`/v1/models`、`/v1/chat/completions`，
外加 `/api/accounts`、`/api/credits`、`/api/checkin`），任何软件都能把 base_url 指过来：

```bash
node bridge.mjs      # 127.0.0.1:8791，Bearer 在 ~/.workbuddy-bridge-token
```

## 卸载

```sh
dsh plugin --profile web remove local-workbuddy
```
再删本目录。
