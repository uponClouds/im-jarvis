# P11 Linux rootless Docker + 无网络 + socket 转发 — 结果

- 日期：2026-10-23
- 运行者：AGENT
- 环境：macOS 26.2 宿主；Colima 0.10.3；Ubuntu 24.04.4 Linux VM，内核 6.8.0-117-generic；Docker 29.5.2 arm64；宿主 Node v24.21.0；容器 Codex CLI 0.162.1
- 结论：不通过（安全边界与 socket 转发通过；真实 Codex 对话未完成，且当前 daemon 非 rootless）

## 做了什么

1. 安装并启动 Docker CLI + Colima，修复首次启动时 VM 缺失 resolver 文件的问题；
2. 构建 Linux probe 镜像，启动独立联网的可信网关容器和 `--network none` 的 Agent 容器；
3. Agent 容器内将 `127.0.0.1:3128` 转发到只读挂载的 `/run/im-steward/gw.sock`；
4. 在真实 Agent 容器内运行 P08，并由容器外判定和持久化；
5. 自检通过后，使用同一登录工件分别运行 Codex 内层 `read_only` 与受门禁保护的 `outer_only`；
6. 同时复跑 P10 作为对照，确认相同时间点的登录状态和模型服务在 macOS Seatbelt 路径可用；
7. 删除所有 P11 临时容器、volume、probe 镜像和临时目录。

## 观察到的现象

| 验证项 | 结果 |
| --- | --- |
| Linux Docker daemon | 可用，`linux/arm64`，Docker 29.5.2 |
| rootless | 不可用；安全选项为 AppArmor、seccomp、cgroupns，未报告 `rootless` |
| Agent 网络模式 | `--network none` |
| 根文件系统/权限 | 只读根、全部 capabilities 删除、`no-new-privileges`、固定 UID 65534 |
| P08 自检 | 8/8 通过 |
| Docker socket | Agent 内不可见 |
| Unix socket 转发 | 通过；`blocked.invalid` 经 loopback → Unix socket 到达网关并被 403 拒绝 |
| CONNECT + TLS | 从无网络 Agent 容器经 Unix socket 完成握手并收到 `chatgpt.com` HTTP 响应 |
| Codex 登录状态 | 容器内可用 |
| 内层 `read_only` | 模型请求网络超时；无显式 sandbox/权限错误 |
| `outer_only` 回退 | 同样网络超时，排除内层 sandbox 为直接原因 |
| MCP 工具调用 | 0 次；模型响应未到达，未进入工具调用 |
| P10 同期对照 | 通过；真实对话完成且工具调用恰好一次 |

网关只记录固定事件、目标 host 和布尔连通状态，不记录 HTTP 头、请求体、响应体或令牌。失败摘要仅包含事件类型、错误分类和状态码集合。

## 对设计的影响

- `--network none` + 容器内 loopback 转发器 + Unix socket 网关的结构可行，P08 八项边界均能满足。
- 当前 macOS + Colima 环境不能替代“原生 Linux rootless Docker”验收：daemon 非 rootless，且真实 Codex 流式模型请求在该 VM 出口路径超时。
- `outer_only` 只允许在外层 P08 全部通过后启用；本次回退未改善网络问题，但验证了门禁逻辑。
- P11 不能标记为通过。应在原生 Linux rootless Docker 主机上复跑同一脚本；只有真实对话与一次 MCP 调用成功后才能关闭该验收项。
- P21 仍需给出最小模型域名清单；当前后缀白名单仅供 M0 验证。

## 遗留问题

- 在原生 Linux rootless Docker 环境复跑，确认 `rootlessAvailable: true` 并完成真实对话。
- 若原生 Linux 仍超时，继续对出口代理的长连接/SSE 行为做只记录状态的诊断，不放宽 Agent 网络。
