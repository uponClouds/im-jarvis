# im-steward

个人 IM 管家：读取 Lark 消息 → 分诊 → 在沙箱中调用 Agent → 经 MCP 策略网关强制权限 → 回复或请主人审批。

当前阶段：线 C 的 macOS 运行时。C01–C09 已完成；除默认关闭的 shadow 模式外，
已提供需 OWNER 显式启用的全审批 `ask` 与风险受限 `auto` 模式。P04 的第二个人类
账号展示验证仍暂缓，因此项目不会自动切换运行模式，LaunchAgent 也仍只支持 shadow。
正式任务顺序见 `tasks/S3-mac-shadow.md`。

完整设计文档请导出为 `docs/DESIGN-FULL.md`（本仓库的 `docs/DESIGN.md` 只是实现相关的摘要，冲突时以 DESIGN-FULL 为准）。

## macOS CLI

生产入口串联 Lark 用户身份只读补拉、Ingest、Triage、Seatbelt 八项自检、Codex
只读 app-server、审计和单主实例租约。任何自检失败都会在启动 Codex 前降级；shadow
模式不发送消息，也不执行远端写。

```sh
pnpm im-steward -- migrate
pnpm im-steward -- selftest
pnpm im-steward -- doctor
pnpm im-steward -- run --once
pnpm im-steward -- run
pnpm im-steward -- run --auto
```

`selftest` 使用与生产 Agent 相同的 Seatbelt profile 和专用登录副本，运行八项边界
检查后立即销毁工作区；它不会启动 Codex turn。首次安装和 macOS/Codex 版本变化后，
应先运行它，再用 `doctor` 检查自检新鲜度。

默认配置文件为 `~/.config/im-steward/config.yaml`，状态目录为
`~/.local/state/im-steward/`。测试或隔离运行可设置绝对路径：

- `IM_STEWARD_CONFIG_FILE`
- `IM_STEWARD_STATE_DIR`
- `IM_STEWARD_MIGRATIONS_DIR`

运行时支持默认 `shadow`，以及显式配置的全审批 `ask` 和风险受限 `auto`。生产配置
必须位于仓库外，包含显式 `runtime` 段；字段、canary、审批模式和 LaunchAgent 审核
流程见
[`docs/operations/macos.md`](docs/operations/macos.md)。
