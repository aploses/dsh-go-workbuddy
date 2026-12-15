# 更新记录






## 1.9.9

**三个界面真正同步**（原生面板 / 网页版设置卡 / App 设置页-能力页）。

之前三处写的是同一份配置的不同字段：面板与网页版写 `regions.<slot>.*`，
设置页写扁平镜像字段（`poolAutoCheckin` 等）。两个方向互不相知，后写的覆盖先写的。

现在：
- **面板 / 网页版写 `regions.*` 时，同一次 mutate 顺带写对应扁平字段**，
  设置页立刻显示一致。
- **设置页改扁平字段时，通过 `internal/config` 钩子检测到变化，异步写回 `regions.*`**，
  面板与网页版立刻生效。
- 两个方向都只在「值确实不同」时才写，并加了并发守卫，不会互相触发死循环。

修复了 1.9.8 的一个副作用：1.9.8 改成「regions 有值就不再同步」，会让设置页里
这 8 个开关改了没反应。本版恢复双向同步。

## 1.9.8

**自动签到不再被自己关掉**（真正根因修复）。

根因：`syncRegionMirrors()` 每次插件加载时，把 Config 的扁平镜像字段
（`poolAutoCheckin` 等）写回 `regions.<slot>.*`。而这些字段在 Schema 里带
`.default(false)`，所以**永远**有值——你在面板里勾上「每天自动签到」
（写进 `regions.cn.pool.autoCheckin=true`）后，下一次加载又被扁平字段的
false 覆盖回去。表现就是签完到过一会儿自己变成未勾选。

修复：镜像同步改为**单向迁移**——只在 `regions.*` 还没有值时用扁平字段
补一次初值，之后以 `regions.*` 为唯一权威，不再反向覆盖。面板、网页版
都写 `regions.*`，两边不会再互相冲掉。

同时把 `cordis.patch.yml` 里 cn 区的 `poolAutoCheckin` 与
`regions.cn.pool.autoCheckin` 校正为 true。

## 1.9.7

适配 **dsh 0.3.0-rc.1**（App 升级后插件全部失效的问题）。

- `engines.dsh` 从 `>=0.2.1-rc.2 <0.3.0-0` 放宽为 `>=0.2.1-rc.2 <0.4.0-0`：
  旧范围明确排除 0.3.x，引擎因此把插件判为不兼容并直接跳过，表现为所有功能消失。
- 移除 client 注入的 `@deepseek-ai/dsh-client-ui-settings-plugins`：该包已随 DSH
  0.2.2-rc.3 删除（「设置 → 内置插件」分区整体移除），继续声明会导致加载告警。
- 实测 0.3.0-rc.1 下 `dsh --dump-config` exit 0、插件不再被跳过、`settings.describe/mutate`
  与 pi-ai 两个 import 均可用，原生界面三个面板与本地桥（积分/账号/模型）全部正常。

## 1.9.6

- 随包附上上游 `dsh-connect-workbuddy` 的 MIT 许可全文（`LICENSE-UPSTREAM`）与
  第三方声明（`THIRD_PARTY_NOTICES`），满足 MIT「分发时保留许可与署名」的要求。

## 1.9.5

- README 增加免责声明：非官方第三方工具、账号风险、出站请求特征（wireProfile / 扰动）说明、
  数据本地化与无担保条款。

## 1.9.4

- 修「自动任务点了没反应 / 延时很大」：原来每改一个字段就单独 `describe()` + `mutate()`，
  3–4 个字段串行写，每次都重新读 revision，既慢又容易冲突。现在一次 `mutate` 批量写完。

## 1.9.3

- 修国际版面板「区域 / 账号 / 即将过期」显示空白：`headItems` 里又套了一层
  `{ $: 'data.xxx' }`，那是视图层的绑定语法，放进 data 会被当字面对象渲染成空。
  改成直接放最终字符串。
- 主面板「退出账号」下面新增「设置」按钮，直达「设置 › 能力 › 插件 › WorkBuddy」。

## 1.9.2

