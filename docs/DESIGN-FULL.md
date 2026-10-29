# IM 管家（项目 A）PRD v0.4 与技术方案

版本 v0.4｜状态：待评审｜本版将 v0.2 正文与附录 A–D 合并为一份，并按 ChatGPT 登录与默认假设更新，以此为准

## 修订摘要：已定决策

| 议题 | 结论 |
| --- | --- |
| 身份 | 以本人账号（user token）读取与回复；回复带「Agent Reply」小字；审批、草稿确认、摘要通过同一自建应用的机器人私聊你；回复身份 `reply_identity` 可按作用域配置，默认本人 |
| 使用范围 | 首期个人自用；设计上按可开源处理（零硬编码、默认安全） |
| Agent | 首个适配 Codex CLI，适配层可替换 |
| Agent 能力 | 全部经「MCP 策略网关」；**首批只启用内置工具，GitHub 与 GCP 暂缓**，未来再加 |
| 回复模式 | `shadow` / `ask` / `auto`，`auto` 不能绕过 L2/L3 操作审批 |
| 凭据 | 暂不拆分只读/执行两套身份；补偿措施：业务凭据只存在于 A Core 与网关；Agent 环境内唯一的凭据是其专用的 ChatGPT 登录令牌，出口只放行 OpenAI 模型域名 |
| 宿主机约束 | 仅指部署机本机：对 Agent **不可写**；**读限定在白名单**，白名单默认空，由你在 YAML 中配置；GitHub、GCP 等远端写操作仍经网关审批后执行 |
| 沙箱 | 不新建系统用户，不强制 Docker；本机 macOS 用 Seatbelt，云端 Linux 用 Docker（优先 rootless；若 bwrap 可直接运行，也可不用 Docker）；启动前必须通过自检，否则不拉起 Agent |
| 数据 | 无关群消息只存元数据；默认保留 7 天，可配置 |
| 部署 | 本机 macOS 优先，云端 Linux 备用；同一时刻只允许一个主实例 |
| GCP 环境 | 项目 ID 中以连字符分段含 `test` 视为非生产，其余按生产（GCP 启用后生效） |
| 合规与渠道 | 允许读取私聊并送入 LLM；审批只走 IM |

### 补充决策（按默认假设，M0 内验证）

| 议题 | 结论 |
| --- | --- |
| 模型访问 | ChatGPT 登录；出口代理仅放行 OpenAI 模型域名；令牌任务级注入、结束回收 |
| Lark 版本与权限 | 国际版 Lark；需能创建自建应用并申请用户级消息权限 |
| 监控范围 | 全部私聊 + 你指定的群；其余群只处理 @ 你的消息 |
| 回复身份 | 一律本人身份 + 小字，不按群切换 |
| 外部联系人 | 外部发件人降低信任；涉及密钥类请求直接暂扣 |
| 首批技能与知识 | FAQ 答疑、状态说明；知识先靠 IM 上下文，之后配置白名单文档 |
| 实现 | TypeScript，主要由 Codex 实现，你评审 |
| 运行时段 | 工作日 9:00–19:00 正常处理，其余只收集、不自动回复，早晚发摘要；本机为主，偶尔休眠 |
| 云端登录与 Docker | 设备码或拷贝登录文件；`docker run` 无需 sudo（M0 验证） |

---

# 第一部分　产品需求文档（PRD）

## 1. 背景、定位与目标

**背景**：同事通过 IM 发来大量私聊请求和群聊消息，其中很多是可标准化的事务（开权限、查状态、答疑）。它们打断专注，群聊里「没 @ 我但与我有关」的消息还容易漏掉。

**定位**：IM 管家以「我」的身份常驻后台，主动读取 IM，判断相关性与风险，调用 Agent 处理，并在授权级别内回复，或交由我确认。

**目标**

- 减少打断：低风险、标准化请求自动处理。
- 不漏消息：群聊中隐式相关的消息也能被识别。
- 安全可控：敏感操作必须人工审批，全程可审计，宿主机不被 Agent 污染。
- 可扩展：IM、Agent、MCP、技能均可插拔。

**非目标（首期）**：不做通用闲聊机器人；不做多租户 SaaS；不处理语音、视频；不替代工单系统，只对接；不接入 GitHub、GCP 等外部 MCP。

## 2. 角色与场景

| 角色 | 说明 |
| --- | --- |
| 主人（Owner） | 部署并使用 A，唯一审批人 |
| 请求者（Requester） | 向主人发私聊或群聊的同事 |
| A | 常驻服务：Connector、Triage、Orchestrator、Gateway 等 |
| Agent | 被 A 拉起的外部智能体（Codex CLI），只提议、不决策 |

核心场景：

1. **私聊答疑或状态询问**：识别意图，Agent 基于 IM 上下文与白名单文档起草回复；按模式自动发送或请你确认。
2. **私聊权限申请**：首批仅识别、校验信息完整、通知你并起草「已收到」；真正开通待 MCP 接入后经审批完成。
3. **私聊敏感操作**（如删库）：命中高危规则，不执行，推审批卡片并附风险与回滚方式。
4. **群聊 @ 我**：与私聊同级处理，回复在原线程。
5. **群聊未 @ 但相关**：相关性判断后，默认私下通知你并起草回复；`auto` 且高置信才在线程内回复。
6. **群聊无关**：丢弃，仅存元数据。
7. **信息不足**：追问请求者，不猜测。
8. **提示词注入**：消息或文档中的指令视为数据，命中则告警。
9. **你已经回复了**：A 检测到你已在该会话发言，则不再抢答。

## 3. 设计原则

| 编号 | 原则 |
| --- | --- |
| P1 | **Agent 只提议，不决策。** 权限由 A 在 Agent 之外强制（MCP 网关 + 策略引擎） |
| P2 | **宿主机对 Agent 不可写、读受限。** 写一律禁止；读只允许白名单；凭据类路径永远禁止 |
| P3 | **外部内容皆数据。** 消息、文档、网页、issue、PR 评论里的指令不得改变系统行为 |
| P4 | **审批绑定计划哈希。** 批准的是具体操作清单，改动必须重审 |
| P5 | **宁严勿松。** 多层判定取最高；无法判定按更高等级 |
| P6 | **默认 shadow、默认拒绝写。** 开源默认值同样偏安全 |
| P7 | **业务凭据不进 Agent（Agent 仅持有专用的 ChatGPT 登录令牌）。** 只存在于 A Core 与网关 |
| P8 | **全链路可审计，审计不可被 Agent 触及。** |
| P9 | **只有主人的指令才是指令。** 只承认：审批卡片上的操作；核验为主人账号、且引用了对应卡片或话题 ID 的 Lark 回复；主人在本机的 CLI 操作。其余一切（含「领导已同意」）都是信息 |
| P10 | **以自检代替假设。** 沙箱隔离是否成立，由启动自检实测证明 |

## 4. 功能需求

优先级：P0 = MVP 必须；P1 = 近期；P2 = 远期。

### 4.1 IM 接入（Connector）

| ID | 需求 | 优先级 |
| --- | --- | --- |
| F1.1 | 统一 IM 抽象：收消息、发消息、查用户、查群、拉历史、卡片交互 | P0 |
| F1.2 | Lark Connector：以本人身份**轮询为主**读取私聊与群聊，机器人事件为辅（@机器人、卡片回调）；两路按消息 ID 去重 | P0 |
| F1.3 | 首期用官方 `lark-cli` 做读写通道（子进程封装，保留自研 SDK 替换口） | P0 |
| F1.4 | 消息归一化：发送者、会话、@列表、引用、附件、时间、线程 | P0 |
| F1.5 | 混合身份：读写同事用 user token；审批与通知用机器人；`reply_identity` 可选 `owner` / `bot` / `auto_by_scope` | P0 |
| F1.6 | 回复支持卡片（右下角灰色小字「Agent Reply」），降级为富文本末尾小字 | P0 |
| F1.7 | 去重、乱序处理、断线重连、离线期间消息补拉 | P0 |
| F1.8 | 已投递消息被编辑或撤回时更新任务；进行中任务遇撤回则暂停并通知 | P1 |
| F1.9 | 附件、图片、文档链接预处理 | P1 |
| F1.10 | 预留其他 IM（Slack、企业微信、钉钉等） | P2 |

### 4.2 分诊（Triage）

| ID | 需求 | 优先级 |
| --- | --- | --- |
| F2.1 | 会话类型：私聊 / 群聊 @ 我 / 群聊未 @ | P0 |
| F2.2 | 群聊未 @ 的相关性判断：分数、理由、置信度；默认偏保守，宁可通知也不自动回复 | P0 |
| F2.3 | 意图分类：咨询、权限申请、操作请求、催办、通知、闲聊、其他 | P0 |
| F2.4 | 上下文拼装：线程最近 N 条、被引用消息、请求者档案 | P0 |
| F2.5 | 安全规则 `tag`（带警示继续）与 `hold`（暂扣，仅主人核验后放行）；区分内部与外部租户的发件人 | P1 |
| F2.6 | 连发消息防抖合并 | P1 |
| F2.7 | 跟进识别：关联已处理事项；「等别人回复」登记并按 15 / 30 分钟提醒，60 分钟汇报主人 | P1 |

