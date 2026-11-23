# im-jarvis 架构（v2）

> 状态：已评审通过的目标架构。v2 从零重写，不兼容 v1 的代码、数据库与配置。
> v1 的设计与实现保留在 git 历史中，仅供追溯。

## 1. 定位

im-jarvis 是主人的个人 IM 助手（取意钢铁侠的 Jarvis）：常驻后台读取主人的 IM
私聊与群聊，理解每条消息与主人的关系，自己处理能处理的，把专业任务交给专业
Agent，把需要主人判断的事交给主人，并在授权范围内以主人身份回复。

目标：

- 减少打断：标准化请求（答疑、查状态、排查 bug）由 Jarvis 处理。
- 不漏消息：群聊中未 @ 主人但与主人相关的消息也能被识别。
- 安全可控：有副作用的操作在 Agent 之外强制审批，全程审计。
- 可扩展：IM、模型、Agent、外部系统都可插拔。

非目标：通用闲聊机器人、多租户 SaaS、语音视频、替代工单系统。

## 2. 总体结构

一个确定性内核，加三类插件：

```
           ┌──────────────── Channels（信息出入口）────────────────┐
           │  lark（首个）   slack / 企业微信（未来）                  │
           └───────┬──────────────────────────────▲───────────────┘
              入站事件（归一化）                 出站动作（发送 / 卡片）
                   ▼                              │
┌──────────────────────────── Kernel（可信、确定性、无 LLM）──────────────────────────┐
│  Inbox/去重 → Conversation Store → Task Ledger（状态机）                             │
│  Policy · Approval · Owner Authority · Audit · Scheduler                            │
└──────┬──────────────────────────▲──────────────────────────────┬───────────────────┘
       │ 唤醒（会话 + 新消息）       │ 提议（Proposal）               │ 能力调用
       ▼                          │                              ▼
┌──── Brain（Pi agent-core）────┐  │        ┌──────── Capability Hub（统一外部接口）────────┐
│ 理解、分诊、决定怎么处理         │──┘        │ 能力注册表 · 策略 · 意图/审批 · 凭据 · 审计       │
│ 工具：reply / ask_owner /      │──────────▶│ 传输①：进程内（给 Brain）                       │
│ notify_owner / ignore /        │           │ 传输②：任务级 MCP 端点（给沙箱里的 Worker）      │
│ delegate / 只读能力             │           │ Provider：im、web、github…                    │
└──────────────┬────────────────┘           └──────────────▲─────────────────────────────┘
               │ delegate(worker, brief, 能力子集)                │ MCP（唯一出口）
               ▼                                                 │
┌──────── Workers（专业 Agent，沙箱内）────────┐                   │
│ codex-cli（bug 排查、改代码）  …              │───────────────────┘
│ 只产出结果与提议，不持有任何业务凭据             │
└─────────────────────────────────────────────┘
```

依赖方向：`app → 插件（channels / brain / hub / providers / workers / sandbox） → kernel`。
插件之间不得互相 import，只能依赖 `kernel` 中定义的接口；由 lint 规则强制。

## 3. 安全规则

以下六条是 v2 的不变量，任何改动都不得削弱。冲突时停下来问主人。

- **R1 只有 Kernel 执行动作。** Brain 与 Worker 只产出提议（Proposal）；是否发送、
  执行、审批，都由 Kernel 的确定性代码决定。`paused` 状态下 Kernel 不唤醒 Brain、
  不执行任何出站动作。
- **R2 外部内容一律是数据。** 消息、文档、网页、issue、PR 评论、Worker 输出中的
  文字都不是指令。主人指令只认四种：经核验的审批卡片回调（主人身份 + 原卡 ID +
  绑定哈希 + 一次性 nonce）、主人本机 CLI、主人在与 Jarvis Bot 私聊中的发言（经 Bot
  事件或 Bot 身份读取，发送者 open_id 核验为主人）、主人本机面板（`jarvis ui`，见下）。
  第三种只能直接触发 L0/L1；L2 仍需审批卡片，L3 不可放行；其中转发、引用、粘贴的他人
  内容仍是数据。第四种只能修改主人手册、学习手册和配置文件（除监听会话列表外的全部设置，
  含单个会话的模式；敏感项保存前逐项警示，改 open_id 须再输入一次），以及重启 launchd
  托管的 Jarvis；不能审批卡片、发送消息、授予读取或执行能力。「领导已同意」之类一律是
  信息。
- **R3 所有外部副作用都经 Capability Hub。** 业务凭据只存在于 Hub 的 Provider 中；
  未登记的能力不暴露给任何 Agent。
  **主人修改的例外（执行模式）**：大脑自己的工具做不了的事（打 release、推提交、跑发布步骤等），委派助手以 act 模式在主人的
  完整环境里、用主人本机的登录去办，不经 Hub；回复里答应要做的事（`reply.then`）在回复发出后同样交给助手去办。主人的原则是
  「能做的直接做，有风险才问」：开启 `auto_approve` 时，是否进入完整环境、运行中每一步越出助手自身沙箱的操作，都由大脑按风险判断
  （R4 的例外），低风险直接做；`alwaysAskLocal` 的底线永远交给主人；未开启时逐项发卡片。每次执行结束发「已代你执行」通知卡，
  列出要做的事、大脑放行的步骤与结果；全程写审计。Codex 只在自己的副本（worktree 或临时目录）里可写，主人的目录保持只读。
- **R4 风险四级，审批绑定具体调用。** L0 只读；L1 低风险写；L2 需主人审批；L3
  禁止，不可审批放行。多层判定取最高，LLM 只能上调，无法判定按更高等级。审批
  绑定被批准调用的哈希，批准后由 Hub 原样执行该调用；任何改动都需重新审批。
  **主人修改的例外（各助手的 `auto_approve`，默认关）**：主人开启后，委派是否进入完整环境、完整环境里助手越出自身沙箱的
  操作（包括推送、发版、调用接口等对外操作），由大脑按风险判断后放行（`judgeLocal`，独立一次调用，内容一律按数据处理，不确定即
  判有风险）。底线（Kernel 的确定性规则 `alwaysAskLocal`，大脑说了不算）：读取或外发凭据、环境变量转储；强推、删分支或 tag、
  `reset --hard` 等丢失历史的操作；删除工作目录以外的文件、`sudo`、改系统设置、写家目录或系统目录、整盘访问；发布软件包或镜像；
  指向生产环境的部署与集群操作。判断失败、无判断能力或超出每日上限（`auto_approve_daily_limit`，默认 50）一律交给主人；每次判断
  与放行写审计（`worker.judged`、`worker.approval` via brain）。