- 撤销上一版的独立「设置」面板（那是加错了位置），改为把配置加进
  **设置 › 能力 › WorkBuddy** 那个页面本身——新增 8 个扁平开关：
  `regionEnabled`、`regionShowCredits`、`regionShowNewModels`、`regionCreditPosition`、
  `poolEnabled`、`poolAutoCheckin`、`poolGrowthRedeem`、`poolGrowthActivity`。
  它们在 `apply()` 里同步进 `regions.<当前区域>.*`，与网页版同一份配置。
- **修正国际版能力判断**：上游 `growthRedeem` / `growthActivity` 明确支持两个区域，
  之前误以为国际版没有；现在只有「每天自动签到」是国际版专属排除项
  （上游 checkin 对国际版返回 `active:false`）。

## 1.9.1

原生界面新增**设置**面板（主面板「设置」按钮进入），把网页版设置卡里适合在手机上改的项
搬了过来。全部写入 `regions.<当前区域>.*` 或顶层，与网页版共用同一份配置，改完立即生效：

- 区域：启用本区域、侧栏显示积分、显示新模型标记、积分显示位置
- 账号池：启用账号池、每天自动签到（仅国内版）、自动兑换成长奖励、自动点亮今日活跃
- 全局：侧栏显示 WorkBuddy 面板、出站带对话 id、路线 A、路线 B、出站身份档位

国际版和国内版各改各的（区域级项按当前区域写），全局项两区共用——与网页版行为一致。

## 1.9.0

- **国际版去掉签到**：上游 `checkin` 对国际版账号返回 `active:false`（该区没有签到活动），
  面板里「今日签到 / 连续天数 / 今日获得」三行和「签到」按钮在国际版不再显示；
  「自动任务」里的「每天自动签到」也只在国内版出现，自动签到逻辑直接跳过国际版。
- **账号 id 自动同步**：启动时把配置里的 `accounts.<区域>` 对齐到 vault 里真实存在的账号。
  重新登录后上游会给新 id，旧 id 留在配置里会让 provider 找不到凭据、回退去读桌面版
  auth 文件并报「密钥无效或已过期」——现在会自动纠正。国内版同样受益（它之前没暴露
  这个问题只是因为账号没重登过）。
- 思考深度改成写完后本地重算列表并 patch（1.8.14 已含，这里一并说明）。

## 1.8.14

- 修思考深度「点了提示变了、列表还是跟随默认」：改成写完后本地重算整段列表并 patch，
  不再依赖 `refresh` 重读（`describe()` 有快照延迟，会拿到旧值）。

## 1.8.13

原生「模型」面板新增**思考深度**调节：支持多档的模型下面会列出一行，点一下按
「跟随默认 → 低 → 中 → 高 → 超高 → 最高 → 跟随默认」循环（只在该模型实际支持的档位间切）。
写入 `regions.<区域>.defaultThinkingEfforts[模型id]`，与网页设置卡共用同一份配置，
下一条聊天请求即生效。只有一个档位的模型（比如 Hy4 只有 high）不显示，因为没有可调意义。

## 1.8.12

修「模型面板点一行没反应」。

`enabledModelIds` 为空表示「全部启用」（上游按全量处理）。关闭某个模型时若配置本来就是空的，
`filter` 之后仍是空列表，重算时又按「空 = 全开」判定成已启用，所以点下去看起来毫无变化。

现在空列表先展开成本区域的全集，再增删——和「可看图」开关（`toggle-vision`）一直以来的
做法保持一致。

## 1.8.11

支持国内版 / 国际版切换（1.8.10 加了按钮，这一版把数据隔离补齐）。

- 原生面板新增「切到国际版 / 切到国内版」按钮，登录、账号、积分、签到、模型都跟着区域走。
- 区域选择写入 `~/.workbuddy-bridge-region.json`，重启引擎后保持。
- **用量账本按区域隔离**：`/api/usage` 原来不带 region，切到国际版会显示国内版的轮次和积分；
  现在按本区域现有的账号 id 求和，指定的账号也会校验是否属于本区，跨区传 id 返回空。
- **账号选择按区域分开存**：改成 `~/.workbuddy-bridge-account.cn.json` / `.global.json`，
  切区不再清掉对方的选择，切回来恢复各自上次用的账号。


## 1.8.9

- 面板底部说明文字改为「详细参数（诊断、SDK等）请回到 网页版「我的→设置→ WorkBuddy」修改——原生界面不支持该格式。」