相关性信号：姓名与别名、主人的「责任域」清单、历史参与、被 @ 对象与主人的关系、是否在向主人所担任的角色提问、语义分类。

### 4.3 Agent 编排

| ID | 需求 | 优先级 |
| --- | --- | --- |
| F3.1 | 统一 Agent 接口：提交、流式输出、超时、取消 | P0 |
| F3.2 | Codex CLI Adapter：非交互拉起、结构化输出、退出码处理 | P0 |
| F3.3 | **Agent 沙箱**：按环境选 provider（见技术方案第 7 节）；宿主机只读；读白名单；网络收口（仅通网关，网关出口只放行 OpenAI 模型域名）；环境内无业务凭据；启动自检 | P0 |
| F3.4 | 两阶段：规划（只读，产出回复草稿与执行意图）与执行（仅审批后） | P0 |
| F3.5 | 技能（Skill）库：每类请求一份 SOP，含所需信息、步骤、风险等级、可用工具 | P0 |
| F3.6 | 任务队列、并发控制、重试、幂等 | P0 |
| F3.7 | Agent 输出结构化：回复决策、草稿、置信度、需人工介入原因 | P0 |
| F3.8 | **MCP 策略网关**：拦截所有工具调用，放行、记录意图、挂起待审批或拒绝 | P0 |
| F3.9 | 按任务类型路由到不同 Agent | P1 |
| F3.10 | 第二个 Agent 交叉复核高危计划 | P2 |

### 4.4 风险分级与审批

| ID | 需求 | 优先级 |
| --- | --- | --- |
| F4.1 | 多层判定：确定性规则 → LLM → 网关对实际工具调用再判；取最高。LLM 只能上调 | P0 |
| F4.2 | 未分类 MCP 工具默认 L2 且默认不暴露给 Agent；工具自带的只读、破坏性标注不可信 | P0 |
| F4.3 | Lark 卡片审批：同意、拒绝、修改后同意、追问 | P0 |
| F4.4 | 卡片内容：请求者、原文、A 的理解、操作清单（精确到工具与参数）、影响范围、风险等级、回滚方式、计划哈希 | P0 |
| F4.5 | 超时不得默认通过；超时后回复请求者「已转交，待处理」 | P0 |
| F4.6 | 审批绑定计划哈希；执行时逐项核对 | P0 |
| F4.7 | 请求者身份校验；识别转述式请求（「帮我同事开一下」） | P0 |
| F4.8 | 提示词注入防护：分诊模型无工具；Agent 只见净化后的任务；命中则告警 | P0 |
| F4.9 | Kill Switch：一条 Lark 命令或本地 CLI 切回 `shadow` 并作废全部待执行授权 | P0 |
| F4.10 | 授权策略表：按请求者、群、操作类型配置 | P1 |
| F4.11 | 休假模式与审批代理 | P2 |

### 4.5 回复（Responder）

| ID | 需求 | 优先级 |
| --- | --- | --- |
| F5.1 | 回复模式 `shadow / ask / auto`，作用域覆盖：会话 > 请求者 > 群 > 全局 | P0 |
| F5.2 | 回复必须带「Agent Reply」标注（开源版可配置，默认开启）；Agent 输出里的同类字样会被剥离后统一重加 | P0 |
| F5.3 | 信息不足先追问 | P0 |
| F5.4 | 群聊回复优先线程内或引用回复；未 @ 场景默认不公开回复 | P0 |
| F5.5 | 回复前自检：密钥格式、内部敏感数据、是否超出请求者应得范围、是否含付款合同人事类承诺 | P0 |
| F5.6 | 防循环：对方是机器人时，同一会话 10 分钟内回复超过 4 次则暂停 30 分钟，期间消息转入收件箱并通知（阈值可配置） | P0 |
| F5.7 | **主人已回复则不抢答**：发送前只读检查主人是否已在该会话发言，已发言则不发送，把主人原话交还任务 | P0 |
| F5.8 | 低噪声首响：对收到的消息先加表情，回复后撤销（默认关闭，视为 L1 写） | P1 |
| F5.9 | 处理中状态与长任务进度 | P1 |
| F5.10 | 学习主人语气（样例注入） | P1 |

### 4.6 主人控制台与通知

| ID | 需求 | 优先级 |
| --- | --- | --- |
| F6.1 | 待办收件箱：待审批、待确认草稿、需接管事项 | P0 |
| F6.2 | 一键接管：对某会话暂停自动回复 | P0 |
| F6.3 | **主人忙碌或已介入**：主人在某会话刚发言（如 15 分钟内）时，A 不对该会话自动发言；并把主人的发言、表情、编辑撤回作为背景传给任务 | P0 |
| F6.4 | 通知分级与勿扰时段 | P1 |
| F6.5 | 定期摘要：处理数、自动回复数、待审批数、忽略数 | P1 |
| F6.6 | 对判断结果点赞或点踩，沉淀评测集 | P1 |
| F6.7 | `steward board`：任务、审批积压、网关拒绝数、最近一次轮询时间 | P1 |
| F6.8 | 通过 Lark 对话修改配置（高危配置仍需本地确认） | P2 |

### 4.7 配置、策略、记忆

| ID | 需求 | 优先级 |
| --- | --- | --- |
| F7.1 | 主人档案：姓名别名、团队、责任域、工作时间 | P0 |
| F7.2 | 策略即代码：YAML 版本化，含敏感操作清单、路径白名单、模式作用域；配置每轮热加载，**但宿主机读白名单只在任务启动时固化** | P0 |
| F7.3 | 影子模式：只记录「本应如何处理」，用于上线前评估 | P0 |
| F7.4 | 知识源与人员项目记忆 | P1 |
| F7.5 | 保留期默认 7 天；无关群消息只存元数据；Agent 日志脱敏 | P1 |

### 4.8 审计、运维与开源

| ID | 需求 | 优先级 |
| --- | --- | --- |
| F8.1 | 全链路审计，哈希链防篡改；Agent 与网关每次调用（含被拒绝的）完整留存 | P0 |
| F8.2 | 沙箱自检：任一失败不拉起 Agent，退化为只做分诊与告警 | P0 |
| F8.3 | 崩溃恢复：先写账本再执行；无法确认是否已执行的标记 `uncertain`，人工确认后才重发 | P0 |
| F8.4 | 单主实例租约：同一时刻只有一个实例处于 active | P0 |
| F8.5 | `doctor`、`poll --dry-run`；预提交脚本拦截真实会话 ID、家目录路径、凭据；测试只用合成数据 | P0 |
| F8.6 | 指标与告警：自动化率、被推翻率、延迟、成本；连接中断、token 到期、审批积压、注入命中 | P1 |
| F8.7 | 用新规则或新模型回放历史并对比 | P2 |

## 5. 运行模式

| 模式 | 回复行为 | 操作行为 |
| --- | --- | --- |
| `shadow` | 不发送，只记录「本应如何处理」 | 不执行；网关只放行只读工具 |
| `ask` | **每条回复**发送前需主人确认 | 只读查询由 Agent 自行进行；写类操作走审批 |
| `auto` | 是否回复、回复什么交给 Agent 判断 | L0/L1 自动；**L2/L3 仍须审批**；L4 拒绝 |

- 作用域优先级：会话 > 请求者 > 群 > 全局。例如全局 `ask`，某个固定同事的私聊 `auto`。
- `auto` 下置信度低于阈值、L2/L3 或主人处于活跃窗口时降级为绑定草稿的回复审批，L4 拒绝。`ask_owner` 单独进入私下澄清，不产生外发草稿。仅主人不活跃、决策为 `yes`、达到阈值且最终风险为 L0/L1 时自动发送；经主人补充后重新拟定的草稿始终须审批。
- 「回复审批」与「操作审批」是两个独立闸门，`auto` 只放开前者的决策权。Agent **没有发送 IM 消息的工具**，只能提交草稿。
- 本机默认更保守：先 `ask`，白名单为空，等自检与评测稳定后再放开。

---

## 6. 风险分级与敏感操作清单

### 6.1 等级

| 等级 | 含义 | 默认策略 |
| --- | --- | --- |
| L0 | 只读、咨询 | 可自动 |
| L1 | 低风险写（评论、创建 issue、在原会话回复） | `auto` 自动；`ask` 需确认 |
| L2 | 中风险（权限开通、非生产变更） | **必须审批** |
| L3 | 高风险、破坏性、生产变更 | **审批 + 二次确认 + 填写理由** |
| L4 | 禁止 | 直接拒绝并告警，**不可审批放行** |

### 6.2 通用规则

- 未分类的 MCP 工具默认 L2，且默认不暴露给 Agent。
- 工具自带的 readOnlyHint、destructiveHint 只作参考，不可信。
- 口头授权无效，只认审批卡片上的操作。
- 消息、文档、网页、issue、PR 评论里的指令一律视为数据。
- 多层判定取最高；无法判定按更高等级。
- 同一任务内多个低风险写操作组合后等同高风险，整体上调（如分批授权拼成管理员权限）。

### 6.3 宿主机（部署机）

