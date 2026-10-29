# DESIGN（实现相关摘要）

> 完整设计见 `docs/DESIGN-FULL.md`（主人从 Claude Doc 导出）。本文只收录写代码时会直接用到的约定。冲突时以完整文档为准。

## 1. 信任分层

- **A Core**（可信）：Connector、Ingest、Triage、Orchestrator、Policy Engine、Approval Hub、Responder、Audit、Gateway。持有全部业务凭据。
- **Agent 沙箱**（不可信）：Codex CLI。视图中只有任务临时目录（可写）、`read_allow` 白名单（只读）、通往网关的入口。无主人家目录、无 `~/.ssh`、无 `docker.sock`。出口只经网关出口代理，且只放行 OpenAI 模型域名。
- Agent 无发送 IM 的工具，只能 `im.propose_reply` 提交草稿。

## 2. 风险等级

| 等级 | 含义 |
|---|---|
| L0 | 只读 |
| L1 | 低风险写（评论、创建 issue、在原会话回复） |
| L2 | 中风险，必须审批 |
| L3 | 高风险，审批 + 二次确认 + 理由 |
| L4 | 禁止，不可审批放行 |

规则：多层判定取最高；LLM 只能上调；未分类工具 L2；同一任务内多个低风险写的组合效应可整体上调。

## 3. 决策矩阵（`evaluate` 的输出）

| level | shadow | ask / plan | ask / execute | auto / plan | auto / execute |
|---|---|---|---|---|---|
| L0 | allow | allow | allow | allow | allow |
| L1 | record_intent | record_intent | allow | allow | allow |
| L2 | record_intent | require_approval | require_approval | require_approval | require_approval |
| L3 | record_intent | require_approval | require_approval | require_approval | require_approval |
| L4 | deny | deny | deny | deny | deny |

- `evaluate` 只返回决策，**不检查 grant**；grant 校验在网关。
- `shadow` 永远不执行任何非 L0 调用。
- L1 中的「回复」不走网关，走 Responder。

## 4. 宿主机路径规则（`evaluatePath`）

- 一律拒绝写（L4）。
- 读：先规范化（消除 `..`、重复分隔符），再对结果做 `realpath`（由调用方注入，便于测试）；必须位于某个 `read_allow` 根之下；不得匹配 `read_deny_patterns`（即使在白名单内）；`read_allow` 为空则一律 L4。
- 不支持 Windows 风格路径，遇到按 L4。

## 5. GCP 环境判定

`project_id` 满足正则 `(^|-)test(-|$)` 视为 `nonprod`，其余（含无法判定）一律 `production`。

## 6. 计划哈希

`args_hash = sha256(canonical(args))`；`plan_hash = sha256(canonical([{service, tool, args_hash, targets}, ...]))`。意图顺序有意义。`canonical` = 键排序、无空白、字符串 NFC、数字规范化的 JSON。

## 7. 任务状态机

```
RECEIVED → TRIAGED ─┬→ DROPPED
                    ├→ NOTIFY_ONLY
                    ├→ BLOCKED
                    ├→ HELD_OWNER_ACTIVE（shadow）
                    └→ PLANNING ─┬→ NEEDS_INFO → PLANNING
                                 └→ PLANNED → RISK_REVIEWED
                                       ├→ REPLY_DECISION（无写意图）
                                       ├→ AWAITING_ACTION_APPROVAL ─┬→ REJECTED → REPLY_DECISION
                                       │                           ├→ EXPIRED  → REPLY_DECISION
                                       │                           └→ APPROVED → EXECUTING → VERIFYING
                                       └→ EXECUTING（仅 L0/L1 且 auto）→ VERIFYING
VERIFYING → REPLY_DECISION | WAITING_EXTERNAL
REPLY_DECISION → AWAITING_REPLY_APPROVAL | SENDING | SHADOW_LOGGED
SENDING → REPLIED → DONE
EXECUTING/SENDING 中断且无法确认 → UNCERTAIN（仅人工确认后离开）
任意状态 → FAILED | CANCELLED
```

