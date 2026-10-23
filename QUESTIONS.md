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
