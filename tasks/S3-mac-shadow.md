# 线 C：macOS 本机运行时（C01–C09）

目标：把已完成的核心骨架与 M0 探针结论组成可在 macOS 长期运行的产品。先交付
`shadow` 模式；在端到端影子验证稳定前，不启用自动回复或任何远端写操作。

通用规则：先读 `AGENTS.md`、`docs/DESIGN.md` 与本文件；严格按任务顺序实施；一个
任务一个分支；测试先行；提交前 `pnpm check` 必须通过。安全核心包维持行覆盖率
≥ 90%。探针代码只作为证据和测试向量来源，不得被生产运行时直接 import。

## 已冻结的范围

- 首个部署目标仅为 `mac-local`；P20 云端 Linux 登录暂缓，不阻塞本线。
- P04 接收方“应用代发”痕迹尚无第二个人类账号可验证；C01–C07 不发送回复，因此
  不受影响。C08 可实现发送能力，但默认配置继续关闭，直至主人显式接受该展示风险
  或补做 P04。
- 默认 `mode.global: shadow`、`read_allow: []`、`host.write: deny_all`。
- Lark user 轮询是可靠路径，Bot 事件只作低延迟提示；两路统一按 message ID 去重。
- macOS Agent 外层使用 Seatbelt，内层 Codex 保持 `read-only`；每次启动 Agent 前运行
  P08 自检，任一失败即降级为仅接收、分诊和告警。
- Codex 主适配面为 `app-server`；`codex exec` 只用于契约探针和诊断。

---

## C01 组合根、CLI 与实例租约

**文件**：新增 `packages/app/`；正式实例租约放入 `packages/core/src/lease/`；根
`package.json` 增加构建与 CLI 脚本。

**要求**

- 提供 `im-steward doctor`、`migrate`、`run --once`、`run` 四个命令；所有命令支持
  注入环境、时钟、信号与文件系统边界，测试不得读取真实家目录。
- 组合根加载配置、打开 SQLite、运行迁移、验证审计链、获取/续租单主实例租约，
  再启动服务；关闭时停止接收新任务并释放可恢复资源。
- 配置、状态、代码分离；生产默认目录遵循设计，但测试只使用 `os.tmpdir()`。
- 正式租约采用 P17 的原子条件写；所有发送入口预留同事务复核接口。
- `doctor` 只输出脱敏结构化状态，不读取凭据内容。

**测试先行**

- 启动顺序与任一步失败时的逆序清理；重复迁移幂等。
- 两实例竞争仅一个 active；续租、过期接管、非持有者发送门拒绝。
- 默认配置为 `shadow` 且空读白名单；无配置或审计链损坏时拒绝运行。
- `run --once` 可在全合成适配器下完成一次空轮询并退出。

**验收**：CLI 可构建；合成环境 `doctor`、`migrate`、`run --once` 均成功；无网络。

---

## C02 正式 Lark Connector

**文件**：`packages/connectors/lark/`。

**要求**

- 用 `spawn` / `execFile` 参数数组封装 `lark-cli`，禁止 `shell: true`；user 与 bot
  身份显式选择，业务凭据不得进入子 Agent 环境。
- user 历史轮询使用原始消息接口的秒级时间戳；窗口重叠并按
  `(platform, message_id)` 去重，落库成功后才推进持久化游标。
- Bot 长连接事件仅唤醒加速轮询；不得假定覆盖私聊或普通群消息。
- 规范化 message、mention、parent/root/thread、image 元数据；正文不写日志。
- 实现 `ownerActivity` 的包含起点窗口语义。

**测试先行**：分页、窗口边界、重复事件、断线重连、游标崩溃恢复、字段缺失、CLI
非零退出、超时与取消；全部使用合成 fixture。

**验收**：契约测试覆盖 P01、P02、P14、P16 的已验证边界；测试不联网。

---

## C03 Ingest、Triage 与 shadow 路由

**文件**：新增 `packages/core/src/ingest/`；实现 `packages/triage/`。

**要求**

- 排除主人、自有 bot 与黑名单消息；按会话和发送者做有界防抖。
- 先规则预筛，再调用无工具的小模型分类接口；接口仅接收受控字段并返回 Schema
  校验后的结果。
- `injection_suspect` 或 `hold` 固定上调为 L4、进入 `BLOCKED`，不得拉起 Agent。
- 低相关消息只存元数据；正文保留期由配置控制。
- `shadow` 只记录建议，不产生回复、卡片或远端写。

**测试先行**：五类 P15 注入向量、相关度边界、群聊 @、防抖、主人消息排除、正文
保留策略、分类器非法 JSON/超时降级。

**验收**：合成消息可从 `RECEIVED` 走到 `DROPPED`、`NOTIFY_ONLY`、`BLOCKED` 或
`PLANNING`；注入误放行为 0。

---

## C04 正式 MCP 策略网关与出口代理

**文件**：`packages/gateway/`。

**要求**

- 实现会话鉴权、task/phase 绑定、参数 Schema、目标解析、Policy、结果净化与审计。
- plan 阶段登记 intent；execute 阶段逐项核对 plan/args hash，以原子条件更新消费
  一次性 grant；任何不确定副作用进入 `UNCERTAIN`。
- `read_allow: []` 时不注册 `fs.*`；未分类工具 L2 且不暴露给 Agent。
- CONNECT 代理只接受精确 hostname 白名单，不解密 TLS，不记录 URL/header/body；
  未观察域名默认拒绝。
- 回环会话令牌短期、一次性，并绑定 task 与 phase。

