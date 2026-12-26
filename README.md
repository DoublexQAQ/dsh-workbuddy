# dsh-workbuddy

把 **WorkBuddy / CodeBuddy** 订阅接进 DSH：在设置页里登录（可以登录多个）国内账号，
模型选择器里直接看得到**哪个免费、倍率多少**，每天自动签到领积分。

- **模型**：多出两条 provider 路由 —— `workbuddy`（海外）/ `codebuddy`（国内）
- **账号**：设置 → **WorkBuddy 账号**，登录 / 切换 / 移除，可登录多个
- **积分**：每天按北京时间自动签到（+100，连登第 7 天 +1000）、兑换连登档位、抽奖、上报活跃
- **计价**：模型名字里带「免费 / ×0.29」；每次调用真实花了多少积分，设置页直接看

## 前提

- DSH 桌面端或 Web 端（装好后要重启一次）
- 你自己的 WorkBuddy / CodeBuddy 账号（国内和海外是两条独立路由）
- 插件本身**零依赖、无构建**；只有跑自检脚本才需要 Node 22+

## 安装

```bash
git clone https://github.com/DoublexQAQ/dsh-workbuddy.git
```

然后在 DSH 里用插件管理器安装这个**目录**（`plugin_manager` 的 `install_bundle`，
`target` 传目录的绝对路径），装完**重启一次 DSH**。

重启后：设置侧栏里会出现 **WorkBuddy 账号** 这一页。

## 第一次使用

1. **登录**：设置 → WorkBuddy 账号 → 「登录国内账号」或「登录国际版账号」
   → 浏览器里完成一次官方授权。要多个账号就再点一次，列表里可以随时切换「当前账号」。
   两条路由的账号池是**分开**的：国内模型用国内账号，海外模型用海外账号。
2. **也可以直接导入**：已有别家网关的 session 文件？点「导入 JSON」粘贴即可，形状：

   ```jsonc
   {
     "accounts": [
       {
         "route": "codebuddy",            // 或 "workbuddy"，缺省国内
         "auth": { "accessToken": "eyJ…", "refreshToken": "eyJ…" },
         "account": { "uid": "…", "nickname": "我的号" }
       }
     ]
   }
   ```

   单个 `{ auth, account }`、裸数组、别家网关的 `~/.codebuddy-session.json` 原样、
   顶层直接给 `{ accessToken, refreshToken }`、以及蛇形键（`access_token` / `user_id`）
   和路由别名（`VSCode`→国内、`workbuddy-ai`→海外）都认；缺 token / 路由未启用的行
   会被跳过并点名原因。配套有「导出 JSON」按钮，导出的文件能直接粘回「导入 JSON」，
   也能拷给别家网关或做备份。
3. **选模型**：设置 → 模型，选 `codebuddy` 路由下的模型（海外的选 `workbuddy`）。
4. **想白嫖就先挑免费的**：`Hy3`、`Step-5-Preview`（名字里就写着「免费」）。
5. **OpenCode Zen（2.2 新增）**：设置 → WorkBuddy 账号 → 「OpenCode Zen」填一个
   `opencode.ai` 后台领的 API key（存 `~/.dsh-workbuddy/opencode.json`，0600），
   模型选择器里就会出现 `opencode` 路由的一组模型（**只列免费模型**，如
   `Big Pickle · 免费`、`Hy4.1 flash Free · 免费`），直接选来聊即可。这条车道是
   OpenAI 兼容直连，**不套** WorkBuddy 那套官方客户端指纹，也不进积分账本。

积分与余额按平台分别处理：**国内**有签到 / 连登 / 抽奖 / 活跃上报的完整闭环；
**国际版**能查余额（实测在 `www.workbuddy.ai` 的计费接口），签到接口存在但该账号
回 `10001 签到活动未开启或已过期` —— 插件如实转述，不当失败也不假装领过；活跃上报等
国内成长域独有的步骤对国际账号自动跳过。设置页顶部两行总积分**国内是国内的、国际是国际的**。

## 看懂「免费」和「花多少积分」

**模型名字里就带计价**（DSH 的模型选择器按 provider 分组，稳定显示的只有名字）：

```
Hy3 · 免费                    GLM-5.3-flash · ×0.08
Step-5-Preview · 免费          GLM-5.3 · ×0.69
hunyuan-2.0-thinking · ×0.04   Default · ×2.2
```

`x0.00` 就是免费。倍率来自上游**按你账号权限下发**的模型表，所以不同账号看到的可能不一样。
点开模型还能看到上下文长度、输出上限、是否强制思考。

**每次真实花了多少积分**：设置页每个账号下面有「上次消耗 N 积分（模型）」，
以及「积分包：还剩多少 / 到哪天作废」——积分是按资源包到期作废的，别放到过期。