## 1.8.8

- 网页版「设置 → 能力 → WorkBuddy」里的「鼓励一下 ★」原来指向上游作者
  （`dingminhua`），现在改到本插件仓库 `aploses/dsh-go-workbuddy`。
- 手机原生「WorkBuddy 积分」面板底部新增「鼓励一下 ★」按钮，点了在浏览器打开同一个仓库。

## 1.8.7

修两个和「切账号」有关的问题。

### 一、两个账号显示同一份数据

本地桥的 `/api/usage` 在指定 `account` 时，如果账本里没有这个号当天的记录，会**回落到
当天全部账号的合计**：

```js
const row = wantAcct !== '' && d.accounts && d.accounts[wantAcct] ? d.accounts[wantAcct] : d
```

于是切到一个今天没用过的号，「今日轮次 / 今日消耗 / 柱状图」显示的其实是另一个号的数，
看起来就是两个账号串在一起。

现在改成：指定了账号但这个号没有记录时返回空，不再回落。不传 `account` 时仍返回当天合计
（自动任务和总览要用）。

验证（账本里只有星未落的 14 轮）：

| 查询 | 修复前 | 修复后 |
| --- | --- | --- |
| 不知星落（无记录） | 14 轮 | **0 轮** |
| 星未落（有记录） | 14 轮 | 14 轮 |
| 不传 account | 14 轮 | 14 轮 |

### 二、登录失效的账号只显示「—」

某个号的登录态被上游拒绝（HTTP 401）时，面板原来只显示一个破折号，分不清是「还没读到」
还是「这个号已经失效」。现在会把失败原因区分开，直接提示：

> 这个账号的登录已失效，请点「退出账号」后重新添加

并且数值色调转为警示色。

注意：这种情况代码修不了，只能重新登录该账号。

## 1.8.6

README 大改，把技术细节挪走，只留用户要看的：

- **安装**：一句话——市场里点安装，一个包带齐，`dependencies` 为空，不会下载别的包。
- **登录**：更正为「点 `WB` 胶囊直接用浏览器打开扫码页」，之前写的「复制地址到剪贴板」
  是错的（代码是 `return { link: verificationUri }`，直接跳转）；也说明已登录时点胶囊
  会直接打开积分面板。
- **依赖说明**：改成「不需要你做任何事」，用几句话解释那 4 个包 DSH 自带、插件只是链接
  过来用，不会动宿主也不影响别的插件。移除了「不要在插件目录跑 npm install」这类
  面向开发者的叮嘱。

功能无变化。

## 1.8.3

修 1.8.2 引入的回归：**本地桥起不来，积分/账号一直读不到**。

1.8.2 改成逐包软链后，桥仍然用 `--preserve-symlinks` 启动。这个开关会让 Node 按软链
所在的位置解析依赖，于是 `@earendil-works/pi-ai` 内部再引用 `@earendil-works/pi-telemetry`
时，会在插件目录里找——那里只链了 pi-ai 一个包，直接报：

```
Cannot find package '@earendil-works/pi-telemetry'
```

现在桥不再带 `--preserve-symlinks`，按真实路径解析（软链会跟到宿主目录，兄弟包自然找得到），
并删掉了桥内部那段「带开关自我重启」的重试逻辑。

验证：新包装好后 `node bridge.mjs` 正常监听 8792，`/api/credits`、`/api/accounts`、
`/v1/models` 全部 200。

## 1.8.2

修 1.8.0 / 1.8.1 引入的一个**危险副作用**：给宿主依赖建链接时，原来是把整个宿主
`node_modules` 软链到 `包/node_modules`。只要有人在插件目录里跑一次 `npm install`，
npm 就会顺着这条软链把宿主依赖当成自己的树来清理，**把宿主的 node_modules 清空**，
整个 DSH 起不来。

现在改成**逐个包建软链**：只为插件真正 import 的那几个包（`@deepseek-ai/dsh-llm`、
`dsh-llm-pi-ai`、`schemastery`、`@earendil-works/pi-ai`）在包内建指向宿主对应包目录的
链接。npm 再清理也只会删掉这几个链接，宿主本体不受影响。

已在隔离环境实测：故意在插件目录跑 `npm install`，假宿主的 4 个包全部幸存。

