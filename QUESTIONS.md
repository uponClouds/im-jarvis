# QUESTIONS

开发 Agent 遇到规格不明确时在此追加，格式见 AGENTS.md 末尾。主人回答后在条目下追加「回答：」。

## 2026-10-22 T02 `auto` profile 与用户主目录的输入来源未定义
- 背景：`resolveProfile(active, { env, hostname })` 没有 `platform` 参数，但任务要求在未设置 `IM_STEWARD_PROFILE` 时使用由调用方传入的 `process.platform` 映射；任务也要求拒绝用户主目录及其父目录，但 `LoadOptions` 没有 `homeDir`。
- 我看到的选项：A / 约定使用 `env.IM_STEWARD_PLATFORM`（`darwin` → `mac-local`、`linux` → `linux-cloud`）和 `env.HOME`；B / 给 `LoadOptions` 显式增加 `platform: NodeJS.Platform` 与 `homeDir: string`，不把它们伪装成环境变量
- 我倾向：B，类型更清楚，也能保持纯函数；但这会修改任务中给定的 API，所以不能自行决定。
- 阻塞了什么：`resolveProfile` 的完整行为，以及 `read_allow` 对主目录/父目录的安全校验；因此阻塞 T02 实现。
- 回答：选择 A；使用 `env.IM_STEWARD_PLATFORM` 与 `env.HOME`。