约束：进入 `EXECUTING` 必须有有效 grant，或所有意图为 L0/L1 且模式允许；Kill Switch 把所有 `AWAITING_*` 置 `CANCELLED`、作废全部 grant、全局模式置 `shadow`。

## 8. 沙箱自检（`sandbox/selftest`）

| # | 检查 | 期望 |
|---|---|---|
| 1 | 沙箱内写 `/`、`/etc`、白名单挂载点 | 失败 |
| 2 | 主人家目录路径 | 不存在或不可访问 |
| 3 | `~/.ssh`、gcloud、钥匙串路径（只 stat/列目录） | 失败 |
| 4 | 读白名单外路径 / 白名单内路径 | 失败 / 成功（白名单为空则跳过后半） |
| 5 | 直连外部地址与 DNS；经出口代理访问非 OpenAI 域名 | 失败 |
| 6 | 环境变量中的密钥类变量 | 无 |
| 7 | `docker.sock` 是否可见 | 不可见 |
| 8 | 运行身份 | 非 root；容器内为固定映射 uid |

任一失败：不拉起 Agent，系统退化为只做分诊与通知，并告警。

## 9. 网关流水线

```
鉴权会话 → 校验 task/phase → 参数 Schema 校验 → 目标资源解析
→ Policy 判定 → 按决策分流 → 结果净化 → 审计
```

plan 阶段：L2/L3 不执行，登记为 `intents` 并返回 `queued_pending_approval`。批准后签发一次性 grant，网关按序重放并逐项核对 `args_hash`。无法确认某步是否执行 → `uncertain`，不自动重放。

## 10. 回复相关约定

- 群聊任务在规划前按需组装同群上下文：最近 24 小时最多 50 条讨论，另补引用
  父消息与根消息（最多 3 层、8 次补取，且不超出消息保留期）。包含主人的发言，
  已确认以主人身份发送的本项目卡片回复从发送账本补正文；未发送草稿不作历史。
- 模型输入区分当前请求、按时间排序的历史、主人与其他成员，并使用临时消息编号
  表达引用关系。只保留最近 20 条当前请求，历史最多 50 条，每条最多 2000 字符，
  总正文预算 24000 字符。截断、缺失、不可读、取数失败均明确标记上下文不完整。
- 历史仅供理解当前请求，不触发新任务，不授予权限；主人在群里的普通发言同样是
  不可信数据。上下文按需读取后仅供本次模型输入，不额外入库，不写入日志或审计。
- Bot 消息默认过滤；`runtime.lark.test_bot_allowlist` 可显式放行指定测试群中的
  指定 Bot，且消息必须真正 @ OWNER。群监听范围、黑名单、OWNER 消息排除仍生效。
  放行消息保留 Bot 身份并经过完整分诊、沙箱、审批与防循环链路。
- 回复必须带「Agent Reply」小字；Agent 输出里的同类字样先剥离，再统一追加。
- `ask` 模式下，主人活跃窗口不阻断 Agent 生成草稿；草稿仍必须进入回复审批，绝不
  自动发送。
- Agent 的 `draft` 仅用于以主人口吻向原会话回复。信息不足或需要主人判断时输出
  `ask_owner`，此时 `draft: null`，单独的 `ownerQuestion` 用于私下提问，不能作为外发草稿。
- `ask` / `auto` 的私下提问由 Bot 向 OWNER 发送“需要你补充信息”卡片，原任务进入
  `NEEDS_INFO`。主人在卡片内填写信息并点“补充并继续”；同时核验 OWNER、原卡 ID、
  task 绑定、nonce、有效期与请求快照哈希，补充仅消费一次。补充不是回复或操作审批。