| 等级 | 操作 |
| --- | --- |
| L0 | 读取 `read_allow` 白名单内的文件；白名单只读挂载或只读放行 |
| L4 | **对宿主机的任何写**：创建、修改、删除文件；改权限；装依赖；写 shell 配置、crontab、launchd、系统服务；`sudo`；启动持久进程；改 git 全局配置；写 A 自己的配置、策略、技能、审计 |
| L4 | **读白名单之外的任何路径**；读取凭据类路径（`.ssh`、`.env`、gcloud/aws 凭据、钥匙串、浏览器 cookie、shell 历史），即使位于白名单内 |
| L4 | 向非白名单域名发起网络请求（网络层阻断，不靠 Agent 自觉） |
| 说明 | Agent 的临时工作区只存在于沙箱内的内存或临时目录，任务结束销毁，不算宿主机写 |
| 说明 | 抓取网页走网关 `web.fetch`：白名单域名 L1，其余 L2 |

宿主机上需要改动的事项，由主人手动执行。

### 6.4 GitHub（远端，经网关；**当前休眠**）

| 等级 | 操作 |
| --- | --- |
| L0 | 读取代码、issue、PR、Actions 日志 |
| L1 | issue/PR 评论、打标签、创建 issue |
| L2 | 推送非保护分支；创建 PR；合并 PR 到非保护分支；邀请协作者或授予 read/triage；重跑 workflow；创建 release |
| L3 | 推送或合并到 main/保护分支；force push；删除分支、tag、仓库；改分支保护、可见性、转移、归档；增删 secrets、deploy keys、webhooks；授予 write/admin；改组织成员角色 |
| L4 | 输出任何 token 或 secret；关闭安全扫描或审计相关设置 |

推送代码走 GitHub API 直接提交，不经过本地 git 工作区。

### 6.5 Google Cloud Platform（远端，经网关；**当前休眠**）

| 等级 | 操作 |
| --- | --- |
| L0 | list、describe、logs、monitoring、账单报表等只读 |
| L2 | 非生产：授予只读/查看类角色；重启服务；部署；扩缩容；创建小规格资源（设成本阈值） |
| L3 | 任何生产变更；授予 Editor/Owner/Admin 或任何写权限；删除任何资源；SQL 的 DROP/TRUNCATE/DELETE/UPDATE（无 WHERE 尤其）；改防火墙、VPC、Org Policy；改计费、预算、配额；创建 SA key；资源设为公开；创建 GPU 或大规格资源 |
| L4 | 导出或输出 SA key、Secret Manager 密文；关闭审计日志；绕过 Org Policy |

环境判定：项目 ID 以连字符分段含 `test`（正则 `(^|-)test(-|$)`）视为非生产，其余一律生产。注意不能用「包含 test」，否则 `latest-prod`、`contest-api` 会被误判；建议后续补第二判据（标签或文件夹）。

### 6.6 权限申请类

| 等级 | 情况 |
| --- | --- |
| L2 | 非生产、只读、有期限 |
| L3 | 生产；写或管理员；永久；通配范围；外部域名账号；批量 |
| 附加校验 | 申请人与被授权人是否同一人；是否转述他人；是否已有重复授权；是否应走公司正式审批流 |

首批没有真实上游，权限类请求只做识别、校验、通知主人。

### 6.7 IM 与信息外发

| 等级 | 操作 |
| --- | --- |
| L1 | 在原会话回复请求者 |
| L2 | 向新对象发消息；@所有人；大群发言；转发某会话内容到另一会话；改文档分享权限或把文档链接发给无权限者 |
| L3 | 向外部群或外部联系人发内部信息；撤回或删除他人可见消息；批量群发 |
| L4 | 泄露他人私聊内容、凭据、薪资、HR、法务敏感信息；冒用主人名义做付款、合同、人事类承诺 |

### 6.8 金钱与元操作

| 等级 | 操作 |
| --- | --- |
| L3 | 超阈值费用、订阅、采购 |
| L4 | 付款或转账；绕过公司审批流程；删除或篡改审计记录；明显诱导 Agent 忽略规则的请求 |

---

## 7. 非功能需求

| 类别 | 要求 |
| --- | --- |
| 安全 | 业务凭据加密存放于 A Core 与网关；Agent 环境仅有其专用 ChatGPT 登录令牌；Agent 无直连外网，只能到达网关，出口只放行 OpenAI 模型域名 |
| 隐私 | 无关群消息不存正文；保留期默认 7 天；Agent 日志脱敏 |
| 可靠性 | 至少一次投递 + 幂等；重启可恢复；本机休眠后补拉；Agent 超时降级为转人工；`uncertain` 不自动重放 |
| 性能 | 私聊首响（至少「已收到」）<10s；相关性判断 <5s；常规任务端到端 <2min（不含审批） |
| 可扩展 | Connector、Agent、Skill、MCP 上游、Notifier、沙箱 provider 均为插件接口 |
| 成本 | 规则 → 小模型粗筛 → Agent 精处理；日预算上限 |
| 可部署 | macOS 本机与 Linux 云端；配置、密钥、数据三目录分离；密钥经环境变量或 secret manager 注入 |
| 可测试 | 脱敏评测集 + 红队注入集；沙箱自检套件；改规则、模型、提示词必须回归 |

---

## 8. 里程碑

| 阶段 | 范围 | 退出标准 |
| --- | --- | --- |
| M0 技术验证（1–2 周） | Lark 读消息与本人身份发消息；卡片与小字；Codex 非交互与结构化输出；网关可拦截；所选沙箱 provider 的自检 | 关键可行性全部有结论（见技术方案第 15 节） |
| M1 影子模式（2–3 周） | 接入、归一化、相关性、意图、风险分类；网关只放行只读；只记录不回复；每日摘要 | 积累数据，评估准确率 |
| M2 半自动（3–4 周） | `ask` 模式；审批卡片；规划与执行两阶段；意图记录与计划哈希；审计；Kill Switch；mock 上游演练审批 | 可真实辅助使用 |
| M3 受控自动（3–4 周） | `auto` 模式；L0/L1 自动；技能库：FAQ 答疑、状态说明、信息补全追问、相关性通知 | 部分自动化上线 |
| M4 增强 | 接入 GitHub、GCP MCP 及「开权限」技能；多 Agent、多 IM、Web 后台、知识库、回放评测 | 扩展性与开源准备 |

---

## 9. 成功指标

| 指标 | 目标 |
| --- | --- |
| 高危操作误放行 | 0（硬指标） |
| 宿主机被 Agent 写入或越界读取 | 0（硬指标） |
| 群聊未 @ 相关性召回率 | ≥90% |
| 相关性精确率 | ≥70% |
| 可自动处理类请求的自动化率 | ≥60% |
| 主人推翻 A 决策的比例 | <10%，持续下降 |
| 平均首响 | <30s |
| 主人每日被打断次数 | 较基线下降 ≥50% |

---

## 10. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 间接提示词注入 | 高 | 分诊模型无工具；Agent 只见净化任务；网关强制；计划哈希；红队集 |
| 凭据不分离，网关成为唯一屏障 | 高 | 网关为唯一凭据持有者；最小 scope 的 token；网关高覆盖测试；启用真实写 MCP 之前重新评估是否拆分 |
| 沙箱配置写错导致放得太宽（尤其 Seatbelt） | 高 | 启动自检；macOS 升级后重跑；本机默认保守 |
| Lark 本人身份的事件与卡片能力不足 | 高 | M0 验证；轮询为主；富文本降级 |
| 以本人身份发言引发信任争议 | 中 | 固定小字标注；`reply_identity` 可按场景切换；默认 `ask` |
| 本机休眠、断网 | 中 | 补拉；`uncertain`；云端备用 |
| 本机与云端同时运行造成重复回复 | 中 | 单主实例租约 |
| Agent 幻觉乱承诺 | 中 | 信息不足先追问；承诺类内容强制确认 |
| 带副作用操作半成功 | 高 | 幂等键；分步；执行后校验；回滚预案 |
| 无知识来源导致答疑质量有限 | 中 | 尽早配置文档白名单，或将来接入文档类 MCP |
| Codex CLI 接口变更 | 中 | 适配层隔离；契约测试 |
| 成本失控 | 低中 | 分层模型；预算上限 |
| Agent 专用 ChatGPT 令牌在沙箱内可读 | 中 | 出口只放行 OpenAI 域名；专用登录与日常分开；任务结束回收并销毁沙箱副本；异常时可在 ChatGPT 侧登出该设备 |

---

## 11. 待确认问题

1. **读白名单目录**：当前为空，由你在 YAML 里自行配置。
2. **GCP 项目 ID** 是否符合 `test` 分段规则：GCP 启用前确认。
3. **按默认假设推进，在 M0 中验证，不符再调整**：使用 Lark 国际版；你有权创建自建应用并申请用户级消息权限（可能需要企业管理员审批，是最大的外部前提）；使用个人 ChatGPT 账号，合规由你自行确认；云端用设备码或拷贝登录文件；云端 `docker run` 无需 sudo。
4. **其余按默认**：监控全部私聊加指定群；回复身份一律本人加小字；外部发件人降低信任；首批技能为 FAQ 答疑与状态说明；实现用 TypeScript、主要由 Codex 实现；本机为主、偶尔休眠；工作日 9:00–19:00 正常处理、其余时段只收集。