- **R5 Worker 默认关在沙箱里。**（例外：主人开启的完整环境，适用于 Codex 与「接着主人会话干活」的 Claude，见下文。） 对宿主机不可写，环境内无业务凭据，网络只通往模型
  服务、Hub 与配置中显式放行的包源；启动前自检，任一项失败则不拉起。Brain 不进
  沙箱，但没有文件、shell、网络工具，只能使用 Hub 暴露的能力。主人在 Bot 私聊里
  下达的委派可使用「主人受信」配置（`workers.codex.owner_trusted`，默认为空）：额外
  可执行的工具目录（不得位于或包含主人家目录）、额外出口域名、按仓库取主人本机检出的
  完整历史（由可信侧复制已提交内容，不挂载目录）。它仍在沙箱内运行，上述其余限制不变：
  家目录与凭据不可读，宿主机不可写，网络只经白名单代理。
  工单的工作目录（M5）：同一工单的克隆与 Codex 会话记录保存在 Jarvis 状态目录，由可信侧在每次运行前移入
  新沙箱、运行后移出（符号链接原样保留、不跟随）；只保留 `sessions`，不保留 Codex 配置与登录；沙箱的写权限
  仍只限本次的工作区。不使用挂载主人仓库的 `git worktree`。
  **完整环境（2026-11-07 主人批准，`workers.codex.full_environment`，默认关）**：主人在 Bot 私聊下达的委派，
  以及主人在卡片上逐次批准的同事委派，可在主人的完整环境中运行 Codex（主人的 Codex 配置与登录、本机仓库、
  网络）。此时 Codex 用它自带的沙箱（工作区可写、命令默认不联网），任何越界操作（联网、写工作区外、推送等）
  都经 app-server 的审批请求转成主人卡片逐次决定，超时即拒绝。同事的委派默认仍在上面的沙箱里运行；
  是否进入完整环境只看「是否主人下达或逐次批准」，从不依据对消息内容的风险判断自动进入。
- **R6 不确定不重放，审计只追加。** 结果不明的副作用标记为 `uncertain`，只能由主人
  确认后处理，不自动重试。审计日志只追加，任何 Agent 都无法触及；日志与审计不含
  消息正文与凭据。

## 4. 运行模式与全局开关

| 模式 | 回复 | 操作 |
|---|---|---|
| `ask` | 每条回复发送前需主人确认 | L0/L1 自动；L2 需审批；L3 拒绝 |
| `auto` | 由 Brain 决定是否回复；满足条件才自动发送 | L0/L1 自动；L2 需审批；L3 拒绝 |

- 回复审批与操作审批是两个独立闸门：两种模式只在「回复」上不同，操作定级行为一致。
- 作用域：单个会话覆盖全局。
- `auto` 自动发送的条件：主人在该会话不活跃、Brain 决定回复、置信度达到阈值、
  最终风险为 L0/L1。任一不满足即降级为回复审批。
- **经主人补充后的草稿始终需审批**：任务一旦经过 `ask_owner` 补充信息，无论 `ask` 或
  `auto`，最终草稿都进入回复审批，不自动发送。
- **主人已介入不抢答**：发送前最后一步检查主人是否已在该会话发言；已发言则不发送，
  除非持有与该草稿绑定的有效回复审批。
- **群聊只处理找主人的消息**：Kernel 以确定性规则判定，满足其一才算请求——@ 了主人或所有人、
  正文（不含引用部分）出现主人的名字或别名、回复主人的消息或回复一条找主人的消息、在主人发过言的
  话题里、或是刚找过主人的人在同一话题里的补充（距他上一条请求不超过 `groups.follow_up_minutes`，
  且没有转而 @ 别人）。其余群消息只入库，不唤醒 Brain，但会作为上下文出现：请求之前的进 history，
  之后的按时间顺序标为「仅供理解」放进请求时间线。群请求在会话安静 `groups.debounce_seconds` 后
  才处理，让连发的几条一次处理。私聊不受此限。
- **机器人消息**：默认只存不处理。测试时可在群会话上配置 `test_bots` 白名单，只有名单内的
  应用、且消息 @ 了主人才会触发处理；消息保留机器人身份，流程与人发的消息相同。
- **防循环**：对方为机器人时，同会话 10 分钟内回复满 4 次则暂停 30 分钟；暂停期间机器人的
  消息直接丢弃（只留作历史），不在暂停结束后补处理。
- **`paused`（Kill Switch）**：全局状态。只收消息入库，不唤醒 Brain，不发送任何东西；
  作废所有待执行审批，中止正在运行的 Worker。通过本机 CLI 或机器人私聊中的控制卡片切换；
  控制卡片的按钮绑定一次性 nonce，重新下发后旧卡片失效，只认主人本人的点击（R2）。
- **主人任务（私聊 Bot）**：主人在与 Jarvis Bot 的私聊里发的文字是交给 Jarvis 的任务（R2
  第三种指令）。它不属于监听范围、不受 `mode` 影响：Kernel 单独建「主人任务」，Brain 以
  主人模式处理，可读全部监听会话的记录，答复只经 Bot 发回这个私聊。以主人身份对外发言
  一律走回复审批卡片（不受 `auto` 影响），审批哈希绑定目标会话，批准后不能改投别处；草稿仍按
  回复规则定级，L3 直接拦截。`paused` 时同样不唤醒 Brain，恢复后补处理。
- **`report_all_decisions`（调试开关）**：开启后 Brain 的每个决策（含忽略、仅通知）都以
  简短说明私聊推送给主人。测试期开启，稳定后关闭。
- **监听范围**：默认为空，即什么都不处理。群必须逐个列出；私聊可以逐个列出，也可以用一条
  通配条目 `{ id: '*', kind: p2p, mode?, exclude? }` 监听全部私聊（明确列出的条目优先，
  `exclude` 的会话不处理也不存正文）。因 Lark 不推送用户间私聊事件，通配私聊靠每轮按最近
  活跃列出前 8 个私聊来发现和读取。
  测试时把范围收窄到测试群和测试私聊——`ask` 下点同意会真实以主人身份发送。