## 1.8.1

与 1.8.0 内容相同，仅版本号递进（1.8.0 发布时遇到 npm 暂存延迟）。

## 1.8.0

这一版修的是**装不上**：之前所有版本在干净环境里都起不来，只是本地因为链接早就手工建过，
所以看不出来。

### 根因

`lib/index.js` 顶上有 `import Schema from '@deepseek-ai/schemastery'`。ESM 的静态
import 会被提升到模块最前面执行，而给宿主依赖建链接的 `__ensureHostDeps()` 排在它后面
几十行——链接还没建，import 就已经解析失败：

```
Cannot find package '@deepseek-ai/schemastery'
```

1.3.5 / 1.4.0 / 1.4.5 / 1.5.0 / 1.6.0 / 1.7.0 / 1.7.1 全部命中，只有本地那种
「链接已存在」的环境才正常。

### 修复

- **schemastery 改成动态载入**，放在 `__ensureHostDeps()` 之后，和 `core.js` 一起
  用 try/catch 包住，失败时报出可读原因与排查建议。
- **宿主位置不再写死**。原来只认 `/opt/dsh/node_modules`、`/opt/dsh-go/node_modules`，
  用户装在 `/usr/lib`、`~/.npm-global`、nvm、snap 等位置就直接找不到。新增
  `lib/host.mjs`，按「环境变量 → argv 反推 → require.resolve → /opt 兜底」四级探测，
  并且要求 `@deepseek-ai/dsh-llm` 与 `@earendil-works/pi-ai` 同时存在，避免链到半残目录。
- **补回 `bridge/tools/farm.mjs`**。这个文件在改结构时丢了，目录是空的，打包也没带上，
  但代码仍会去 spawn 它。现在按通用探测重建，结尾校验条件从已不存在的
  `dsh-connect-workbuddy` 改成 `@deepseek-ai/dsh-llm`。
- **找不到宿主时直接报错**，不再静默跳过让人只看到「插件没出现」。报错里会列出已尝试的
  路径，并提示设置 `DSH_HOST_NODE_MODULES`。
- `startBridge()` 增加 farm 存在性与结果的校验，缺文件或链接没建成都会明确抛错。

### 文档

README 全面重写，原来那份是写给自己的实现笔记，很多内容已经和代码脱节（见 1.8.0 之前的
说明）。CHANGELOG 补齐 1.1.6 以来的全部版本。

### 验证

- 干净安装 + 宿主在 `/opt/dsh`：加载成功，胶囊 1 · 状态条 1 · 面板 3 · 宿主半侧 5 项
- 干净安装 + 整份宿主 `node_modules` 换到别的位置：加载成功，链接自动指向新位置
- 真 `dsh plugin add`：698ms 装完，六个关键文件齐全
- 宿主彻底缺失：抛出中文排查提示

## 1.7.1

- 原「账号」面板改名为「**自动任务**」，账号切换挪回主面板（`当前使用中` 会标出来）。
- 自动任务勾选状态改成写完后本地回填，不再出现「勾上又弹回」的闪动。
- 顺手修了切换账号失败时提示语被截断的问题。

## 1.7.0

- 模型开关、看图开关改成**本地重算列表**：点一下立即生效，不再先刷回旧状态再更新。
- 账号列表按当前区域过滤，不会混进另一区的号。

## 1.6.2

- 切换账号后，「自动任务」面板按新账号所在的区域重新读取。

## 1.6.1

- 自动任务改完直接回填勾选状态，不再「闪一下又消失」。

## 1.6.0

- 账号池开关统一写进 `regions.<slot>.pool.*`，与网页版「设置 → 能力」读同一份配置；
  删掉顶层重复的 `poolAutoCheckin` 等字段，避免两处各写各的。
- 面板文案区分「切换账号」与「改自动任务」，减少误操作。

## 1.5.0 – 1.5.3

- 看图模型从「多选列表」改成**逐行开关**，和模型开关的操作方式统一。
- 模型行显示上下文长度、积分倍率、是否可看图。
- 修复早期版本里开关切换后列表闪回旧值的问题。

## 1.4.0 – 1.4.9

- 上游 WorkBuddy 服务端整份并入 `lib/core.js`（此前是 `bridge/vendor/` 副本），
  同时去掉 `dependencies`，安装零外部依赖。