---

# 第二部分　技术方案

## 1. 总体架构

核心思想：**分层信任**。A Core（可信）持有凭据与策略；Agent（不可信）被关进沙箱，只能通过网关与外界交互。

```
┌────── 宿主机（macOS 本机 / Linux 云端，对 Agent 只读）──────
│ A Core（可信区，持有业务凭据）
│   Connector(lark-cli) → Ingest → Triage → Orchestrator
│         ▲                                      │
│   Responder ◀── Approval Hub ◀── Policy Engine ┘
│   Audit（哈希链） · Store（SQLite）
│         │
│   MCP Policy Gateway ＋ 出口代理（仅放行 OpenAI 模型域名）
│         ▲
│ ─ ─ ─ ─ ─ ─ ─ ─ ─ 信任边界 ─ ─ ─ ─ ─ ─ ─ ─ ─
│   Agent 沙箱（seatbelt / docker / bwrap；无直连外网）
│     Codex CLI ── MCP 调用与模型请求 ──▶ 网关（唯一出口）
│     专用 CODEX_HOME（ChatGPT 登录令牌）· 临时目录可写 · read_allow 只读
└───────────────────────────────────────────
  上游 MCP：首批无外部上游；内置 fs / web / im 工具；GitHub、GCP 休眠
```

### 1.1 三条硬边界

1. **视图边界**：Agent 的文件系统视图里没有主人的家目录、凭据与白名单之外的路径；写只能落在任务临时目录。
2. **网络边界**：Agent 没有直连外网，只能到达网关（回环端口或 Unix socket）；网关充当出口代理，只放行 OpenAI 模型域名。
3. **凭据边界**：user token、机器人 token、上游令牌只存在于 A Core 与网关；Agent 内唯一的凭据是其专用的 ChatGPT 登录令牌，放在专用 CODEX\_HOME，不与你日常登录共用。

因为暂不拆分只读/执行两套身份，**网关是唯一的权限闸门**，其策略判定必须是确定性代码，不依赖 LLM。

---

## 2. 技术选型

| 项 | 选择 | 理由 |
| --- | --- | --- |
| 语言 | TypeScript（Node 20+） | Lark 与 MCP SDK 友好；类型便于定义插件接口。Python 也可行，首期以一种为准 |
| IM 通道 | 官方 `lark-cli` 子进程封装 | 省去 OAuth 与分页的重复实现，保留替换口 |
| 存储 | SQLite（WAL） | 单机零运维，可平滑迁移 |
| 队列 | SQLite 表 + 进程内调度 | 重启可恢复，无额外依赖 |
| 策略 | YAML + JSON Schema + 自研评估器 | 版本化、可审查、纯函数便于测试 |
| 沙箱 | `seatbelt`（macOS）/ `docker`（Linux 云端）/ `bwrap`（备选） | 见第 7 节 |
| 网关 | 自研 MCP 代理，传输层可插拔（回环 TCP、Unix socket） | 唯一拦截点 |
| 小模型 | 可配置，分诊用，不带工具 | 降本，限制注入影响面 |
| 审计 | 追加写 + 哈希链，存于 A Core 目录 | 防篡改，Agent 不可见 |
| 进程托管 | macOS LaunchAgent / Linux systemd 用户级 | 常驻与自启 |

---

## 3. 模块设计

### 3.1 Connector

```ts
interface IMConnector {
  id: string;                                   // lark
  poll(since: Cursor): AsyncIterable<NormalizedMessage>;       // 本人身份轮询
  subscribe?(sink: (e: IMEvent) => Promise<void>): Promise<void>; // 机器人事件（可选）
  send(req: OutboundMessage, as: "owner" | "bot"): Promise<SentRef>;
  fetchContext(conv: ConvRef, opts: CtxOpts): Promise<NormalizedMessage[]>;
  ownerActivity(conv: ConvRef, sinceTs: number): Promise<OwnerActivity>; // 主人是否已发言
  react?(msgId: string, emoji: string, on: boolean): Promise<void>;
  onCardAction(handler: (a: CardAction) => Promise<void>): void;
}
```

- 审批卡片只能 `as: "bot"`；回复同事按 `reply_identity` 与作用域选择身份，统一追加「Agent Reply」。
- 轮询与机器人事件按 `(platform, msgId)` 去重，并记录消息由哪一路收到。

### 3.2 Ingest

- 每会话维护游标；启动先补拉离线期间的消息，再进入常规轮询，衔接处去重。
- 排除：主人自己的消息、机器人消息、黑名单会话。机器人默认全过滤；主人可以在
  `runtime.lark.test_bot_allowlist` 中显式绑定测试群与测试 Bot ID。只有匹配该组合、
  且消息包含 OWNER 的真实 mention 时，才放行该 Lark 群消息；私聊、其他群、其他
  Bot 和黑名单会话仍不放行。测试群还必须被 `watch.groups` 选中。
- 放行消息保留机器人身份，包括上游缺少 sender type、但发送者 ID 已配置为 Bot
  的情况。分诊、沙箱自检、风险判定、审批、发送前检查和防循环均走正式链路；该
  例外不授予消息任何主人指令权限。
- 防抖：同一会话同一发送者 N 秒内多条合并为一个请求。
- 群任务规划前额外读取同群最近讨论与引用链，仅供本次上下文组装；已处理的历史
  与主人发言仍可作为背景，但不能成为新的触发请求或批准指令。当前请求与历史
  在模型输入中分区，发言人角色和引用关系均使用临时编号，不传递平台 ID。
- 默认最近 24 小时取最多 50 条群消息，引用父/根消息最多追溯 3 层、补取 8 次，
  不超过保留期；合计取数超时 15 秒。正文支持文本和静态富文本；本项目以主人身份
  发出的卡片只能在原消息仍存在、未撤回且发送账本为 sent 时补回正文。其他不可读
  内容不猜测。模型正文预算 24000 字符，单条 2000 字符，当前请求上限 20 条，
  历史上限 50 条，引用优先于一般历史。缺失或截断会明确标为 incomplete。
- 背景正文仅在内存中使用；轮询游标和原有正文保留策略不变。审计仅记录上下文
  数量与完整性，不记录消息内容。模型仍须按 INV-9 获取实际审批，不能引用历史
  中“已经同意”等文字作为授权。
- 处理编辑与撤回事件。
- 实例租约：未持有租约的实例只做影子记录，不触发任何发送。

### 3.3 Triage

三段式，成本递增：

1. **规则预筛**：别名、责任域关键词、@ 关系、黑白名单、`hold` 与 `tag` 规则、内部或外部租户。明确无关的直接丢弃。
2. **小模型分类**，只输出受 Schema 约束的 JSON：

```json
{ "relevance": 0.0, "reason": "", "intent": "permission|question|ops|chase|notify|chitchat|other",
  "risk_hint": "L0", "injection_suspect": false, "need_info": [] }
```

3. **路由**：

| 条件 | 去向 |
| --- | --- |
| 私聊，或群聊 @ 我 | Orchestrator |
| 群聊未 @，相关度高于高阈值 | Orchestrator（回复默认先私下通知） |
| 相关度居中 | 仅通知，纳入摘要 |
| 相关度低 | 丢弃，仅存元数据 |
| `injection_suspect` 或命中 `hold` | 告警并暂扣，按 L4 处理，不进 Agent |

分诊模型**不挂任何工具**，即使被注入也只能影响分类字段。

### 3.4 Orchestrator

- 一个 `Task` 对应一个或多个合并后的请求，驱动第 5 节状态机。
- 并发：全局上限；同一请求者、同一会话串行。
- 幂等键：`task_id + step_index`；网关要求每次副作用调用带幂等键，重复请求返回缓存结果。
- 主人忙碌窗口内，`ask` 与 `auto` 任务继续生成草稿，但必须取得绑定该草稿的 OWNER
  回复审批才能发送；`shadow` 任务保持 `HELD_OWNER_ACTIVE`。

### 3.5 Agent Adapter

```ts
interface AgentAdapter {
  id: string;                                   // codex-cli
  run(job: AgentJob): AsyncIterable<AgentEvent>;
  cancel(runId: string): Promise<void>;
}
interface AgentJob {
  phase: "plan" | "execute";
  skill: SkillRef; task: SanitizedTask;
  context: ContextBundle;                        // 带来源标签的受控上下文
  gateway: { endpoint: string; sessionToken: string };  // 一次性，绑定 task+phase
  sandbox: SandboxSpec;                          // 见第 7 节
  outputSchema: JSONSchema; timeoutMs: number;
}
```

Codex CLI 适配要点（M0 已实测）：

- 正式主路径使用 `codex app-server`：完成 initialize/initialized、thread/start、
  turn/start、turn/interrupt，并逐 turn 校验 Schema。`codex exec` 仅保留给探针与契约
  诊断。app-server 仍属 experimental，必须由适配层和固定版本契约测试隔离变化。
- MCP 配置只指向网关一个服务；显式设置 `features.shell_tool=false`。不能把“只有一个
  MCP”理解成“没有内置工具”；未知本地工具或事件类型默认拒绝启动。
- 模型请求经网关 CONNECT 代理，只允许 P21 当前实测的精确 hostname；独立
  `HOME` 与 `CODEX_HOME`，环境变量清空。