**测试先行**：复用 P13 的篡改、过期、重用、中断向量；复用 P21 hostname 向量；
覆盖代理旁路、私网解析、响应截断与敏感数据打码。

**验收**：mock 上游端到端通过；非 L0 副作用在无 grant 时为 0。

---

## C05 正式 macOS Seatbelt provider

**文件**：`packages/sandbox/src/providers/seatbelt/`。

**要求**

- 从默认拒绝 profile 生成配置；仅开放系统运行时、复制后的 Codex 运行文件、任务
  临时目录、显式 `read_allow` 与随机回环网关端口。
- 主人家目录、凭据目录、Docker socket 与直接网络不可见；任务结束销毁工作区。
- 每次启动绑定新 `runId` 执行 P08 自检，结果由沙箱外读取并持久化；任何
  fail/skip 都不得创建 `agent_runs`。
- 空白名单不创建 `/allow`，网关不暴露 `fs.*`。
- macOS 升级或 Codex 版本变化时 `doctor` 必须要求重跑自检。

**测试先行**：profile 快照、路径转义、符号链接、空白名单、故意放宽检出、过期
selftest 拒绝，以及 P10 的真实 provider 契约向量。

**验收**：真实 provider 再次通过 P08 8/8；Codex 尚不由本任务启动。

---

## C06 Codex app-server Adapter 与登录副本

**文件**：`packages/agents/codex/`。

**要求**

- 主路径使用 app-server，完成 initialize/initialized、thread start/resume、turn
  start/interrupt、事件解析、逐 turn Schema 校验与确定性超时。
- 禁用 shell tool；只配置网关 MCP；新出现的本地工具默认拒绝并使契约测试失败。
- 每任务复制专用登录主副本到临时 `CODEX_HOME`，串行运行，结束后原子回收可能刷新
  的副本并销毁任务目录；不得读取或打印 token 值。
- 外层 Seatbelt 与内层 `read-only` 同时启用；自检未通过时不得 spawn Codex。
- Adapter 只返回提案和结构化事件，不能持有业务凭据或直接发送 IM。

**测试先行**：合成 app-server 事件流、未知 item、审批请求拒绝、取消、超时、进程
崩溃、stdin EOF、登录文件零刷新/刷新与回收、工具目录漂移。

**验收**：在 C04/C05 的真实边界内完成一次只读合成 turn 和一次网关 L0 调用。

---

## C07 shadow 端到端编排

**文件**：`packages/app/`、`packages/core/src/orchestrator/`。

**要求**

- 串起 Connector → Ingest → Triage → Task → Selftest → Agent plan → Audit。
- 强制 `shadow`：非 L0 意图只记录，Responder 永不发送；自检失败只分诊并告警。
- 启动补拉、崩溃恢复、`UNCERTAIN`、Kill Switch 和实例租约均进入组合根。
- 日志、指标与审计不得含正文、token 或真实路径。

**测试先行**：正常问答、无关消息、注入、主人活跃、自检失败、休眠补拉、Agent
崩溃、双实例竞争与 Kill Switch 的端到端合成场景。

**验收**：本机 `run --once --shadow` 可在真实 Lark 只读数据上生成脱敏任务与建议，
实际发送数为 0；连续影子运行前仍需 OWNER 明确启动。

---

## C08 Approval Hub 与 Responder（默认关闭）

**文件**：`packages/approval/`、`packages/responder/`。

**要求**

- 审批卡使用 Bot 发送 Card 2.0；回调同时绑定 OWNER open_id、原卡 message ID、
  task/plan hash 与一次性 nonce，原子拒绝重放。
- 回复统一由 Responder 以 user 身份发送 Card 2.0，并追加右下角 `Agent Reply`；
  Agent 无发送工具。
- 发送前最后一步检查 owner activity 与实例租约；先写账本，未知结果进入
  `UNCERTAIN`，不得自动重发。
- L3 理由与二次确认、过期、拒绝、自由文本引用校验全部实现。
- 因 P04 未完成，默认 `reply.enabled: false`；只能由主人在本机配置中显式启用。

**测试先行**：P05 nonce/身份/消息绑定、P14 窗口边界、P16 发送崩溃、卡片内容
净化、防循环、非持有租约拒绝、P04 未确认时默认关闭。

**验收**：隔离测试会话中完成一次批准与一次拒绝；默认配置仍不发送。

---

## C09 macOS 运维、LaunchAgent 与影子验收

**文件**：`packages/app/`、`scripts/`、`docs/operations/`。

**要求**

- 生成而不自动安装 LaunchAgent plist；提供 OWNER 审核后的 install/uninstall/status
  命令，不使用 sudo。
- `doctor` 检查配置、数据库、审计链、Lark 身份状态、Codex 专用登录状态、版本绑定、
  Seatbelt 自检新鲜度、出口白名单与单主租约。
- 结构化日志轮换、健康状态、token 到期/审批积压/自检失败告警、7 天保留清理。
- 提供 `--once`、`--shadow`、Kill Switch 和安全停机手册。

**验收**

- `pnpm check`、真实 Seatbelt 自检、真实只读 Lark 拉取和真实 Codex 合成 turn 通过。
- shadow 模式连续运行至少一个完整工作时段：0 发送、0 越权、0 明文正文日志。
- OWNER 审核配置与 plist 后，才允许安装并启动 LaunchAgent。

---

## 依赖顺序

```text
C01 → C02 → C03 → C04 → C05 → C06 → C07 → C08 → C09
```

C01–C07 构成本机可用的 shadow MVP。C08 增加但默认关闭回复能力；C09 才是正式
安装与长期运行的发布门。
