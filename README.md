# dsh-go-workbuddy

把 WorkBuddy / CodeBuddy 的登录态、积分、每日签到搬进 dsh-go 手机 App 的原生界面：
输入框上方一个 **WB** 胶囊、一条积分状态条，加上「WorkBuddy 积分」面板。
**自包含**：内置上游客户端核心代码和扫码登录，无需在 profile 里另装 `dsh-connect-workbuddy`。

## 界面

- 胶囊 `WB`：已登录时点开积分面板，未登录时弹浏览器扫码
- 状态条：`WB 余 N 积分`，5 分钟刷新
- 面板 `WorkBuddy 积分`：剩余积分、积分包、账号、今日签到、连续天数、国内/国际切区、手动签到、自动签到开关

签到会真实领取当日积分；配置默认开启自动签到（引擎在线时每天检查一次，可在面板底部关掉）。

## 安装

从 dsh-go 插件市场安装，或手动放进 `~/.dsh/dsh-go/plugins/` 后重启引擎。
安装后点胶囊 `WB` → 扫码登录一次即可。

## 对自己软件的接口

插件自带的桥在 `127.0.0.1:8792` 提供 OpenAI 兼容接口与账号/积分/签到接口，
Bearer token 在 `~/.workbuddy-bridge-token`。

## 依赖与署名

运行时核心代码 vendor 自 [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（MIT，Copyright © 2026 LaoDing），
许可证与第三方声明见 `bridge/vendor/dsh-connect-workbuddy/`。登录流程为本项目自实现。

MIT © YG