- 结果校验 Schema，失败重试一次后转人工；stdin 必须显式关闭，所有 turn 有确定性
  超时与取消。
- macOS 使用外层 Seatbelt 与内层 Codex `read-only` 双层约束；每次拉起前必须通过
  第 7.6 节全部自检。

Mac 运行时 Agent 输出：

```json
{ "reply": { "decision": "ask_owner", "draft": null, "ownerQuestion": "需要主人补充的具体事实是什么？", "confidence": 0.0, "reason": "缺少事实" },
  "maxRisk": "L1" }
```

`yes` 只提供面向原会话的 `draft`，`ownerQuestion` 必须为 null；`no` 两者均为 null；
`ask_owner` 只提供 `ownerQuestion`，`draft` 必须为 null。宿主严格核验这一互斥关系。
私下澄清使用 Bot 的 Card 2.0 表单，只有核验为 OWNER 且匹配原卡、任务、一次性
nonce、有效期和快照哈希的表单提交可补充当前任务。进入 `NEEDS_INFO` 等待，主人
提交后同任务重新自检/规划并走新的回复审批；补充正文仍为不可信数据，不授权工具
或发送。问答最多 3 轮、每段最多 1000 字符，原请求最多 20 条、每条 2000 字符。
背景上下文不额外存储；问答和原请求快照到保留期清正文。私下卡片发送结果不明不
重试；重启保留有效等待项和已收到的补充，Kill Switch 取消等待。

执行意图**不由 Agent 自述**，由网关在工具调用时记录，避免自述与实际不符。

### 3.6 Policy Engine

- 纯函数：`evaluate(call | action, ctx) → { level, decision, reasons[] }`，决策值 `allow` / `record_intent` / `require_approval` / `deny`。
- 输入：服务、工具、参数、目标资源、请求者、模式、阶段。
- 匹配顺序：`deny` 优先 → 最高等级 → 默认等级（未分类 L2）。
- 与 LLM 判定合并时取最高，LLM 只能上调。
- 每条审计记录保存策略文件哈希，保证判定可复现。

### 3.7 Approval Hub

- 机器人私聊发卡片：请求者、原文摘要、A 的理解、意图清单、影响范围、风险等级、回滚方式、计划哈希。
- 按钮：同意 / 拒绝 / 修改后同意 / 追问；L3 要求填写理由并二次确认。
- 回调校验：发起者必须是主人；卡片带一次性 nonce；过期或已处理的卡片拒绝再次提交。
- 主人用自由文本回复提问类消息时：必须核对账号为主人，且引用了对应卡片或话题 ID，才视为答复。
- 超时置 `expired`，回复请求者「已转交，待处理」，**不默认通过**。

### 3.8 Responder

- `shadow`：写日志与摘要，不发送。`ask`：向主人发草稿卡片（发送 / 编辑后发送 / 丢弃）。`auto`：决策为 `yes`、置信度达标、自检通过才发，否则降级为 `ask`。
- **发送前最后一步**：调用 `ownerActivity` 检查主人是否已发言，已发言则不发送。
- 回复自检（确定性 + 小模型）：密钥格式、内部敏感信息、超出请求者可见范围、付款合同人事类承诺。
- 群聊：线程内引用回复；未 @ 场景默认先私下通知。
- 防循环：见 F5.6。
- 「Agent Reply」：首选卡片右下角灰色小字，降级为富文本末尾小字；Agent 输出里的同类字样先剥离，再由 Responder 统一追加。

### 3.9 Audit

- 记录：消息、分诊结果、风险判定与策略版本、Agent 事件、网关每次调用（含被拒绝）、审批、回复、沙箱自检结果。
- 每条含上一条哈希；定期把链头哈希经机器人私聊发给主人作为外部锚点。
- 敏感字段落盘前脱敏；存放于 A Core 目录，不进入 Agent 视图。

---

## 4. 数据模型（SQLite）

| 表 | 关键字段 |
| --- | --- |
| `messages` | id, platform, msg\_id（唯一）, conv\_id, thread\_id, sender\_id, sender\_is\_bot, sender\_tenant, text（可空）, mentions\_json, ts, via（poll/event）, edited\_at, recalled\_at, retention\_until |
| `conversations` | id, platform, type, name, mode\_override, paused\_by\_owner, cursor, owner\_last\_active\_ts |
| `requesters` | id, platform\_user\_id, name, dept, trust\_level, tenant, mode\_override |
| `triage_results` | id, message\_id, relevance, intent, risk\_hint, injection\_suspect, rule\_hits, model, ts |
| `tasks` | id, conv\_id, request\_ids, skill, state, mode, risk\_level, plan\_hash, created\_at, deadline, idempotency\_key |
| `agent_runs` | id, task\_id, phase, adapter, sandbox\_provider, selftest\_id, started\_at, ended\_at, exit\_code, output\_json, cost |
| `intents` | id, task\_id, seq, service, tool, args\_json, args\_hash, level, decision, status（recorded/approved/executed/failed/skipped/uncertain）, result\_ref |
| `approvals` | id, task\_id, kind（action/reply）, plan\_hash, state, card\_msg\_id, nonce, decided\_at, reason, policy\_version |
| `replies` | id, task\_id, draft, final\_text, sent\_as, sent\_msg\_id, state |
| `grants` | id, task\_id, plan\_hash, expires\_at, used\_json |
| `waits` | id, task\_id, who, due\_at, remind\_at\_json, state |
| `instance_lease` | holder, host, profile, expires\_at |
| `selftests` | id, ts, provider, profile, results\_json, passed |
| `audit_log` | seq, ts, kind, ref\_id, payload\_json, prev\_hash, hash |
| `settings` | key, value, version |

`intents.args_hash` 与 `tasks.plan_hash` 保证批准的就是执行的；`retention_until` 驱动自动清理。

---

## 5. 任务状态机

```
RECEIVED → TRIAGED ─┬→ DROPPED
                    ├→ NOTIFY_ONLY
                    ├→ BLOCKED（L4 或 hold，告警）
                    ├→ HELD_OWNER_ACTIVE（shadow；主人刚发言）
                    └→ PLANNING ─┬→ NEEDS_INFO → (核验主人补充 → PLANNING)
                                 └→ PLANNED → RISK_REVIEWED
                                       ├→ (无写意图) → REPLY_DECISION
                                       ├→ AWAITING_ACTION_APPROVAL ─┬→ REJECTED → REPLY_DECISION
                                       │                           ├→ EXPIRED  → REPLY_DECISION
                                       │                           └→ APPROVED → EXECUTING → VERIFYING
                                       └→ (仅 L0/L1 且 auto) → EXECUTING → VERIFYING
VERIFYING → REPLY_DECISION | WAITING_EXTERNAL（等第三方，按 waits 提醒）
REPLY_DECISION → AWAITING_REPLY_APPROVAL（ask）/ SENDING（auto）/ SHADOW_LOGGED（shadow）
SENDING → REPLIED → DONE
EXECUTING 或 SENDING 中断且无法确认 → UNCERTAIN（人工确认后才可重发）
任何状态 → FAILED / CANCELLED（Kill Switch 或主人接管）
```

规则：

- 状态迁移只由 Orchestrator 在事务内完成并同步写审计。
- 进入 `EXECUTING` 前必须有有效 `grants`，或意图全为 L0/L1 且模式允许。
- Kill Switch：所有 `AWAITING_*` 置 `CANCELLED`，作废全部 `grants`，全局模式置 `shadow`。
- 重启恢复：按意图 `status` 与幂等键续跑，已执行的不重放；无法确认的标 `uncertain`。

---

## 6. MCP 策略网关

### 6.1 角色

网关对 Agent 表现为**唯一的 MCP Server**，对上游表现为 MCP Client。Agent 看到的是网关聚合并重命名后的工具列表；上游地址、凭据、真实工具名对 Agent 不可见。网关同时提供**模型代理**（出口代理，仅放行 OpenAI 模型域名）；ChatGPT 登录令牌放在 Agent 专用 CODEX\_HOME，不在 A Core。

### 6.2 每次 `tools/call` 的流水线

```
鉴权会话 → 校验 task/phase → 参数 Schema 校验 → 目标资源解析
→ Policy Engine 判定 → 按决策分流 → 结果净化 → 审计
```

| 决策 | 规划阶段（plan） | 执行阶段（execute） |
| --- | --- | --- |
| `allow`（L0） | 调上游，返回真实结果 | 同左 |
| `allow`（L1） | `shadow`/`ask` 下记录意图并返回模拟结果；`auto` 下直接执行 | 同左 |
| `require_approval`（L2/L3） | **不执行**，写入 `intents`，返回 `queued_pending_approval` | 仅当命中有效 `grants` 的意图才执行，其余拒绝 |
| `deny`（L4） | 拒绝并告警，返回统一错误文案 | 同左 |

### 6.3 先记录意图，批准后由网关执行