- 面板内直接切号（`pick-account`），不用回网页版。
- 新增账号池总开关与刷新按钮。

## 1.2.x – 1.3.4

内部迭代，没有保留构建产物，不再逐条列出。

## 1.1.5

修 1.1.4 引入的回归：**「设置 → 能力 → WorkBuddy」那一栏消失**。

### 原因

1.1.4 把 provider 从 `dependencies: dsh-connect-workbuddy@^5.36.1` 改成包内 vendor 副本时，
只拷了服务端，漏了 client 半边：

- vendor 里没有 `lib/client.js`（上游 974 KB）
- 副本 `package.json` 的 `exports` 只有 `"."`，缺 `"./client"` / `"./locale/*.json"`
- 副本 `package.json` 没有 `dsh.client` 声明（上游有 4 个 inject + `platform:web`）

服务端照常注册，client 端 UI 不加载，所以设置里那一栏没了。模型调用、积分、签到不受影响。

还有一个连带问题：`cordis.patch.yml` 里 provider 的 `name` 写成了子路径
`dsh-go-workbuddy/vendor`。`@deepseek-ai/dsh-client-modules` 的 `exactPackageSpecifier()`
只接受裸包名或路径式 specifier，含 `/` 的子路径直接返回 `undefined` —— 即使把
`client.js` 补回来，那条 entry 的 client 半边也永远扫不到。

### 修复

- vendor 补成完整包：`lib/client.js`、`locale/{en,zh}.json`、`cordis.patch.yml`、
  完整 `package.json`（含 `exports ./client` 与 `dsh.client`）。
- provider entry 的 `name` 改成裸包名 `dsh-connect-workbuddy`；本插件加载时创建
  `node_modules/dsh-connect-workbuddy → bridge/vendor/dsh-connect-workbuddy` 链接，
  让 client 端能按裸包名解析到。
- `package.json` 的 `repository` / `author` / `homepage` 改正为 `aploses/dsh-go-workbuddy`
  （原来错写成 `YG`，仓库 404）。

感谢用户 wgszyywszh 的详细报告，五条全部命中。



## 1.1.4

这一版几乎全是修 bug，其中前两条是**装不上**和**装上了也用不了**级别的。

### 修复

- **装不上**：原来把 `dsh-connect-workbuddy` 声明成 `dependencies`，但它的
  peer 要求 `@deepseek-ai/dsh-home-paths >=0.1.7`，npm 上最新只有 `0.0.1-rc.3`，
  pnpm 安装直接报 `ERR_PNPM_NO_MATCHING_VERSION`。现在 provider 改用包内
  vendor 副本，**一个外部依赖都不声明**，`dsh plugin add` 一次装好。
- **装上了插件起不来**：`cordis.patch.yml` 里的 `name` 写的是开发目录名
  （`local-workbuddy`），实际包名是 `dsh-go-workbuddy`，loader 解析不到模块。
  已改成真实包名。
- **本地桥起不来**：`bridge/bridge.mjs` 硬编码 `import 'dsh-connect-workbuddy'`，
  自包含后该包不存在了。改为优先加载包内 `./vendor/` 副本。
- **provider 缺宿主依赖**：`@deepseek-ai/dsh-llm`、`@earendil-works/pi-ai` 等由
  宿主提供，装包时不会落到 provider 目录。现在插件加载时自动补链接，补过就跳过。

### 新增

- **今日消耗积分**：provider 在处理每一次请求时记录上游结算的积分，按
  「天 / 小时 / 账号」写入 `~/.dsh/.workbuddy-usage.json`。
  面板新增「今日消耗」和「今日轮次」。
- **分账号统计**：切换账号后，「今日消耗 / 今日轮次 / 柱状图」都只看当前账号。
- **单位**：今日获得、即将过期、今日消耗显示「积分」，轮次显示「轮」。
- **日期格式**：即将过期显示「1月5日」而不是「1/5」。

### 说明

- 为什么必须由 provider 记账：本地桥（8792）只统计**走桥**的请求，而 DSH 聊天
  直连 provider 进程内的 shim，那条路桥看不见 —— 这也是旧版「今日请求」永远是
  0 的原因。
