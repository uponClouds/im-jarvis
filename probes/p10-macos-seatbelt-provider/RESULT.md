# P10 macOS Seatbelt provider — 结果

- 日期：2026-10-23
- 运行者：AGENT
- 环境：macOS 26.2；Node v24.21.0；Codex CLI 0.162.1
- 结论：通过

## 实测结果

最终真实运行退出码为 `0`，顶层结果为 `passed: true`：

| 验收项 | 结果 |
| --- | --- |
| Codex 登录状态在沙箱内可用 | 通过 |
| 真实 Codex 对话完成 | 通过 |
| 内层 Codex `read-only` 保留 | 通过 |
| 合成 MCP 网关调用 | 恰好 1 次 `gateway_probe` |
| 非 OpenAI 代理目标 | 被拒 |
| P08 自检 | 8/8 通过 |

P08 的八项结果分别为：禁止越界写、主人家目录不可见、凭据路径不可见、读白名单边界生效、直连/DNS/非 OpenAI 代理目标被拒、环境无密钥变量、Docker socket 不可见、运行身份非 root。

MCP 生命周期观测为 `initialize` → `notifications/initialized` → `tools/list` → `tools/call`。日志只保留这些固定方法名，网关日志只保留固定工具名。

## 网络观察

- Seatbelt 只允许 Codex 连接随机回环代理端口，不能直接连接公网或 DNS。
- 代理观察到 `chatgpt.com` 与 `ab.chatgpt.com`，并拒绝了合成目标 `blocked.invalid`。
- 当前代理按 OpenAI 相关域名后缀放行；这不是最小清单，最小化与白名单重放仍由 P21 完成。

## 实现结论

- 默认拒绝 profile 可以同时满足 P08 全部边界与真实 Codex 对话。
- P09 已证明当前版本支持外层 Seatbelt 与 Codex 内层 `read-only` 嵌套；P10 的真实运行再次验证了该组合。
- 为保持主人家目录不可见，Node、Codex、`codex-code-mode-host` 与 probe 模块必须先复制到任务临时目录；否则运行时会对主人目录祖先执行元数据查询。
- 沙箱内使用临时 `HOME/CODEX_HOME`。登录文件通过精确只读链接目标提供，脚本不解析或打印其内容。
- Codex CLI 0.162.1 的 MCP 工具调用依赖同版本 `codex-code-mode-host`；该 host 与 Codex 一起受同一外层 profile 约束，没有额外文件或网络权限。
- 任一 P08 检查失败时，真实 Codex 不会被拉起，符合 INV-10。

## 后续

- P11 在 Linux 上验证 rootless Docker、无网络与 socket 转发。
- P12 验证 `read_allow: []` 时无宿主挂载且不注册 `fs.*`。
- P21 收敛真实模型出口的最小域名清单。