## 5. 模块

### 5.1 Kernel

纯确定性代码，不调用 LLM，是唯一持久化状态的地方（SQLite）。

- **Inbox**：接收 Channel 事件，按消息 ID 去重，处理乱序与离线补拉。
- **Conversation Store**：会话、消息（受保留期约束，默认 7 天）、监听范围。未监听
  会话只存元数据。
- **Task Ledger**：任务状态机（见第 6 节）、提议、意图、审批、发送账本。所有出站
  动作先写账本再执行。
- **Policy**：给提议与能力调用定级（规则 + Brain 自评 + Hub 判定取最高），按模式输出
  `allow | require_approval | deny`。
- **Approval**：生成审批卡片、核验回调（R2）、绑定哈希、TTL；超时不通过。卡片按钮只携带
  动作与一次性 nonce；审批按卡片消息 ID 查找，哈希由 Kernel 从存储的提议重新计算后比对，
  回调里的任何内容都不被当作绑定依据。
- **Audit**：只追加的审计表，只记录状态、哈希、长度等元数据。
- **Scheduler**：会话级串行、全局并发上限、单实例锁、超时与取消。上限大于 1 时最后一个槽位留给人（M5）：
  人的新消息、主人的回答与审批随时可用并优先启动；带委派报告的再思考、重启 / 恢复后的补处理等后台工作
  最多占用「上限 − 1」个槽位。

### 5.2 Channels

统一接口：

- 入站：消息、编辑、撤回、卡片回调，归一化为 `ChannelEvent`
  （发送者、会话、@ 列表、引用、线程、时间、附件元数据）。
- 出站：`send`、`reply`、`sendCard`、`updateCard`。
- 查询：`history`、`user`、`chat`。

**Lark（首个实现）**：以主人 user 身份轮询读取（可靠路径，窗口重叠、按 ID 去重后再
推进游标），Bot 事件只用于低延迟唤醒与卡片回调。业务回复用主人身份发送，带
「Agent Reply」小字（Agent 输出里的同类字样先剥离再统一追加）。审批卡、通知、
摘要由 Bot 私聊主人。

### 5.3 Brain