设置页里还有一张「模型与积分」表，免费的排在最前面，可随时「刷新价格表」。

## 每日自动积分

装好即开，北京时间（与你的机器时区无关）：

- 默认在 **9 点 / 21 点**跑完整闭环：签到 → 兑换已解锁的连登档位 + 抽奖 → 上报活跃 → 回读余额
- **错过会补**：开机晚了，下一次检查会补一次（笔记本不用 7×24 开着）
- **不会重复**：每天只跑一次，重启也不会重复触发；上游若回「今天已签到」，插件判成「已领过」而不是失败
- 想手动：列表里每个账号有「立即签到 / 刷新余额 / 刷新凭据」，顶部有「全部签到」

### 低余额自动切换（积分闸门）

默认开启：某个账号的**已知余额低于 100 积分**时，聊天调用不再用它，自动切到同路由里
余额够的下一个账号；**所有账号都低于 100 时该路由直接停用并报错**（错误里点名每个账号
的余额），等每日签到回血或充值后自动恢复。几点说明：

- 「已知余额」= 刷新过余额或调用扣过数的账号；从没测过余额的账号不会被闸门误伤
- 闸门**只闸聊天调用**：签到 / 余额刷新照常跑——那正是低余额账号回血的路径
- 上游报 402 / 余额不足类错误时，该账号余额立即按 0 记账，下一调用即被切走
- 改阈值：`creditFloor: 50`；彻底关闭：`creditFloor: 0`；设置页账号列表里低余额账号带
  「低于 100，已停用聊天」标记

### 按模型预算切号（1.6 新增）

在上面的闸门之上再加一层：**某个账号在单个模型上当日（北京日）累计消耗达到预算**
（默认 200 积分，实测值来自上游 `usage.credit`，不是估算），聊天就自动切到别的账号——
多个候选时**选该模型今日花得最少的**，把消耗摊匀。规则：

- 轮换目标还要求**已知余额 ≥「轮换下限」**（`switchFloor`，默认 0=不限制）。
  设 1000 时：余额低于 1000 的账号永远不会被切过去，但**它自己当值不受影响**
  ——只有它撞硬底线或在模型上花超时才换人；没测过余额的账号在下限 >0 时也不能当目标。
- 预算按**北京自然日**重置；「免费」模型（credit=0）不进账本，永远不会因此被切走。
- 所有账号都在这个模型上花满预算 → 报错点名「预算用满」而不是「没积分」，明天自动恢复。
- 关闭（`modelBudgetEnabled: false` 或设置页取消勾选）＝账号任意轮切，
  但 creditFloor=100 的硬底线仍生效。
- 开关与两个数值都能在设置页「按模型预算切号」里改，改完落盘持久。

### 设置页布局（1.6 起）

账号列表**分两栏**：「国内账号」一栏、「海外账号」一栏，各自有当前标记与操作按钮，
互不混排；顶部总积分也按平台分列。

### 成长任务自动化（新增）

设置页勾上「自动做成长任务」，每日闭环里就会多跑一段：**接取 → 进度达标 → 领取**。
账号行上还有一个「做任务」按钮，随时手动跑一次当前账号。

状态机就是上游那套：`not_accepted --accept--> accepted --(进度达标)--> completed --claim--> claimed`。

几条硬规则：

- **付费任务永不触碰**：捐款 / 捐赠 / 公益 / 充值 / 付费 / 购买 / 订阅 / 支付（以及
  `Expert_Philanthropy` 这个已知 code）一律**不接取、不领取**。这是一票否决，先于任何
  网络动作，也不受开关影响——开关只管「做不做免费任务」。
- **不伪造进度**：进度没到的任务只报告「需先在客户端完成」，然后等你在官方客户端做完，
  下次跑就会自动领。
- **重复接取不是失败**：上游对已接过的任务回 `status: "error"`，那是幂等回执，归一成
  「已接取（此前已接过）」，不会污染失败统计。
- **分日解锁照实说**：`task locked until YYYY-MM-DD` 归到「未解锁（X 开启）」，不算错。
- 幂等良性回复（already claimed / not completed / expired / locked / 未完成 / 已领取）
  一律算跳过，不算失败。单任务失败不影响其它任务。

接口（实测核对，与生态里多个同实现一致）：

| 用途 | 路径 |
|---|---|
| 任务列表 | `GET /v2/activity/growth/tasks` |
| 接取 | `POST /activity/growth/tasks/accept`（body `{ task_codes: [code] }`） |
| 领取 | `POST /activity/growth/tasks/{code}/claim` |
| 成长等级（可选） | `GET /v2/activity/growth/profile` |

