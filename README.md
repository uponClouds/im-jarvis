# im-steward

个人 IM 管家：读取 Lark 消息 → 分诊 → 在沙箱中调用 Agent → 经 MCP 策略网关强制权限 → 回复或请主人审批。

当前阶段：线 C 的 macOS shadow 运行时。M0 已完成 20/22 项，P04、P20 因缺少
外部账号/环境暂缓；核心骨架已完成。正式任务顺序见 `tasks/S3-mac-shadow.md`。

完整设计文档请导出为 `docs/DESIGN-FULL.md`（本仓库的 `docs/DESIGN.md` 只是实现相关的摘要，冲突时以 DESIGN-FULL 为准）。

## C01 CLI

C01 提供组合根、SQLite 迁移、审计链检查和单主实例租约。当前 worker 仍是合成空
实现；在 C02–C07 完成前，它不会读取 Lark 或启动 Codex。

```sh
pnpm im-steward -- migrate
pnpm im-steward -- doctor
pnpm im-steward -- run --once
pnpm im-steward -- run
```

默认配置文件为 `~/.config/im-steward/config.yaml`，状态目录为
`~/.local/state/im-steward/`。测试或隔离运行可设置绝对路径：

- `IM_STEWARD_CONFIG_FILE`
- `IM_STEWARD_STATE_DIR`
- `IM_STEWARD_MIGRATIONS_DIR`

在 C08 完成前，运行时会拒绝任何 `ask`、`auto` 或非 shadow 会话覆盖配置。