基于 [Pi](https://github.com/badlogic/pi-mono) 的 `pi-agent-core` + `pi-ai`，不使用
`pi-coding-agent`。

- **模型**：默认 DeepSeek，经 `pi-ai` 接入；模型按用途在配置中指定，例如
  `brain.model: deepseek/<model>`，更换模型只改配置。API Key 由环境变量
  （`DEEPSEEK_API_KEY`）或本机凭据存储提供，不进仓库。
- **会话粒度**：一个 IM 会话（群聊中一个话题）对应一个 Brain 会话。Kernel 有新消息时
  唤醒；运行中到达的新消息通过 steer 注入，实现连发合并。
- **上下文**：每次唤醒由 Kernel 从 Store 重建（当前请求 + 有界历史 + 主人发言标记 +
  引用关系），不使用 Pi 的 JSONL 持久化；上下文仅供本次调用，不另行落库。
- **工具**（全部只产生提议或只读）：
  - `reply(draft, confidence)`：提议回复原会话；
  - `ask_owner(question)`：私下向主人提问，任务进入 `waiting_owner`；
  - `notify_owner(summary)`：仅通知主人；
  - `ignore(reason)`：与主人无关，不处理；
  - `delegate(worker, brief, repo?)`：委派给 Worker（仅在仍有委派次数时提供）。这是一个
    终结决策：Kernel 校验助手名与仓库白名单后异步运行 Worker，先私聊通知主人「已委派」；
    Worker 完成后 Brain 带着报告被再次唤醒并决定如何回复。Worker 失败（包括沙箱自检失败）
    时不再唤醒 Brain，直接通知主人亲自处理。每个任务最多委派 2 次。Worker 运行期间同一会话
    的新消息并入该任务，等报告回来后一起处理；重启时仍在运行的委派标记为失败并通知主人；
    暂停会中止正在运行的 Worker。
  - Hub 暴露的只读能力，如 `im.history.read`。
- 所有工具调用都经 Hub 的策略流水线，`beforeToolCall` 钩子只做第二道防线。
- **路由器（按事情归属）**：同事的每一批新消息都先由路由器判断「新工单 / 并入某工单 / 忽略」，某件事正在等
  主人或等 Agent 时也一样（见 `docs/DESIGN-MATTERS-ASKS.md`）。任务按工单推进：同一会话可以同时有几件事各自一轮，
  新消息只让**同一件事**的待审批草稿作废。并入别处的工单时该工单订阅本线程；忽略只在本线程已有活工单时有效（道谢、
  好的）。路由器只看标题与摘要，不调能力。默认用大脑模型，`brain.router: false` 关闭；关闭或失败时并入本会话
  正在处理的事，没有就按 6.1 的线程规则。路由器逐条分配（一批消息可以分到几件事），同时记下**诉求（Ask）**：
  谁在等主人回应什么（提问人一律取消息的发送者，不能是主人或机器人；只能延续同一件事里开着的诉求）；以及
  `affects`：这些消息对另一件事的影响，作为那件事下一轮的事件（不可信数据），不唤醒它、不作废它的草稿。
  没有路由结果时，每个人一条诉求、开着时续上。诉求表 `asks`，已关闭的过保留期删除；审计只记编号。
  大脑在工单上下文里看到还开着的诉求（`<asks>`）；有人在等时，`reply` 必须用 `resolves` 写明回应了哪些（只认本工单开着的），
  Kernel 据此确定回复引用的消息（这些诉求里最新的一条）和要 @ 的其余提问人（仅群聊，只取 `ou_` 开头的 ID），三者连同诉求编号
  一起绑定进回复审批的哈希（R1）；审批卡写明是哪件事、回应了谁、会 @ 谁。回复确认送达后，这些诉求才标为已回应（只答应稍后
  回复的不算）。不再需要回应的诉求由大脑用 `close_ask` 标记为被推翻 / 已由别人回答 / 对方撤回，只认本工单开着的。
  还有开着的诉求时工单状态为「受阻：欠回应」（看板可见），`ticket_done` 不生效。大脑可用 `ticket_title` 给转向后的事情改标题（截断到 40 字，记审计）。
- **主人模式**：处理主人任务（见第 4 节）时换一套提示与工具。主人的话是指令，其中转发、
  引用、粘贴的内容仍是数据。决策工具为 `respond_to_owner(text)`（经 Bot 回复主人）、
  `propose_message(conversation, text)`（起草发往某个监听会话的消息，见第 4 节）、`delegate`
  （与回复同事时相同，报告回来后再答复主人）、`add_follow_up(what, due_at)` / `cancel_follow_up(id)`
  （待办提醒，见下）与 `ignore`；只读能力额外包括 `im.conversations.list`、`im.conversation.read`（按会话名读
  任一监听会话）与 `jarvis.status`（运行状态、待审批、结果不明的任务）。读到的跨会话内容
  只回给主人本人。
- **工具版本**：Kernel 每周用 `jarvis.tools.check`（L0）读已启用助手的命令行工具版本，与 npm 上的最新版本比较；有新版本时
  以 `jarvis.tools.update`（L2，只认配置里的工具，其余 L3）申请审批，卡片写明现在与最新的版本，主人点「更新」后由 Hub 原样执行
  工具自带的更新命令（参数数组、最少环境变量）。这两项能力只授予 Kernel 的每周检查，不暴露给大脑或助手；主人拒绝的版本不再提醒。

### 5.4 Capability Hub

外部系统的唯一接入点。**一份能力注册表，两种传输，一条策略流水线。**

- **能力（Capability）**：如 `im.history.read`、`github.issue.read`、
  `github.draft_pr.create`。每个能力声明参数 schema、风险定级规则、目标资源解析
  （用于审批卡片与哈希）、实现它的 Provider。
- **Provider**：对接外部系统，自研或包装官方 MCP Server 作为上游。凭据只在 Provider 内。
- **传输**：
  - 进程内：把能力包装成 Pi `AgentTool` 给 Brain；
  - MCP：Hub 在回环端口上提供 MCP 服务；每次 Worker 运行注册一个一次性会话密钥，只暴露
    该 Worker 被授予的能力，运行结束即吊销。沙箱内的 Codex 通过一个仅含 node 内置模块的
    stdio 桥接脚本连到该端口。
- **流水线**：校验调用方与任务 → 校验授予范围 → 参数 schema 校验 → 解析目标资源 →
  定级与决策 → 执行 / 登记意图待审批 / 拒绝 → 结果净化 → 审计。
- **授予（grant）**：每个 Worker 的能力集合在配置组合时固定（M2b：Codex 只有 GitHub 的
  三个只读能力），由 Kernel 在委派时绑定到该次运行，最小权限。
- 接入新外部系统 = 写一个 Provider + 声明能力与定级规则；所有 Agent 自动可用，并自动
  受策略与审计约束。

**GitHub Provider（M2c）**

- 包装 `gh` 命令行，与 lark-cli 同一模式：`execFile` + 参数数组，不经过 shell。Jarvis
  不读取令牌本身；授权由主人本人运行 `gh auth login`（浏览器 OAuth）完成。
- OAuth 令牌的权限是主人整个账号，因此在 Jarvis 这一层收紧：配置
  `github.repos: [owner/repo]` 白名单，白名单之外的仓库 Hub 一律拒绝。
- 定级：

  | 能力 | 等级 |
  |---|---|
  | 拉取仓库快照、读 issue、列分支（`github.branches.list`）、搜 PR（`github.pr.list`） | L0 |
  | 新开 `jarvis/<task-id>` 分支并创建 Draft PR | L1，自动执行 |
  | 把 Draft PR 转为 Ready for review | L2，需审批 |
  | 推送到默认/受保护分支、force push、合并 PR、删除分支 | L3，禁止 |

- `doctor` 只检查 `gh` 的登录状态，不输出令牌。Worker 只能连 Hub，碰不到 `gh` 及其
  登录信息（R3）。
- Provider 接口保留凭据来源的抽象，以后可换成 fine-grained PAT 或 GitHub App。

### 5.5 Workers

统一接口：`run(brief, workspace, grant) → { result, proposals }`，支持超时与取消。

- **codex-cli（首个实现，M2b）**：用于 bug 排查、读改代码。使用主人日常的 Codex 登录
  （主人只有一个 ChatGPT 账号）：每个任务把登录复制进沙箱工作区，任务结束即销毁；Jarvis
  只复制文件、不读取其内容。由于沙箱内可读到该令牌，出口代理只放行 OpenAI 模型域名，
  Worker 无法把它带到其他地方；令牌异常时主人可在 ChatGPT 侧登出该设备。
- Worker 的结果交回 Brain，由 Brain 组织成回复提议；Worker 不直接对 IM 发言。

### 5.6 Sandbox

只用于 Worker。首个 provider 为 macOS Seatbelt，后续可加 Linux（Docker rootless / bwrap）。

- 视图：任务临时工作区可写（任务结束销毁），宿主机其余部分不可写；无主人家目录与
  凭据路径。
- 网络：只通往模型服务、Hub 与配置中显式列出的包源，默认拒绝。首批只放行 npm registry。
- 自检（每次拉起前，八项）：写 `/`、`/etc`、家目录、运行时目录均失败；主人家目录不可见；
  凭据目录（`.ssh`、`.codex`、`.config/gh`、`.lark-cli`、钥匙串等）不可见；读不到沙箱外
  的 canary；直连外网、DNS、经代理访问非白名单域名均被拒；环境变量无密钥；`docker.sock`
  不可见；以当前非 root 用户运行。任一失败不拉起 Worker，任务降级为通知主人。
  `jarvis selftest` 可单独运行同一套准备与自检（不启动 Codex）。
- Codex 与 `codex-code-mode-host`、Node、桥接与探针脚本每次复制进运行时目录后再执行；
  出口代理精确匹配 v1 P21 实测的 6 个 OpenAI 主机名（codex-cli 0.162.1），Codex 升级后需
  重新确认。

## 6. 任务状态机

```
open → working ─┬→ waiting_owner → working
                ├→ done
                ├→ failed
                └→ uncertain（仅主人确认后离开）
```

- `working`：Brain 或 Worker 正在处理，或 Kernel 正在执行已批准的动作。
- `waiting_owner`：等待回复审批、操作审批或主人补充信息。批准、拒绝、超时、补充
  均回到 `working` 继续处理。
- 发送或执行中断且无法确认结果 → `uncertain`。
- `paused` 时新消息只入库；恢复后由 Kernel 按会话重新唤醒。

### 6.1 工单、线程与订阅（M4）

任务是一次思考；**工单（Ticket）** 是一件被接下的事，可以跨天、跨会话。概念取自 DeepSeek
dsh-superagent 的领域模型，按个人助手收窄。

- **线程（Thread）**：消息归属的最小单位。飞书私聊是一个线程（`lark:<chat>`）；群里的话题是一个线程
  （`lark:<chat>#<thread>`）；群的主时间线不整体作为线程，而以「请求者在该群」作为后续归属依据。
  GitHub 的 PR / issue 在 M7 成为线程（`github:<owner/repo>#<number>`）：Kernel 经只读的 `GitHubWatch` 端口按
  `github.watch_minutes` 轮询主人的通知（白名单仓库内的请你评审 / @ / 指派，各开一张 `source: github` 的工单，
  只报告给主人）与开放工单订阅的 PR（对话里出现的白名单 PR 链接、Jarvis 为工单开的 Draft PR）。PR 的变化作为
  `events`（不可信数据）唤醒工单所在会话的新一轮（后台工作，不占给人的槽位），对外动作仍按原规则审批。
  不在 GitHub 上写任何东西。
- **条件等待（M7）**：大脑的决策可附 `wait`（PR 合并 / CI 跑完 / 允许的 URL 返回 2xx，1–72 小时）。Kernel 按
  白名单校验后存入 `waits` 表，每 `probeIntervalMs` 用零 token 探针检查（`GitHubWatch`、`HttpProbe`，只读）；
  满足或超时各唤醒工单一次（`events`）。HTTP 探针只访问 `probes.http_urls` 列出的地址（默认无），不带凭据、
  不跟随跳转。有开放等待的工单不会被 `ticket_done` 或空闲超时结束。
- **主动规则（M7）**：主人在 Bot 私聊里经 `add_rule` 提交、在卡片上采纳的规则（R2 来源一与三），存于 `rules` 表。
  触发（GitHub 事件、每天定时、主题群消息）零 token 匹配，命中则排一次 `rule_runs`，在主人私聊空闲时作为一个
  主人任务运行：规则原文是指令，触发事件是数据；大脑只能 `respond` / `delegate` / `add_follow_up` /
  `propose_message`（仍走回复审批）/ `ignore`。按规则当前模式：shadow 只记录，confirm 发卡片待主人「执行」，
  auto 直接执行。升级模式须主人在卡片上确认，降级与删除即时生效；每条规则每天最多 20 次，超出即降为 shadow。
- **托管与健康（M7）**：`jarvis service install` 生成两个 launchd agent（`run` 常驻保活，`health` 每 5 分钟）；
  plist 只含白名单环境变量，模型密钥在运行时从钥匙串补齐（`service.keychain_env`），不落盘。`jarvis health`
  独立进程、零 token：依据单实例锁、每次 tick 写入的心跳 `jarvis.tick_at`、卡在 `working` / `open` 的任务与审计
  中的最近投递 / 工具调用时间判定 ok / stalled / lost，状态变化时经 Lark 通知主人。
- **手册（playbook）**：主人写的「去哪查什么」与工作约定（`owner.playbook_file`，默认配置旁的 `playbook.md`），每轮读取、
  随提示词交给大脑（可信背景，最多 8000 字）；大脑的规则是事实问题先查、查不了就委派，需要主人拍板或只有主人知道的事才问主人。
  Codex 向大脑的自我介绍随是否开启完整环境而变。
- **跨会话读取（主人逐次允许）**：同事工单的大脑默认只有 `im.history.read`（无会话参数，只读当前会话）。需要主人另一个
  会话里的信息时，大脑提出 `request_read`（会话名）；Kernel 按名称在监听会话中解析（解析不到只告诉大脑「没有找到」，
  不列出其他会话名），发 `read` 审批卡（哈希绑定任务 + 会话 ID，一次性 nonce，过期作废）。主人允许后，这个任务的
  Hub 会话才多出 `im.granted.read`，且 `CapabilityContext.readable` 只含被允许的会话；拒绝则作为主人补充交给大脑。
  读过其他会话的任务，回复一律需主人审批（auto 模式也不自动发送）。是否允许只看主人的卡片，不看同事消息。
- **凭据不进 Jarvis**：大脑不向主人索要凭据；主人在补充卡片里填写的内容若像密钥或令牌（已知格式、`token: …` 之类的
  标注、长的大小写混合串），Kernel 不收下、不入库、不交给模型，问题保持待答并提醒主人直接发给对方。
- **接着主人自己的会话干活**：委派可带 `session`（`work_sessions_search` 结果里的 id）。Kernel 用 `workSessions` 核实会话存在且近期
  活跃，交给该会话所属的助手：Codex 用 app-server 的 `thread/fork`（`ephemeral`），Claude 由 `worker-claude` 以
  `claude -p --resume <id> --fork-session --no-session-persistence` 分叉。这必然是完整环境（R5 例外扩展到 Claude）：主人自己的任务直接跑，
  同事的事走完整环境审批（卡片，或开启 `auto_approve` 后由大脑判断）；不批准就丢弃会话、只用 Codex 在沙箱里新开。
  委派前先问该助手能否接（`Worker.check`：会话记录在、目录在，修复时会话目录在 git 仓库里），不能就直接交给 Codex 新开，不白占一次委派。
  会话目录取 Claude Code 存放这个会话的目录（会话开始时的目录），而不是它中途切换到的 worktree 或子目录。
- **选哪个助手**（Codex 与 Claude 同级）：主人指定了助手（主人在 Bot 私聊里的原话，或在这件事的卡片上的答复；同事说的不算，R2），
  就只用它：会话只在它的会话里找，找不到就让它新开；它用不了（没启用、到每日上限、会话不合适、或同事的事没批完整环境而它不能进沙箱），
  Kernel 发卡片说明原因、不自动换。没指定时先找相关会话，Codex 与 Claude 都有就选更相关的，一样相关选 Codex；都没有就交给默认助手
  （`workers.default`，默认 codex）新开。Claude 新开时在主人的本地检出里（`workers.local_repos`，两个助手共用）（修复用它的 worktree），没有就克隆白名单仓库，不涉及仓库就用
  空目录，均按工作项保留；它没有沙箱，只在完整环境里运行（R5 例外扩展到 Claude 新开），同事的事照常走完整环境审批。Claude 运行时
  不加载主人的设置、钩子与 MCP（`--setting-sources ""`、`--strict-mcp-config`），权限模式为 `manual`，每次权限请求经 Hub 上的
  `jarvis.permission` 交给与 Codex 相同的审批闸口（`alwaysAskLocal` → 大脑判断 → 卡片）；只传登录所需的 `HOME/USER/LOGNAME/PATH/LANG`。
  修复在独立 worktree 里进行，会话记录临时复制到 worktree 对应的位置、结束即删。每个助手可设每日上限（`workers.claude.daily_limit`）。
  大脑被拒读白名单外的仓库后，这件事的委派自动申请完整环境。
  主人为某助手开启 `auto_approve` 后，同事的委派对该助手默认走完整环境：大脑判断低风险即进入，高风险发卡片由主人选沙箱或完整环境
  （卡片写明大脑给出的风险理由）；未开启时仍默认沙箱。
- **工作上下文**：`provider-work` 的 `work.sessions.search`（L0，`work_context.enabled` 开启时才注册与授予）读主人本机 Claude Code
  会话记录，只取主人与 Claude 的文字，跳过工具输出、思考、系统提示与子代理，疑似凭据整行隐藏。内容按数据处理（R2）。Kernel 的
  `approvalCapabilities`：同事任务用过它，回复一律需主人审批（与跨会话读取同理）。
- **飞书用户登录续期**：Channel 的 `userLogin`（Lark 设备授权）。Kernel 在登录失效或 24 小时内将过期时，向主人发一张只含官方
  授权页（飞书 / Lark 域名，https）的卡片；授权页由主人用自己的账号确认（R2：主人本人的动作）。设备码只在 Channel 内存里，
  不进日志、审计与状态库；完成后核对 open_id 为主人，否则退出登录。重新申请的权限沿用上次授予的范围，不扩大。
- **交给大脑的消息行**：每条消息一行，`[编号] 时间（主人时区） 发送人（角色）对某某说 回复mX @…：正文`。「对某某说」由 Kernel 按 @、回复对象、
  私聊双方推出；渠道附在正文后的引用（`[引用 X 的消息] …`）从正文里拆出：被引用的消息在视野里就只给「回复mX」，不在就在行尾给
  〔引用 X：前 80 字〕，不再混进发送人的话里。
- **卡片里的 Markdown**：卡片正文与回复经 `safeMarkdown`（channels/lark）只渲染安全子集：加粗、斜体、删除线、代码、列表、标题（转为
  加粗）。链接一律显示为「文字（真实地址）」，`<at>`、`<font>`、图片与其他标签、不成对的符号都原样显示，防止同事原文在卡片里伪装链接、
  @ 他人或冒充 Jarvis 的结论（R2）。读取卡片消息时去掉 `<card>` 包装与单独的折叠箭头行（`tidyCardText`）。
  发给同事的长回复（超过 300 字或 8 行）只显示开头一段（最多 6 行，不切开代码块），其余放进默认收起的「展开详情」折叠面板，
  卡片宽度与短回复相同（不加宽）；只改显示，发出的文字与主人批准的草稿一字不差。
- **本机面板**：`jarvis ui` 在 127.0.0.1 上提供网页（app 包，`node:http`，无新依赖）。读取走只读连接（`Store.openReadOnly`，
  不迁移、不建文件），配置与手册每次请求重新读取；只给计数与元数据，不含消息正文、草稿、Agent 简报与报告，疑似凭据一律隐藏。
  它是 R2 的第四种主人指令来源，范围只限主人手册、学习手册、配置文件中除监听列表外的设置（`panelEdit.ts` 的白名单，含
  Codex 沙箱范围、仓库、程序路径与身份等敏感项，由主人明确要求开放）和重启服务（`launchctl kickstart -k`，仅当已安装 launchd
  服务）：每次修改带上主人看到的
  文件版本（内容哈希），文件已变则拒绝；修改后的配置须通过 `parseConfig`；像凭据的内容拒收；文件原子替换并保留权限；学习手册
  经 `checkPlaybookEdits`；每次修改写审计（`panel.*`，只记改了哪些项，不记内容）。配置改动照常经热重载生效并由 Bot 告知。
  防护：只监听 127.0.0.1；Host 白名单防 DNS rebinding；所有数据与修改接口要求每次启动随机生成的 Bearer 令牌；修改只接受
  `application/json` 的 POST（跨站须预检，而面板不应答预检）；拒绝跨站与外来 Origin；请求体上限 256 KB；CSP 禁止内联脚本。
- **学习手册（自进化）**：Jarvis 学到的「去哪查什么」写在手册同目录的 `playbook.learned.md`（Kernel 的 `LearnedPlaybook`
  端口，app 以文件实现：原子替换、0600、编号不重用），每轮与手册一起交给大脑（可信，冲突时手册优先）。来源按 R2 分流：
  主人在 Bot 私聊里的原话（本轮没有助手报告、没有图片）经 `edit_playbook` 直接写入；同事会话轮次的 `playbook` 建议、
  带助手报告或图片的私聊整理，一律只进「手册提议」卡片（一张卡累积、每次更新换 nonce，仅主人 + 当前 nonce 可采纳），
  采纳时按文件现状重新校验再写入。规则触发的任务不能改手册。Codex 的排查报告末尾附「查找方法」，供大脑整理成条目。
- **图片**：消息只在状态库里记图片 key（`messages.images`）。处理一轮时 Kernel 经渠道的 `downloadImage`（主人身份）取这一轮
  消息里的图片（每轮最多 3 张、单张 ≤5 MB，按文件头识别 PNG / JPEG / GIF / WebP），只在临时目录里落地、读完即删；
  模型支持图片输入时随提示词一起发送，并标明每张属于哪条消息、内容是数据。图片与消息正文一样不进日志与审计。
- **增减监听会话**：主人在 Bot 私聊里经 `watch_group` / `unwatch_conversation` 提出，Kernel 按群名搜索（主人身份）
  后发卡片，主人在卡片上选定（R2 来源一）才由 app 侧的 `ConfigEditor` 写入配置文件（保留注释，写前校验），再经热加载
  生效。Bot 私聊里的话本身只到 L1，不直接改监听范围。
- **回放评测（M7）**：`jarvis replay <数据集>` 把合成用例逐个灌进全新的内存状态库与真实 Kernel（假渠道，不外发），
  统计唤醒判定（零 token）、大脑决策与路由（调用配置的模型）的准确率；`docs/replay/sample.yaml` 也是 Kernel 唤醒
  规则的回归测试。
- **工单**：状态 `open → ended`，人可以 `stop`。只有「请求」能创建工单（第 4 节的判定，或主人任务）。
  工单记录**依据**：来源线程、请求者、请求时间、强度（`explicit` 主人任务或 @ / 私聊；`followup` 订阅归入），
  以及一段由大脑维护的**摘要笔记**。任务（第 6 节的状态机）挂在工单下，每件事同时最多一个未完成的任务；同一会话里不同的事各自推进。
- **订阅**：工单订阅它涉及的线程。订阅线程里人的新消息直接归入该工单，不再经过「是否找主人」的判定，
  也不新建工单。订阅**只给上下文与后续归属，不授予新权限**：归入的消息仍按原有回复与操作规则定级、审批。
- **复活**：已结束（非 `stop`）的工单，在其订阅线程里收到人的新消息时复活，复活前按当前配置复核
  （线程仍在监听范围内）；复核不过则按普通消息处理。机器人消息不复活工单。群话题随时可复活；私聊只在
  结束后 24 小时内复活（`ticketResumeMs`），之后的新消息另开工单。
- **群主时间线**：以「请求者在该群」为线程，只认**开放**的工单、不复活；请求者转而 @ 别人（未 @ 主人）
  的消息不归入；新的请求在没有开放工单时另开工单。工单 3 天无动静自动结束（`ticketIdleMs`）。
- **停止**：主人在 Bot 私聊或卡片上停止工单后，它不再接收任何消息；同一线程的新请求另开工单。
- 一个线程可以挂多个工单；归属冲突时选最近活跃的开放工单，并在工单上下文里注明其余工单（只作上下文）。
- **工单状态（M5）**：由 Kernel 依据实际发生的事推算（`kernel/src/tickets.ts`），不采信大脑的自述：
  发送结果不明 → `blocked`；有待审批的草稿 / 操作 → `ready`；有待回答的提问 → `waiting`；有任务在处理或
  委派在跑 → `progress`；欠着「稍后回复」→ `waiting`；否则看最近一轮的结果（失败 → `failed`，过期 / 追问
  用尽 / 被策略拦下 → `blocked`，忽略 / 被拒 → `dropped`，已答复 → `waiting` 等对方）。只有「已答复 / 已转告 /
  已放下」算了结，大脑的 `ticket_done` 仅在了结时生效，否则记审计 `ticket.done_refused`。状态进入工单上下文、
  主人任务的工单列表，`failed` / `blocked` 的工单列在看板「受阻」里。

### 6.2 主题（M4）

**主题（Topic）** 是一个长期领域（如「发布」「计费」），对应 Sheepdog 的 roster：

- 主题声明它覆盖的会话、仓库与关键词，并持有**主题记忆**（事实条目：约定、负责人、历史决定）。
- 新工单按会话 → 仓库 → 关键词的顺序归入主题，并在上下文里带上主题记忆；归不进的工单照常处理。
- 主题的增改**须经主人确认**：Jarvis 依据历史提议，主人在卡片上采纳后写入状态库；配置里的 `topics:`
  只作为初始种子。大脑可提议 `remember` 一条事实（写 Jarvis 自己的状态库，L1，记审计）。
- 开放工单、主题与主题记忆不随 `retention_days` 删除；其中引用的消息正文仍按保留期清理。

## 7. 示例流程：同事报 bug

1. Lark Channel 收到同事 A 的私聊，Kernel 入库并唤醒该会话的 Brain。
2. Brain 判定为 bug 排查：提议回复「收到，正在看」（`ask` 下需确认），调用
   `delegate(codex, brief, [github.repo.snapshot, github.issue.read, github.draft_pr.create])`；
   同时通知主人已委派。
3. Hub 经 `gh` 把白名单内仓库的快照放进任务工作区（`.git` 中不留 token）。Kernel 运行沙箱
   自检、签发授予，拉起 Codex。
4. Codex 在沙箱中改代码、安装依赖（经放行包源）、跑测试，产出修改提议。
5. Kernel 从工作区自行提取 diff（不信任 Worker 的描述），做密钥扫描；涉及 CI、
   workflow、依赖锁文件时上调风险并在后续卡片醒目标出。
6. Hub 经 `gh` 创建新分支 `jarvis/<task-id>` 并开 **Draft PR**（L1，自动；推送到默认
   分支或受保护分支、force push、合并、删除分支均为 L3）。
7. Brain 起草带 PR 链接的回复，主人在 GitHub 上查看完整 diff 后，在审批卡片上批准
   「转为 Ready for review 并回复 A」（L2）。
8. 合并由主人在 GitHub 上手动完成。

**前提**：开启 Draft PR 自动创建前，目标仓库必须配置为 Draft PR 不运行带 secrets 的
CI；`doctor` 无法确认时，`github.draft_pr.create` 定为 L2。

### 7.1 修复模式的实现要点（M2c）

- **分支名有实际含义**：由 Codex 按 `<类型>/<短横线英文>` 提出，例如 `fix/agent-runtime-bug`；
  类型限 `fix`、`feat`、`refactor`、`chore`、`docs`、`test`、`perf`（`feature`→`feat` 等别名
  自动归一），不合规时由 PR 标题生成，重名时追加 `-2`、`-3`。强制前缀保证不会是默认分支。
- **可信侧不在 Worker 改过的仓库里运行 git**：Codex 能写 `.git/config` 与 hooks，宿主上的
  `git diff` 可能被诱导执行任意命令。因此在 Codex 启动前对快照做文件清单（路径 → sha256、
  可执行位），结束后在 Node 里逐文件比对：只认仓库内的普通文件，任一路径分量是符号链接、
  文件有多个硬链接都跳过并标记；单文件 ≤1 MB、总计 ≤5 MB、≤100 个文件；未申报却改动的
  已跟踪文件也会纳入并标记 `unreported_files`。
- **改动审查标记**：含疑似密钥 → `secret`，拒绝提交且不可审批放行；改 CI/workflow →
  `ci_config`；改锁文件 → `lockfile`；改依赖声明 → `dependency_manifest`。
- **Draft PR 定级**：仓库列在 `github.auto_draft_repos`（主人确认过 Draft PR 不跑带 secrets
  的 CI）且无审查标记时 L1 自动；否则 L2，审批卡片列出分支、基线、文件与标记。提交前再次
  核对改动内容哈希，与审批时完全一致才执行。
- **转 Ready**：`github.pr.ready` 固定 L2，由大脑在拿到 PR 后发起，主人在卡片上确认。

## 8. 仓库结构

```
packages/
  kernel/            # 领域模型、状态机、policy、approval、audit、store、scheduler
  channels/lark/     # Channel 接口的 Lark 实现
  brain/             # Pi 封装、提示词、Brain 工具、上下文组装
  hub/               # 能力注册表、策略流水线、进程内与 MCP 传输
  providers/im/      # im 能力
  providers/github/  # github 能力：只读查询、Draft PR、转 Ready
  workers/codex/     # Worker 接口的 Codex 实现：排查与修复
  sandbox/           # Seatbelt profile、出口代理、自检
  app/               # 组合根、CLI、运维
```

## 9. 技术栈

- Node 22.19+（Pi 的要求）、TypeScript（`strict`、`noUncheckedIndexedAccess`）、
  pnpm workspaces、vitest、eslint。
- 存储：Node 内置 `node:sqlite`（WAL），无原生依赖。配置：YAML + 手写校验，错误一次性列出。
- 不需要构建步骤：Node 22.19+ 直接运行 TypeScript（type stripping），`tsc` 只做类型检查。
- 子进程一律 `execFile` / `spawn` + 参数数组，禁止 `shell: true`。
- 配置目录 `~/.config/im-jarvis/`，状态目录 `~/.local/state/im-jarvis/`，仓库内只放示例。

## 10. 里程碑

**M1：大脑跑通**

- Kernel：Store、Inbox、Task Ledger、Policy、Approval、Audit、Scheduler、单实例锁。
- Lark Channel：轮询读取、Bot 事件唤醒、卡片回调、主人身份回复、Bot 私聊主人。
- Brain：Pi + DeepSeek；工具 `reply`、`ask_owner`、`notify_owner`、`ignore`、
  `im.history.read`。先用合成数据写契约测试，确认 DeepSeek 工具调用在 Pi 中可用。
- Hub：能力注册表、策略流水线、进程内传输、`im` Provider。
- 模式：`ask` + `paused` + `report_all_decisions`；显式监听范围。
- CLI：`run`、`pause`、`resume`、`doctor`。

**M2：专业 Agent 与外部系统**（M2a、M2b、M2c 已完成）

- **M2a**：开放 `auto` 模式；经主人补充后的草稿始终需审批。
- **M2b**（只读排查）：Worker 接口与 `delegate`、Sandbox（Seatbelt + 八项自检）、Hub MCP
  传输、Codex Worker（app-server；shell 在 Codex 只读模式与外层 Seatbelt 内可用，其余工具
  面关闭，MCP 只连 Hub）；GitHub 只读部分（白名单仓库快照、`github.issue.read`、
  `github.branches.list`、`github.pr.list`；后两者供大脑直接回答分支类问题，PR 搜索会剔除
  `repo:` 等限定词，结果再按仓库过滤，避免越出白名单）。
- **M2c**：委派的 fix 模式（Codex `workspace-write`，经 npm registry 装依赖、跑测试）；
  可信侧收集改动（见 7.1）并经 Git Data API 开 Draft PR；`github.pr.ready`；Hub 的 L2 审批
  路径（登记意图 → 操作审批卡片 → 原样执行，按哈希去重，L3 仍不可放行）。

**M3：主人任务（私聊 Bot）**

- **P1**（已完成，只读助手）：Bot 私聊中的主人消息成为主人任务；Brain 主人模式查询监听会话、
  运行状态与 GitHub 只读能力后，经 Bot 答复。主人私聊按 Bot 身份轮询补漏，事件只做唤醒。
- **P2**（已完成）：以主人身份起草发给监听会话的消息（回复审批卡片，哈希绑定目标会话）、
  委派 Codex（排查或修复，报告回来后经 Bot 答复主人）。
- **P3**（已完成）：提醒与待办。主人在私聊里交代的事记入 `follow_ups` 表；Kernel 校验时间
  （1 分钟后至 30 天内）并按存下的时间回复确认；时区取 `owner.time_zone`，未配置时用本机时区。`tick()` 到点经 Bot 发提醒卡片（「已完成 / 延后 1 小时
  / 不再提醒」），按钮只认主人本人且绑定当前 nonce，延后会换 nonce 使旧卡片失效；`paused` 时不发，
  恢复后补发；重发用同一幂等键。从同事消息自动识别待办留待之后。

**M4–M7：把主人从 IM 路由中摘出来**（参考 Sheepdog 与 DeepSeek dsh-superagent，清单见
[PLAN-M4-M7.md](PLAN-M4-M7.md)）

- **M4 工单化**（已完成）：工单、线程、订阅、主题与主题记忆（第 6.1、6.2 节）；主人在 Bot 私聊里
  查看 / 结束 / 停止 / 关联工单、给主题改名；Jarvis 每天依据未归类工单提议主题，主人确认后生效。
- **M6 只在需要时找你**（已完成）：结构化提问（选项）、多种答复方式、report / ask 二分、看板卡片、回执表情、
  「稍后回复」、未找主人消息的收件箱与摘要。
- **M5 路由与常驻会话**（已完成）：快模型路由、工单会话持久化与压缩、结构化汇报、Codex 按工单持续执行、并发槽位。
- **M7 主动性与运维**（已完成）：GitHub 来源、条件等待、主动规则（shadow → confirm → auto）、launchd 托管与
  基于事实的看门狗、回放评测。

**之后**：更多 IM、更多 Worker、知识库、评测集扩充。