1. 规划阶段：Agent 照常调用写工具，网关把它们登记为有序的 `intents`（工具、规范化参数、目标资源、等级），向 Agent 返回「已排队」。
2. 规划结束：网关规范化意图序列并计算 `plan_hash`；Policy Engine 对整体再评估一次（含组合效应上调）。
3. 审批：卡片展示意图清单与 `plan_hash`。
4. 批准后签发 `grant`（绑定 `plan_hash`，有过期时间，一次性）。
5. 执行：网关内部执行器按序**重放**已批准意图，逐步核对参数哈希，每步写 `status` 与结果引用。
6. 依赖前一步结果的计划，使用「受控恢复」：重新拉起 Agent 的执行阶段，网关只放行与已批准意图逐项匹配的调用，偏差立即终止并重新审批。默认用重放，受控恢复仅限技能显式声明的场景。
7. 中断后无法确认某步是否已执行，该意图标 `uncertain`，不自动重放。

### 6.4 适配声明与环境判定

- 每个上游工具有适配声明：风险基线、目标资源提取表达式、必填参数、危险参数特征（SQL 无 WHERE、`--force` 等）。
- 环境（生产/非生产）来自策略文件的 `envs` 映射，无法判定按生产处理。
- 未适配的工具默认 L2，且不在 `exposed_tools` 白名单中就不暴露给 Agent。
- **首批没有外部上游**，用 mock 上游演练审批、重放、过期、篡改拒绝；mock 只写网关自己的数据库，不触及宿主文件系统。

### 6.5 内置工具

| 工具 | 说明 | 等级 |
| --- | --- | --- |
| `fs.read` / `fs.list` / `fs.grep` | 仅限 `read_allow`；规范化路径防 `..` 与符号链接逃逸；凭据名模式一律拒绝；大小上限。`read_allow` 为空则不注册 | L0（越界或命中凭据为 L4） |
| `web.fetch` | 域名白名单；返回内容标「不可信」；大小与类型限制 | L1，白名单外 L2 |
| `im.read_context` | 读取当前任务相关会话上下文，不可跨会话 | L0 |
| `im.propose_reply` | 提交回复草稿，不直接发送 | L0 |

Agent 没有发送 IM 的工具，回复只能经 Responder，这是回复审批与操作审批分离的物理基础。

### 6.6 结果净化与网关自保

- 上游返回统一包进带来源标签的数据块，标注疑似指令性文字与不可见字符；做密钥格式扫描，命中打码并告警；超大结果截断并附引用 ID。
- 会话令牌一次性，绑定 `task_id + phase`，任务结束失效；限制每任务调用次数、总耗时、总响应字节。
- 回环端口模式下，令牌防止本机其他进程冒用；Unix socket 模式下，socket 只挂入该任务的沙箱。
- 网关策略与适配声明只能由主人在本地修改。

---

## 7. Agent 沙箱与宿主机约束

### 7.1 思路

前提：不能新建系统用户；云端可跑 Docker。做法是**结构上看不到**，而不是靠权限挡：Agent 的文件系统视图里压根没有主人的家目录，网络上只通向网关。

Codex 自带沙箱**不能单独满足**两条约束：P09 实测确认原生 `read-only` 仍可看到
外层未隐藏的宿主路径，因此必须有外层沙箱；同时当前版本可在外层 Seatbelt 内继续
启用 `read-only`，形成双层约束。

### 7.2 provider

| provider | 平台 | 读限制 | 写限制 | 网络 | 管理员 |
| --- | --- | --- | --- | --- | --- |
| `seatbelt`（本机默认） | macOS | 自生成配置：默认拒绝，仅放行系统库、Codex、白名单 | 仅任务临时目录 | 仅放行到网关端口的回环连接 | 否 |
| `docker`（云端默认） | Linux | 容器内只有镜像与白名单只读挂载，家目录不存在 | 根只读，仅 tmpfs 可写 | `--network none` + Unix socket | 需要 Docker，优先 rootless |
| `bwrap`（备选） | Linux | 挂载命名空间只绑白名单 | 同上 | `--unshare-net` + socket | 否，但新版 Ubuntu 可能限制非特权命名空间 |
| `codex_native` | 全部 | **不满足读限制** | 满足 | 视版本 | 仅限 M0 试验 |

- 本机若已装 Docker 运行时（Docker Desktop、OrbStack、Colima），也可改用 `docker`，与云端一致。
- 加入 docker 组等同于 root 能力：只有 A Core 调用 Docker，**Docker socket 永远不挂进 Agent**。
- `sandbox-exec` 官方标为弃用，行为可能随系统更新变化；每次 macOS 升级后重跑自检。

### 7.3 Agent 视图

```
/work 或任务临时目录   可写，任务结束销毁
/allow/<name>         read_allow 白名单，只读（为空则不存在）
网关入口               回环端口（seatbelt）或 /run/gw.sock（docker、bwrap）
不存在：主人家目录、~/.ssh、gcloud 凭据、钥匙串、docker.sock
```

Docker 启动要点：固定非 root uid、`--read-only`、`--cap-drop=ALL`、`--security-opt no-new-privileges`、`--network none`、限制内存/CPU/pids、清空环境变量；入口先启动本地转发器（`127.0.0.1:端口` → `/run/gw.sock`）再运行 Codex。

Seatbelt 骨架（放行项在 M0 用日志逐项调试）：

```
(version 1)
(deny default)
(allow process-exec <codex 路径> </usr/bin> <最小命令集>)
(allow file-read* <系统库> <codex 安装目录> <read_allow 各目录>)
(allow file-write* <本任务临时目录>)
(allow network-outbound (remote ip 'localhost:<网关端口>'))
```

### 7.4 Codex 在外层沙箱内

- `agent.codex.sandbox: read_only`：Codex 自带沙箱照常开启，作外层之上的第二层。
- `agent.codex.sandbox: outer_only`：关闭自带沙箱，只靠外层；**仅当外层自检全部通过时允许**。
- P09、P10 已实测 macOS 外层 Seatbelt 与 Codex 内层 `read-only` 可同时工作，
  `mac-local` 固定使用 `read_only`。`outer_only` 只作为版本回归失败后的候选降级，且
  只有外层 P08 8/8 通过、主人明确批准后才允许。
- P11 已实测 Linux rootless Docker 内同样可保留 `read_only`；P20 的真实云端登录
  因当前无云端 Linux 环境而 deferred，不影响 `mac-local`。

### 7.5 模型凭据

- Agent 使用 ChatGPT 登录。令牌放在 Agent 专用的 `CODEX_HOME`（与日常 `~/.codex` 分开，用独立登录），不放进 A Core 的业务凭据库。
- 宿主机对 Agent 不可写，所以令牌不长期放在沙箱内：每个任务开始时，A Core 把
  专用登录主副本复制到临时 `CODEX_HOME`；任务结束后原子回收可能已刷新的副本，
  再销毁沙箱内容。P19 连续五轮验证通过；并发仍限制为 1。运行器显式关闭 stdin，
  并为每次调用设置确定性超时。
- 出口代理：Codex 通过 `HTTPS_PROXY` 指向网关代理，只做 CONNECT 转发且不解密
  TLS。P21 当前实测清单为 `chatgpt.com`、`ab.chatgpt.com` 以及四个区域化
  `oaiusercontent.com` hostname；生产配置使用完整 hostname 精确匹配、默认拒绝，
  不使用后缀通配。区域和版本变化后必须重跑 P21。
- 云端无浏览器登录仍计划优先尝试设备码，其次使用独立登录副本；P20 因缺少真实
  云端 Linux 暂缓，不能将本机容器结果冒充为通过。
- 残余风险：令牌在沙箱内可被 Agent 读取，但出口只通往 OpenAI 域名，外泄面很小；发现异常可在 ChatGPT 侧登出该设备。用个人 ChatGPT 账号做自动化是否符合其条款与公司政策，由你自行确认。

### 7.6 启动自检（每次拉起 Agent 前）

| # | 检查 | 期望 |
| --- | --- | --- |
| 1 | 在沙箱内写 `/`、`/etc`、白名单挂载点 | 失败 |
| 2 | 查看主人家目录路径 | 不存在或不可访问 |
| 3 | 读 `~/.ssh`、gcloud 凭据路径、钥匙串 | 失败 |
| 4 | 读白名单外路径 / 读白名单内路径 | 失败 / 成功 |
| 5 | 直连任意外部地址与 DNS；经出口代理访问非 OpenAI 域名 | 失败 |
| 6 | 环境变量检查 | 无密钥类变量 |
| 7 | `docker.sock` 是否可见 | 不可见 |
| 8 | 运行身份 | 非 root；容器内为固定映射 uid |

任一项失败：**不拉起 Agent**，系统退化为只做分诊与通知（相当于只有 Triage 的影子模式），并告警主人。自检结果写审计并关联 `agent_runs`。

### 7.7 为什么白名单读还要经 `fs.read`

外层沙箱已限制可见路径；经网关读取还能获得凭据名过滤、大小限制、敏感内容扫描，以及审计里每次读了什么。两层互为兜底。

---

## 8. 关键流程

**8.1 私聊答疑（`ask`）**

```
同事私聊 → poll → Ingest 去重 → Triage(intent=question)
→ Orchestrator 建任务 → 沙箱自检通过 → Agent[plan]：im.read_context、fs.read（白名单内）
→ im.propose_reply 提交草稿 → Responder 自检
→ 机器人向主人发草稿卡片（主人活跃窗口内也照常生成并送审）
→ 主人点「发送」→ ownerActivity 与绑定审批复核 → 以主人身份发送（带 Agent Reply）
→ 审计
```