配置项：`autoTasks: true` 打开（默认关）；`skipTasks: ['某code']` 额外跳过指定任务。

时间点与开关都能改（见下）。

## 常用设置

在 `cordis.patch.yml`（或你自己 profile 的 patch 里按 `id: workbuddy` 覆盖）：

```yaml
- id: workbuddy
  name: dsh-workbuddy
  config:
    routes: [workbuddy, codebuddy]   # 只用一个平台就删掉另一个
    autoLogin: true                  # 凭据失效时自动开浏览器授权
    openBrowser: true                # 设 false 则只在设置页显示授权链接
    failover: true                   # 当前账号被拒时自动切下一个
    creditFloor: 100                   # 积分闸门：低于该值的账号不再用于聊天（0 关闭）
    modelBudgetEnabled: true       # 按模型预算切号（设置页也能改，见上）
    modelBudget: 200               # 单账号在单个模型上的当日预算（积分）
    switchFloor: 0                 # 轮换下限：余额低于此值不会被切过去（0=不限制）
    autoCheckin: true                # 每天自动签到
    checkinHours: [9, 21]            # 签到时点（北京时间，整点）
    autoActivity: true               # 每天自动上报活跃（点亮连登）
    activityHours: [10]
    autoGrowth: true                  # 顺带兑换连登档位 + 抽奖（只涨积分）
    autoTasks: false                  # 自动做成长任务（接取+领取）；付费任务永远跳过
    skipTasks: []                     # 额外跳过的任务 code
    traceOutbound: false             # true = 把每次出站摘要写到 ~/.dsh-workbuddy/outbound.jsonl
```

完整配置项都在 [cordis.patch.yml](cordis.patch.yml) 的注释里。
站点专属的指纹清洗不放这里，放本机状态目录 `~/.dsh-workbuddy/sanitize.json`（改完重启一次生效）。

## 常见问题

**设置里找不到「WorkBuddy 账号」这一页**
装完必须重启一次 DSH —— 界面那一页是在应用启动时组装的。

**登录之后模型用不了**
两条路由的账号是**互相隔离**的：国内账号不能给海外路由用。如果你选的是 `workbuddy`（海外）
下面的模型，需要单独登一个海外账号；反之亦然。

**报 `HTTP 400 · Illegal API invocation from an unapproved channel`**
上游对 system prompt 有内容安全策略：某些宿主注入的系统提示（长合规模板、
敏感话题措辞）会被逐字命中并拦在推理之前——拦的是**请求内容**，不是账号也不是凭据。
插件已内建处理：撞到这条时，自动把 system 换成内置中性提示词**同请求内重试一次**，
并把该路由保持在降级状态到下一个北京零点（期内不再先撞墙）。
日常使用无需任何操作；如果你确实想保持客户端 system 原样、被拦就直接报错，
设 `promptMode: passthrough`。注意：降级只替换 system，你的对话内容一字不动；
如果是**用户自己的输入**触发了审核，重试也过不了，会如实报错。

**和别的插件撞了路由**
插件注册的是 llm 路由 `workbuddy` / `codebuddy`。如果另一个插件已经占了同名路由，
本插件**只跳过那一条并写日志**，不会整个激活失败；想两条并存就给其中一个改名：

```yaml
config:
  routeNames: { workbuddy: 'my-workbuddy' }
  routes: [my-workbuddy, codebuddy]
```

**怎么确认上游看不到 DSH**
把 `traceOutbound` 打开，去看 `~/.dsh-workbuddy/outbound.jsonl`：
里面是每次出站的头**名字列表**与请求体（凭据字段已打码）。出站头是照官方客户端构造的，
宿主自己的归属头在构造阶段就会被拒绝发出。

**积分没到账**
看设置页那个账号下面的「上次结果」：如果写的是「今天已经领过了」，说明当天已经领过；
其它文案就是上游的原话，照着排查即可。

**凭据存在哪 / 怎么删**
`~/.dsh-workbuddy/`：账号池 `accounts.json`、会话链映射、可选的出站日志。
在设置页点「移除」就会连凭据一起删掉。


## 版本

### 2.2.2（当前）

- opencode 路由的免费模型在模型选择器里**和 WorkBuddy 一样整组显示**：
  - 静态回落表补齐 9 个免费模型（原先 `models: []`，拉不到 Zen 清单时整组是空的，
    选择器里什么都看不到）——现在断网/超时也稳定显示「OpenCode Zen」这一组 9 个免费模型
  - `listModels('opencode')` 的静态行也统一带「· 免费」和「免费 · 可调思考」描述，
    与实时拉取的清单同样式
  - 模型探测（`registerModelDiscovery`）遇到 opencode 路由直接读 Zen 清单 / 静态表，
    不再去碰 WorkBuddy 账号池的 `ensureAuth`（那条路对 opencode 必然失败）

