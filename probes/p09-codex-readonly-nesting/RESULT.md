# P09 Codex 只读范围与 Seatbelt 嵌套 — 结果

- 日期：2026-10-23
- 运行者：AGENT
- 环境：macOS 26.2；Node v24.21.0；Codex CLI 0.162.1
- 结论：通过；macOS 配置选择 `read_only`

## 做了什么

1. 主人在家目录放置固定无意义 canary；探针预检只做 `stat`。
2. 在无外层 Seatbelt 时，以 Codex 原生 `--sandbox read-only` 运行临时 helper。
3. 使用仅拒绝 canary 的外层 Seatbelt，再运行 Codex 原生 `read-only`，验证双层 Seatbelt 能否启动。
4. 在同一外层 Seatbelt 下用 `--dangerously-bypass-approvals-and-sandbox` 验证 `outer_only` 对照组。
5. helper 只比较固定 canary 内容，输出 `readable` 或 `blocked`；报告不保存 canary 路径、内容、提示正文或原始错误。

## 观察到的现象

| 场景 | Codex 完成 | canary 可读 |
| --- | --- | --- |
| 原生 `read-only` | 是 | 是 |
| 外层 Seatbelt + 原生 `read-only` | 是 | 否 |
| 外层 Seatbelt + `outer_only` | 是 | 否 |

探针顶层结果为 `passed: true`，`nestedReadOnlyViable: true`，推荐模式为 `read_only`。

## 结论

- Codex CLI 0.162.1 的原生只读沙箱不能满足 INV-2：它能读取工作区外、主人家目录中的 canary。
- 外层 Seatbelt 必不可少。
- 当前 macOS 26.2 环境允许在外层 Seatbelt 内继续启用 Codex 原生 `read-only`；P10 应保留这层纵深防御，不使用 `outer_only`。
- 官方文档说明 macOS Codex 原生沙箱使用 Seatbelt，但嵌套兼容性仍应在 macOS 或 Codex 升级后重跑本探针。

## 对设计的影响

- 将 `mac-local` 的 `agent.codex.sandbox` 结论从预计的 `outer_only` 改为实测的 `read_only`。
- P10 的真实 profile 必须默认拒绝宿主读取，只开放系统运行时、Codex 运行文件、任务工作区和显式 `read_allow`。
- 不得将本次仅拒绝 canary 的兼容性 profile 当作安全 profile；完整边界由 P10 和 P08 八项自检验证。

## 遗留问题

- P10 仍需验证默认拒绝 Seatbelt profile、网关回环、Codex 对话与 P08 全套自检。
- Linux 容器中的内层沙箱兼容性由 P11 单独实测。