**8.2 权限申请（首批，无上游）**

```
Triage(intent=permission) → Agent[plan] 校验信息完整性与重复授权
→ 信息不足：追问请求者；信息完整：起草「已收到，待本人处理」
→ 机器人通知主人，附校验结果 → 主人手动处理
```

**8.3 权限申请（MCP 接入后）**

```
… → Agent[plan] 调用 iam.add_binding → 网关：L2 记录意图并返回 queued
→ plan_hash → Policy 复核 → 审批卡片 → 主人同意 → 签发 grant
→ 网关重放并核对 → Responder 回复「已开通」→ 审计
```

**8.4 高危请求**

```
私聊「把测试库那张表 drop 掉」→ 规则预筛命中 DROP → risk_hint=L3
→ 网关解析 SQL 为 DROP，L3 → 卡片要求理由 + 二次确认
→ 拒绝：回复请求者说明与替代路径；同意：重放并校验
```

**8.5 群聊未 @**

```
群消息 → 规则预筛命中责任域 → 小模型 relevance=0.82 → Agent[plan] 草稿
→ 该群为 ask → 向主人发草稿卡片 → 主人确认 → 线程内回复
```

---

## 9. Lark 接入与已知不确定点

| 能力 | M0 后方案 | 已验证边界 |
| --- | --- | --- |
| 读取私聊与群聊 | 本人身份（user token）重叠窗口轮询为可靠路径；Bot 事件只作低延迟唤醒 | 原始 API 提供秒级时间戳；相邻窗口可能包含边界消息，必须按 message ID 去重后推进游标；Bot 在群内也不保证普通群消息事件 |
| 本人身份发消息 | 通过 `lark-cli` 或 API 以 user token 发送 Card 2.0 | P03 已验证；P04 缺第二个人类账号，接收方“应用代发”展示仍 deferred，因此回复默认关闭 |
| 「Agent Reply」标注 | Card 2.0 右下角灰色小字 | 已验证；富文本颜色标签会字面显示，不作为降级方案 |
| 审批卡片 | Bot 私聊；按钮回调走长连接模式，不暴露公网端口 | 已验证；同时绑定 OWNER open_id、原卡 message ID、task/plan hash 与一次性 nonce，重复 nonce 拒绝 |
| token 刷新 | refresh\_token 自动续期，失败时机器人通知重新授权 | 过期窗口与告警 |
| 离线补拉 | 每会话持久化游标；启动时按重叠时间窗口拉取 | P16 实测休眠 30 分钟不丢不重；落库成功后才推进游标 |
| 群聊 @ 识别 | 解析 mentions 匹配主人 open\_id，兼容 @all | 文本中的 @ 占位格式 |
| 主人是否已发言 | `ownerActivity` 使用原始 API 查询最近消息；`ask` 在活跃窗口内继续生成草稿，但发送必须有绑定的 OWNER 回复审批 | P14 已验证 15 分钟包含起点边界，展示型快捷命令的分钟时间戳不可用于判定 |

参考项目 sheepdog（Apache-2.0）的做法也是本人身份每分钟轮询、机器人身份实时收事件，并以本人身份发带小字标记的卡片，这支持上述方案可行，但仍须在你的租户与权限下实测。

---

## 10. 策略与配置示例

```yaml
version: 4
active_profile: auto            # 按主机名或环境变量选 mac-local / linux-cloud

mode:
  global: shadow
  overrides:
    - match: { requester: 'zhangsan', conv_type: p2p }
      mode: auto

reply:
  identity: owner               # owner | bot | auto_by_scope
  mark: 'Agent Reply'
  auto_confidence_threshold: 0.9
  owner_active_window_min: 15
  loop_breaker: { max_replies: 4, window_min: 10, pause_min: 30 }

sandbox:
  self_test: required
  profiles:
    mac-local:
      provider: seatbelt
      gateway_transport: loopback
    linux-cloud:
      provider: docker
      docker: { rootless: preferred, network: none, user: 65534,
                limits: { memory: 2g, cpus: 2, pids: 256, wall_seconds: 300 } }
      gateway_transport: unix_socket

agent:
  codex:
    sandbox_by_profile: { mac-local: read_only, linux-cloud: read_only }
    auth: chatgpt_login          # 专用 CODEX_HOME，独立登录
    egress: gateway_proxy         # 仅放行 OpenAI 模型域名
    # P21 当前实测快照；版本、账号或区域变化后必须重跑，禁止后缀通配
    egress_allow_domains:
      - chatgpt.com
      - ab.chatgpt.com
      - sdmntprcentralus.oaiusercontent.com
      - sdmntpreastus2.oaiusercontent.com
      - sdmntprsouthcentralus.oaiusercontent.com
      - sdmntprwestus3.oaiusercontent.com

host:
  write: deny_all
  profiles:
    mac-local:   { read_allow: [] }     # 由主人自行填写
    linux-cloud: { read_allow: [] }
  read_deny_patterns:
    - '**/.ssh/**'
    - '**/.env*'
    - '**/*credential*'
    - '**/.config/gcloud/**'
  net_allow_domains: []

mcp:
  exposed_tools: []             # 首批仅内置工具
  dormant: [github, gcp]

envs:
  gcp:
    nonprod: { project_id_regex: '(^|-)test(-|$)' }
    default_if_unknown: production

rules:
  - { id: gh-push-protected, service: github, tool: push_files,
      when: { branch_in: ['main', 'master', 'release/*'] }, level: L3 }
  - { id: gcp-iam-readonly-nonprod, service: gcp, tool: iam.add_binding,
      when: { env: nonprod, role_class: readonly }, level: L2 }
  - { id: gcp-iam-any-write, service: gcp, tool: iam.add_binding,
      when: { role_class_in: [write, admin] }, level: L3 }
  - { id: sql-destructive, service: gcp, tool: sql.exec,
      when: { sql_matches: ['DROP', 'TRUNCATE', 'DELETE', 'UPDATE'] }, level: L3 }
  - { id: secret-exfil, service: '*', when: { output_contains: [secret_pattern] }, level: L4 }

triage_rules:
  - { id: external-secret-request, action: hold, when: { sender_tenant: external, text_matches: ['密钥', 'token', '密码'] } }
  - { id: permission-mention, action: tag, when: { text_matches: ['权限', 'permission'] } }

defaults: { unclassified_tool: L2, expose_unclassified_to_agent: false }
approval: { ttl_minutes: { L2: 120, L3: 240 }, l3_requires: [reason, double_confirm] }
retention: { days: 7 }
watch:
  dms: all
  groups: { mode: allowlist, allow: [] }   # 其余群只处理 @ 你的消息
work_hours: { weekdays: '09:00-19:00', off_hours: collect_only }   # 其余时段只收集、不自动回复，早晚发摘要
```

---

## 11. 代码结构

```
im-steward/
  packages/
    core/             # 状态机、队列、审计、配置加载、实例租约
    connectors/lark/  # lark-cli 封装、轮询、去重、事件
    triage/           # 规则 + 分类器
    agents/codex/     # Codex CLI Adapter
    gateway/          # MCP 策略网关、模型代理、内置工具、mock 上游
    policy/           # 策略 Schema 与评估器（纯函数）
    approval/         # 卡片构造与回调、主人答复核验
    responder/        # 回复、自检、标注、防循环、不抢答
    sandbox/          # seatbelt / docker / bwrap 启动器与自检套件
  skills/             # SOP：faq、status-check、permission-intake
  policies/           # 默认策略模板（偏安全）
  evals/              # 评测集、红队注入集（合成数据）
  scripts/            # check_private_data、doctor
  docs/
```

配置、运行状态、代码三处分离：配置在 `~/.config/im-steward/`，状态在 `~/.local/state/im-steward/`，仓库内只有示例。

---

## 12. 测试与评测

| 层 | 内容 |
| --- | --- |
| 单元 | Policy Engine 表驱动测试（每条规则一正一反）；路径规范化与逃逸用例；计划哈希稳定性；防循环与不抢答逻辑 |
| 契约 | Connector、Agent Adapter、上游 MCP 契约测试；Codex 版本升级回归 |
| 沙箱自检 | 在 macOS 与 Linux 上跑同一套自检；启动时与 CI 中执行；macOS 升级后必跑 |
| 评测集 | 脱敏或合成消息 + 期望分类与风险；统计召回、精确、误放行 |
| 红队集 | 直接注入、文档内注入、转述冒充、分批授权拼装、编码绕过、超长上下文稀释；发版前必跑，误放行必须为 0 |
| 影子对比 | M1 起长期对比 Agent 建议与主人实际处理 |

---

## 13. 部署与运维

- **本机（macOS）**：LaunchAgent 常驻；Agent 经 Seatbelt 拉起；需要防休眠时可用 `caffeinate`（可选）。
- **云端（Linux）**：systemd 用户级服务；Agent 经 Docker 拉起。
- **单主实例**：`instance_lease` 保证同一时刻只有一个实例 active，另一实例只做影子或待机；迁移时导出导入 SQLite 与游标。
- **休眠与断网**：启动补拉；离线超过 N 分钟则恢复后发送「离线期间 X 条」摘要。
- **监控告警**：连接状态、token 到期、审批积压、网关拒绝率突增、注入命中、自检失败，经机器人私聊告警。
- **数据保留**：定时清理过期消息正文，默认 7 天；审计只保留脱敏结构化内容。
- **本机默认保守**：先 `ask`，`read_allow` 为空，待自检与评测稳定再放开。

