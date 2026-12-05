# dsh-go-workbuddy

WorkBuddy 的 dsh-go 手机原生插件：输入框上方一条积分胶囊 + 一个「WorkBuddy 积分」原生面板。
数据来自本机已登录的 WorkBuddy 账号；积分、签到、切号、用量统计都在面板里完成。

## 特点

- **自包含**：`bridge/vendor/dsh-connect-workbuddy` 自带 provider 核心，安装即带模型，
  不需要另外装 `dsh-connect-workbuddy`，也不依赖市场里的独立包。
- **面板切号真的生效**：点账号切换会写入引擎的账号钉选，下一条聊天消息就用新号，
  不只是改面板显示。
- **全账号自动签到**：引擎在线时每 30 分钟检查一次，把本机所有账号逐个签到。
- **用量统计**：面板里有「今日请求 / tokens」和按小时的 token 柱状图（本机账本）。

## 界面

| 位置 | 内容 |
| --- | --- |
| 输入框上方胶囊 | 剩余积分 / 未登录 / 桥未启动（每 5 分钟刷新） |
| 面板「WorkBuddy 积分」 | 剩余积分、区域、账号、今日签到、连续天数、今日获得、积分包列表 |
| 面板内 | 今日请求 / tokens、按小时用量柱状图 |
| 面板内 | 刷新、签到、加账号、退出账号按钮 + 自动签到开关 |
| 面板内账号列表 | 点一行切换账号（聊天账号同步切换） |

面板出现在对话详情页「插件」页签和「全部功能」。

## 安装与使用

装进 dsh-go 的 web profile 即可，无需其它前置包：

```sh
dsh plugin --profile web add <本目录>
```

首次用到时插件会自动起本地桥（`bridge/bridge.mjs`）。桥的 `node_modules` 是符号链接
农场，`bridge/tools/farm.mjs` 会把宿主和 profile 的依赖链过来，首次自动跑一次；
只有在换环境或依赖解析失败时才需要手动：

```sh
cd <本目录>/bridge
node tools/farm.mjs
```

## 登录

插件不发起登录，只读本机登录态。登录入口：手机浏览器打开 `http://127.0.0.1:3080`
→ 设置 → WorkBuddy → 扫码。面板里的「加账号」会打开登录地址。

## 独立桥

`bridge/bridge.mjs` 本身是 OpenAI 兼容服务，可被其它软件复用：

- `GET /health`、`GET /api/accounts`、`GET /api/credits`、`GET /api/checkin`
- `GET /api/usage`（本机用量账本）
- `POST /v1/chat/completions`（支持 `stream:true`）
- Bearer token 在 `~/.workbuddy-bridge-token`

## 卸载

```sh
dsh plugin --profile web remove local-workbuddy
```

再删本目录。注意本插件不注册模型 provider 本身——模型由自带的 vendor 提供，
卸载后如需模型请另行安装对应 provider。
