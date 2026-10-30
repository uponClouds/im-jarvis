# AGENTS.md — im-jarvis

你是这个仓库的开发 Agent。先读完本文件和 `docs/ARCHITECTURE.md`，再开始工作。

## 项目是什么

im-jarvis 是主人的个人 IM 助手：读取 Lark 私聊与群聊，由中央大脑（Pi + DeepSeek）
理解并决定如何处理，必要时委派给专业 Agent（首个为 Codex CLI），在授权范围内以
主人身份回复，或交由主人确认。所有外部副作用都经 Capability Hub 在 Agent 之外强制
策略与审批。

## 不可削弱的安全规则

`docs/ARCHITECTURE.md` 第 3 节的 R1–R6 是不变量。任何改动都不得削弱它们；若需求与之
冲突，**停下来问主人，不要自行取舍**。

## 开发硬规矩

1. **测试先行**：先写会失败的测试并确认它失败，再写实现。`kernel` 的 policy、
   approval、audit，`hub` 的策略流水线，`sandbox` 的自检，改动时必须附带「修复前会
   失败」的测试。
2. **只用合成数据**：仓库中不得出现真实会话 ID、open_id、邮箱、令牌、公司域名、家
   目录路径。`pnpm check` 会运行 `scripts/check_private_data`，命中即失败。
3. **不得读取、打印、提交任何真实凭据**，包括但不限于 Codex 登录文件、Lark 应用与
   用户令牌、`DEEPSEEK_API_KEY` 等模型密钥、`~/.ssh`、`.env`。需要真实凭据的步骤由
   主人本人运行，你只负责写脚本与运行说明。
4. **不写仓库之外的位置**，除 `os.tmpdir()` 下用 `mkdtemp` 创建的目录，且测试结束必须
   清理。
5. **测试不联网**。模型、Lark、GitHub 一律用假实现或录制的合成数据。
6. **不拼接 shell 字符串**。子进程一律 `execFile` / `spawn` + 参数数组，禁止 `shell: true`。
7. **日志与审计不得含消息正文、令牌**，统一经 `redact()`。
8. **依赖方向**：`app → 插件 → kernel`；插件之间不得互相 import，只依赖 `kernel` 的接口。
   跨包引用必须通过 workspace 包名，不得用 `../../other-package/src` 相对路径。
9. **新增依赖要说明理由**，偏好少而稳的依赖。已批准：`@earendil-works/pi-agent-core`、
   `@earendil-works/pi-ai`、`yaml`、TypeBox（与 Pi 使用的版本一致）、`vitest`、`typescript`、`eslint`。
10. **不要放宽默认值**：默认监听范围为空、未登记能力不暴露、无法定级按更高等级。放宽
    必须由主人明确提出。
11. **规格不明确就停**，向主人提问，不要猜。

## 技术栈与命令

- 存储用 Node 内置 `node:sqlite`；不需要构建，Node 直接运行 `.ts`（只用可擦除的 TS 语法）。

- Node 22.19+、TypeScript（`strict`、`noUncheckedIndexedAccess`）、pnpm workspaces、
  vitest、eslint。
- `pnpm install`
- `pnpm test`　`pnpm lint`　`pnpm typecheck`
- `pnpm check`：以上全部 + `check_private_data`。**提交前必须通过。**

## 完成的定义

- 需求逐条满足，新增代码有测试；安全相关模块（见规矩 1）行覆盖率 ≥ 90%。
- `pnpm check` 通过。
- 未削弱 R1–R6。