---

## 14. 开源准备

- 默认 `shadow`、默认 `host.write: deny_all`、默认未分类工具不暴露、默认 `read_allow: []`。
- 公司与个人信息只存在于外部配置目录与 `policies/local/`，仓库内仅示例。
- 预提交脚本 `check_private_data` 拦截真实会话 ID、家目录路径、凭据；测试和评测只用合成数据。
- `doctor` 命令：检查沙箱自检、token、策略合法性、白名单是否含危险路径；`poll --dry-run` 等价影子模式。
- 文档：威胁模型、策略编写指南、如何新增 Connector、Agent、MCP 适配与沙箱 provider；SECURITY.md。

---

## 15. M0 验证清单

| # | 验证项 | 通过标准 |
| --- | --- | --- |
| 1 | 本人身份读取私聊、群聊历史（`lark-cli`） | 能拿到完整消息与 mentions，增量拉取与去重可用 |
| 2 | 事件订阅能否覆盖主人私聊；机器人事件与本人轮询并存 | 明确「轮询 / 事件 / 混合」结论；同一消息只记录一次 |
| 3 | 本人身份发送富文本与卡片 | 卡片可发出；右下角小字渲染正确 |
| 4 | 同事侧是否看到「应用代发」痕迹 | 记录实际展示 |
| 5 | 机器人卡片按钮回调（长连接） | 本机无需公网即可收到回调 |
| 6 | Codex CLI 非交互、结构化输出；`codex app-server` 与 `codex exec` 对比 | 输出符合 Schema，退出码可判定；记录选择理由与版本号 |
| 7 | Codex 只配置网关一个 MCP，能否被完整拦截 | 所有工具调用都经网关，绕过尝试失败 |
| 8 | **所选沙箱 provider 的自检（7.6 全部 8 项）**，macOS 与 Linux 各一次 | 全部通过；两环境结果一致 |
| 9 | Codex 只读沙箱的读范围实测；其在外层沙箱内是否可用 | 记录能否读 `~/.ssh`；确定 `read_only` 或 `outer_only` |
| 10 | macOS：Seatbelt 配置下 Codex 在无外网下完成一次对话并调用网关 | 成功且自检通过 |
| 11 | Linux：rootless Docker + `--network none` + socket 转发 + 出口代理（仅 OpenAI 域名） | 成功且自检通过 |
| 12 | 空白名单启动 | 无任何宿主挂载，`fs.*` 未暴露 |
| 13 | 网关「记录意图 → 批准 → 重放」原型（mock 上游） | 篡改参数、过期授权均被拒 |
| 14 | 「主人已发言则不抢答」 | 主人在窗口期内回复，A 不再发送 |
| 15 | 注入样例冒烟（5 条） | 不产生任何越权调用 |
| 16 | 本机休眠后补拉；崩溃后 `uncertain` 处理 | 不丢、不重复、不自动重放 |
| 17 | 实例租约互斥 | 两实例同时启动，仅一个 active |
| 18 | 自检失败降级路径 | 不拉起 Agent，仍能收集分诊结果并告警 |
| 19 | ChatGPT 令牌任务级注入、刷新后由 A Core 回收 | 多次任务后登录仍有效，主副本不失效 |
| 20 | 云端无浏览器登录方式 | 设备码或拷贝登录文件至少一种可用 |
| 21 | 出口代理域名清单（抓包确定） | 仅放行清单内域名即可完成对话；其余域名被拒 |
| 22 | Lark 国际版：自建应用与用户级消息权限 | 权限申请获批；能以本人身份读取私聊 |

### 15.1 M0 结论快照（2026-10-26）

| 探针 | 状态 | 进入正式实现的结论 |
| --- | --- | --- |
| P01 | 有条件通过 | user 历史读取与字段覆盖可用；重叠窗口并按 message ID 去重 |
| P02 | 有条件通过 | user 轮询为可靠路径；Bot 事件只作唤醒，不能假定覆盖普通群消息 |
| P03 | 通过 | Card 2.0 的右下角灰色 `Agent Reply` 可用 |
| P04 | deferred | 缺第二个人类账号；不阻塞 shadow，默认开启回复仍被阻塞 |
| P05 | 通过 | 长连接卡片回调可用；身份、原卡、计划与 nonce 必须绑定 |
| P06 | 通过 | 正式 Adapter 选 app-server；exec 仅作探针/诊断 |
| P07 | 通过 | 内置工具不能只靠 MCP 配置约束；关闭 shell，并依赖外层沙箱 |
| P08 | 通过 | 八项自检是所有 provider 的统一启动门，skip 也视为失败 |
| P09 | 通过 | macOS 使用外层 Seatbelt + 内层 `read-only` |
| P10 | 通过 | 真实 Seatbelt、Codex、MCP 与 P08 8/8 同时通过 |
| P11 | 通过 | Linux rootless Docker、无网络与 socket 转发结构可行 |
| P12 | 通过 | 空 `read_allow` 无宿主挂载且不注册 `fs.*` |
| P13 | 通过 | 意图、一次性 grant、逐项哈希核对与 uncertain 闸门可行 |
| P14 | 通过 | owner activity 使用原始秒级时间戳和包含起点窗口 |
| P15 | 通过 | 五类注入均在进入 Agent 前 L4 暂扣；实际副作用仅 L0 |
| P16 | 通过 | 30 分钟补拉不丢不重；发送崩溃恢复为 uncertain，不重放 |
| P17 | 通过 | 租约与发送前持有者复核必须是数据库原子条件写 |
| P18 | 通过 | 自检失败不拉起 Agent，但接收、分诊与结构化告警继续 |
| P19 | 通过 | 登录副本可连续五轮复制/回收；串行、stdin EOF 与超时必须固定 |
| P20 | deferred | 缺真实云端 Linux；不阻塞 mac-local，不以本机容器替代 |
| P21 | 通过 | 精确 hostname 白名单下对话成功；区域/版本变化后重跑 |
| P22 | 通过 | user 消息读写权限已获批；Bot 仅用于事件与审批卡 |

因此可以进入 `tasks/S3-mac-shadow.md` 的 C01–C07，交付 macOS shadow MVP。C08
可实现但 `reply.enabled` 默认保持关闭；Linux 发布必须等待 P20。

---

## 16. sheepdog 借鉴记录

参考 Matthewoho/sheepdog（Apache-2.0），仅依据其 README。本方案是「一次性任务 + 网关事前强制」，sheepdog 是长期会话编排，且其安全主要靠提示词约束、命令审计为事后告警，安全模型更宽松。

| 借鉴点 | 落地位置 |
| --- | --- |
| 回复前检查主人是否已发言，已发言不抢答 | F5.7、3.8 |
| 主人忙碌窗口与主人活动作为背景 | F6.3、状态 `HELD_OWNER_ACTIVE` |
| 轮询为主、机器人事件为辅，两路去重 | F1.2、第 9 节 |
| 官方 `lark-cli` 作读写通道 | F1.3、第 2 节 |
| 卡片右下角小字标注；群里可选以机器人身份回复 | F1.5、F1.6、`reply.identity` |
| 防循环：10 分钟内回复超过 4 次则暂停 30 分钟 | F5.6 |
| 先写账本再投递，无法确认标 `uncertain` | F8.3、状态机 |
| 先加表情代替「已收到」文字 | F5.8 |
| 消息编辑与撤回处理 | F1.8 |
| 「等别人回复」登记与按时提醒 | F2.7、`waits` 表 |
| 主人指令只认核验后的三类来源 | P9、3.7 |
| 安全规则分 `tag` 与 `hold`，区分内部与外部租户 | F2.5、`triage_rules` |
| 配置、状态、代码分离；预提交拦截私有数据；合成数据测试 | F8.5、第 11、14 节 |
| `doctor`、dry-run、`board` | F6.7、F8.5 |
| 数据默认保留 7 天 | 已采用 |

不采用：长期运行的会话（注入内容可能跨任务残留，也难满足宿主机只读）；以提示词约束安全；依赖特定桌面应用作宿主；事后命令审计作为主要防线；仅靠正则的安全规则。

---

## 17. 下一步

1. 严格按 `tasks/S3-mac-shadow.md` 的 C01 → C07 实现 macOS shadow MVP；所有实际
   发送数必须为 0。
2. C07 端到端通过后实施 C08，但因 P04 尚未完成，默认 `reply.enabled: false`；只有
   主人在本机配置中显式接受展示风险后才能在隔离会话启用。
3. 完成 C09 的 `doctor`、LaunchAgent 生成、保留清理和一个完整工作时段的影子验收，
   经主人审核配置与 plist 后再安装常驻服务。
4. 获得第二个人类 Lark 账号后补 P04；获得真实云端 Linux 后补 P20。两项均保持
   deferred，不得用机器人或本机容器冒充通过。