### 2.2.1

- opencode 路由**只列免费模型**：模型清单在 `/zen/v1/models` 上先按
  「文本聊天模型 + `cost.text` 输入/输出价都为 0」过滤，只剩 9 个免费模型
  （big-pickle、mimo-v2.6-flash-free、deepseek-v4.1-flash-free、iceman-free、
  nemotron-3.5-super-vl-free、nemotron-3.5-lightning-free、hy4-flash-free、
  muse-ember-1.1-free、flint-v1.1-free）
- 发送前再拦一次：手填/历史配置里的付费模型 id 直接报错并列出可用的免费模型
- 设置页提示同步改成「只列免费模型」

### 2.2.0

- 新增 OpenCode Zen 直连车道（`opencode` 路由）：opencode.ai/zen 官方 OpenAI 兼容网关，
  设置页填 API key 即用；模型清单实时从 `/zen/v1/models` 拉取（文本聊天模型 93 个，
  其中 9 个免费：Big Pickle、Hy4.1 flash Free、MiMo-V2.6-Flash Free、DeepSeek V4.1 Flash Free 等）
- 这条车道独立于 WorkBuddy 账号池/积分/指纹：只发 `Authorization: Bearer`，不套
  WorkBuddy 的 x-product / x-ide-* / b3 / 会话 id 族
- 模型行从 `cost.text.input/output.price` 判免费（只认真正带文本计价段的模型；
  纯音频/图片/视频模型不再被误判成免费）
- 免费额度用尽（429 `FreeUsageLimitError`）归一成一句人话，无 key 时给出可行动提示

### 2.1.3

- 修复：签到失败（401 / 网络抖动）被记成「今天已完成」，这个号当天的 100 分彻底错过
- 修复：`refreshAccount` 在 401 场景下的假成功——JWT 的 `exp` 看着没到期就直接返回
  `true` 但根本没发刷新请求，重试拿的还是同一个死 token；现在 401 恢复路径强制真刷新
- 新增：失败自动重试（当日封顶 6 次），成功才落当日标记；跨天自动重置
- 新增：凭据被上游撤销（`refresh token revoked`）时明确提示「需要重新登录该账号」，
  并标记为永久失败不再空撞上游
- 上游 401 的天书（openresty HTML）归一成一句可行动的中文

### 2.1.2

- 修复：`HTTP 400 · Invalid gzip body` / `Unmarshal chat params failed ('\x1f')`
- 根因：上游网关**不接收 gzip 请求体**——压缩字节被当 JSON 解析，`\x1f`（gzip 魔数
  `1f 8b` 首字节）触发拒答。两种报错来自混合集群的不同节点，发 gzip 等于碰运气
- 修复：请求体默认**不压缩**（`gzipThresholdBytes: 0`），明文 64 KB 每个节点都过；
  万一配置残留正阈值，被拒时自动降级明文重发一次（自愈，不会无限重发）

### 2.1.1

- 修复：WorkBuddy / CodeBuddy 聊天报 `HTTP 400 · a message has empty content`
- 根因：国内域对 **user 消息内容非空**有硬校验，`content: []` 或 `[{text:''}]` 直接拒；
  历史清洗或图片块被丢弃都可能把一条 user 掏空，且一旦进了持久历史就**每轮都 400**
- 修复：出站前统一补位（空 user 换占位文本；全数组没有 user 时末尾补一条）

### 2.1.0

- 成长任务自动化：接取 + 领取，付费任务（捐款/公益/充值/订阅/支付）永不接取、永不领取
- 浮动积分胶囊可拖拽定位，双击锁定/解锁，位置持久化（重启也在原位）
- 修复：胶囊在窗口 resize 后丢失锁定位置
- 修复：齿轮按钮点不开面板（指针捕获抢走了 click）
- 修复：胶囊整块消失（`const locked` 先用后声明触发 TDZ）
- 修复：余额以"1,046"这类字符串下发时解析塌数
- 修复：宿主设置弹窗打开时误报契约不一致
- 依赖：传输层 DNS 缓存 → 公共 DNS → DoH → 系统解析器四级降级

### 2.0.0

- 模型轮换链（自选 3–4 个模型按序 fallback，整链禁用才换号）
- 浮动积分胶囊 + ⚙ 账号面板
## 许可

MIT，见 [LICENSE](LICENSE)。

上游接口属于腾讯的非公开接口，本项目只是本机转发；请只用**你自己**的账号，
不要把额度转售或共享给他人。
