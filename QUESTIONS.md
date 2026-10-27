# QUESTIONS

开发 Agent 遇到规格不明确时在此追加，格式见 AGENTS.md 末尾。主人回答后在条目下追加「回答：」。

## 2026-10-22 T02 `auto` profile 与用户主目录的输入来源未定义
- 背景：`resolveProfile(active, { env, hostname })` 没有 `platform` 参数，但任务要求在未设置 `IM_STEWARD_PROFILE` 时使用由调用方传入的 `process.platform` 映射；任务也要求拒绝用户主目录及其父目录，但 `LoadOptions` 没有 `homeDir`。
- 我看到的选项：A / 约定使用 `env.IM_STEWARD_PLATFORM`（`darwin` → `mac-local`、`linux` → `linux-cloud`）和 `env.HOME`；B / 给 `LoadOptions` 显式增加 `platform: NodeJS.Platform` 与 `homeDir: string`，不把它们伪装成环境变量
- 我倾向：B，类型更清楚，也能保持纯函数；但这会修改任务中给定的 API，所以不能自行决定。
- 阻塞了什么：`resolveProfile` 的完整行为，以及 `read_allow` 对主目录/父目录的安全校验；因此阻塞 T02 实现。
- 回答：选择 A；使用 `env.IM_STEWARD_PLATFORM` 与 `env.HOME`。

## 2026-10-22 T05 组合效应的配置字段未定义
- 背景：T05 要求“两个 L1 写之后再来一个 L1 写，至少上调到 L2（可配置，默认开）”，但 `Policy` API、`schemas/policy.schema.json` 和示例策略均未定义对应字段。
- 我看到的选项：A / 在 `defaults` 下新增 `escalate_repeated_l1_writes: boolean`，schema 默认 `true`；B / 新增顶层 `combination_effects: { repeated_l1_writes: boolean }`，为后续组合规则预留扩展空间
- 我倾向：A，改动最小，且安全默认值由 schema 明确为 `true`。
- 阻塞了什么：T05 的 Policy 类型、schema 变更以及组合效应开关测试；其他策略语义可以按现有任务继续实现。
- 回答：选择 A；新增 `defaults.escalate_repeated_l1_writes`，默认 `true`。

## 2026-10-22 T07 状态机事件与恢复上下文未定义
- 背景：T07 只给出了宽泛的 `Event` API 和状态图，没有定义事件名、`TaskCtx` / `Effect` / `IntentStatus` 的字段；若 `UNCERTAIN` 可能源自 `EXECUTING` 或 `SENDING`，两类主人确认事件也需要原阶段才能决定恢复到执行验证链还是回复发送链。另有“grant 已过期”的测试要求，但给定守卫只出现 `grantValid`，未说明状态机是否自行比较过期时间。
- 我看到的选项：A / 在 `state.ts` 中明确并导出一套最小安全契约：事件名按状态图动作定义；`grantValid` 由调用方完成过期校验后传入；`TaskCtx` 增加 `uncertainFrom: 'EXECUTING' | 'SENDING' | null`；`IntentStatus` 用 `sent` 与 `hasResult` 明确表达“已发出但无结果”；`Effect` 只表达由调用方执行的符号化副作用；B / 由主人提供完整事件表和上述类型定义后再实现
- 我倾向：A；它不放宽授权守卫，能显式保留不确定操作的来源，并让状态机保持纯函数。
- 阻塞了什么：T07 的迁移表、穷举测试、恢复逻辑及效果类型。
- 回答：选择 A；采用最小安全契约继续实施。

## 2026-10-26 P01 `[OWNER]` 探针由 Agent 代跑与凭据隔离冲突
- 背景：主人希望开发 Agent 直接运行 P01 及后续真实 Lark 探针，但任务清单明确将其标为 `[OWNER]`；AGENTS.md 规定 Agent 不得读取或使用 `lark-cli` 真实配置、令牌与真实会话 ID，INV-7 也要求业务凭据不进入 Agent 环境。
- 我看到的选项：A / 保持现有边界，由 OWNER 在本机运行已脱敏脚本，Agent 只接收脚本最终的脱敏结果并完成判定、提交与合并；B / 新增独立于 Agent 的 OWNER runner，由 OWNER 启动，runner 仅返回签名后的布尔结论和计数，再由 Agent 消费该证明
- 我倾向：A；无需引入新的可信组件，且不改变既有安全模型。若后续频繁运行，再单独设计 B。
- 阻塞了什么：P01 及其余 `[OWNER]` 探针的真实账号执行；脚本、测试、结果审核和分支管理不受阻塞。
- 回答：OWNER 明确授权本次由 Agent 代跑；使用仅存在于 `os.tmpdir()` 的临时 runner，真实凭据不读取、不打印，真实 ID 不进入仓库，外部写入只允许隔离测试会话和固定合成内容。

## 2026-10-27 C09 生产组合根缺少 OWNER 身份与会话发现来源
- 背景：C07 已实现可注入的 Connector → Ingest → Triage → Selftest → Agent plan 编排，但 `main.ts` 没有足够的冻结输入来构造生产 worker。当前 schema 未定义 OWNER open_id/tenant、DM 会话发现策略、机器人 ID、初始轮询窗口，也未定义专用 Codex 主登录文件如何从本机配置传给组合根；因此默认 CLI 只能使用空 worker。C09 的 `doctor` 已把 `runtime_worker_unconfigured` 设为安装硬失败，避免安装一个只持有租约但不处理消息的 LaunchAgent。
- 我看到的选项：A / 在仓库外本机配置中新增 `runtime.owner`、`runtime.lark.discovery`、批处理边界和专用登录路径等显式字段，schema 只验证结构，真实值永不入仓库；B / 全部改用 `IM_STEWARD_*` 环境变量，并由 user 身份的 Lark `/im/v1/chats` 发现 DM、与 `watch.groups.allow` 合并后轮询
- 我倾向：A；配置可审核、可做哈希绑定，也不会让 LaunchAgent 依赖大量易漂移的环境变量。登录路径仍只作为路径使用，不读取或输出凭据内容。
- 阻塞了什么：生产 `main.ts` 注入真实 shadow worker；因此阻塞真实 `run --once --shadow`、完整工作时段影子验收和 LaunchAgent 安装，不阻塞 C09 运维代码、测试和文档提交。
- 回答：选择 A；在仓库外本机配置中新增并校验生产 runtime 配置，纳入配置哈希与 OWNER 审核门。

## 2026-10-27 C09 完整工作时段 shadow 验收尚未实际运行
- 背景：C09 要求 shadow 模式连续运行至少一个完整工作时段；代码质量门、真实
  Seatbelt 自检、真实 Lark 只读轮询和真实 Codex 合成 turn 已通过，但至少 8 小时的
  连续运行尚未执行。
- 我看到的选项：A / 保持发布门，完成实际 8 小时验收后再合并；B / OWNER 明确豁免
  该时长门，允许继续合并，但不得把未运行的验收记录为实际通过
- 我倾向：A；完整工作时段能发现 token 过期、休眠恢复与长期日志问题。
- 阻塞了什么：C09 合并、LaunchAgent 生成与后续本机安装。
- 回答：选择 B；OWNER 要求假设测试成功并继续，不得因此卡住后续实施。本次只记录
  OWNER 豁免，不生成虚假的 8 小时通过证据。