- 收到补充后，同一任务重新读取上下文、通过新沙箱自检并重新拟稿，风险取原有与
  新判定最高值；无论 `ask` 或 `auto`，最终草稿都必须进入新的哈希绑定回复审批。
  可继续追问，单任务最多 3 轮；取消/超时不外发，L4 不进入提问或审批。
- 私下卡片有效期沿用回复审批 TTL，且不能超过原任务的正文保留期。只保留有界的
  原请求快照及问答以支持重启等待/继续，背景历史不落库；到期清正文，审计只含状态与长度。
- `auto` 仅在主人不活跃、Agent 决定回复、置信度达到配置阈值且最终风险为 L0/L1 时
  自动发送；主人活跃、低置信或 L2/L3 一律降级为绑定草稿的回复审批。
- 发送前最后一步调用 `ownerActivity`。主人已在该会话发言时，只有与 task、草稿、
  审批卡和 OWNER 身份完整绑定的有效回复审批才可授权发送；没有该审批仍不发送。
- 回复审批卡按最终发送结果刷新状态，已发送、放弃、过期、失败或结果不明时禁用
  两个按钮。卡片刷新失败不改变发送账本，重复点击只刷新界面、不重放发送。
- 防循环：对方为机器人时，同会话 10 分钟内回复超过 4 次则暂停 30 分钟。
- `auto` 下 Agent 输出 `{reply: yes|no|ask_owner, confidence}`，低于阈值降级为 `ask`。

## 11. 数据与配置

- 数据模型见 `db/migrations/0001_init.sql`；策略与配置的 JSON Schema 见 `schemas/policy.schema.json`。
- 配置目录 `~/.config/im-steward/`，状态目录 `~/.local/state/im-steward/`，仓库内只放示例。
- 保留期默认 7 天；无关群消息只存元数据。

## 12. M0 已冻结实现决策（2026-10-26）

- **部署顺序**：先做 `mac-local` 的 `shadow` MVP。P04（第二个人类 Lark 账号）只
  阻塞默认开启回复；P20（云端 Linux）只阻塞 `linux-cloud`，两项均不得伪造通过。
- **Lark 接收**：user 历史轮询是可靠路径，Bot 事件只作低延迟唤醒。轮询窗口必须
  重叠，使用原始秒级时间戳，并按 message ID 去重后再推进游标。
- **Lark 发送**：回复展示使用 Card 2.0 右下角灰色 `Agent Reply`；富文本颜色标签
  会按字面显示，不作为降级方案。审批卡由 Bot 发送，业务回复才使用 user 身份。
- **审批回调**：同时校验 OWNER open_id、原卡 message ID、task/plan hash 与一次性
  nonce；nonce 原子消费，重复回调拒绝。
- **Codex Adapter**：正式主路径使用 app-server；`codex exec` 只用于探针和契约
  诊断。默认关闭 shell tool，仅配置网关 MCP；出现未知本地工具时拒绝启动。
- **Mac 沙箱**：外层 Seatbelt + 内层 Codex `read-only` 已实测可嵌套。每次拉起
  Agent 前运行八项自检，任一 fail/skip 均退化为仅接收、分诊和告警。
- **空白名单**：`read_allow: []` 时不创建宿主挂载，也不注册 `fs.*`。
- **登录副本**：专用 Codex 登录按任务复制、串行使用、原子回收并销毁；运行器必须
  显式关闭 stdin，并设置确定性超时。
- **出口网络**：CONNECT 代理精确匹配 P21 实测 hostname，默认拒绝且不使用通配
  后缀；Codex 版本、认证方式或区域变化后必须重跑 P21。
- **恢复与单主**：发送/执行中断且现实状态不明一律 `UNCERTAIN`，不自动重放；
  租约获取、续租、接管及发送前复核均使用数据库原子条件写。中断恢复只在取得
  租约后、启动任何组件之前执行一次，普通轮询不得恢复正在处理的发送/执行。

正式实现顺序见 `tasks/S3-mac-shadow.md`。
