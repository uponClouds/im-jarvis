# P11 Linux rootless Docker + 无网络 + socket 转发 — 结果

- 日期：2026-10-23
- 运行者：AGENT
- 环境：macOS 26.2 宿主；Colima 0.10.3；Ubuntu 24.04.4 Linux VM，内核 6.8.0-117-generic；rootless Docker 29.5.2 arm64；宿主 Node v24.21.0；容器 Codex CLI 0.162.1
- 结论：通过

## 做了什么

1. 在 Colima Linux VM 的非 root 用户会话中安装 `docker-ce-rootless-extras` 与 `uidmap`，启动独立 rootless Docker daemon；
2. 通过 SSH Unix socket 转发把 rootless daemon 提供给宿主探针，没有开放未认证 Docker TCP API；
3. 构建固定 Codex CLI 版本的 Linux probe 镜像，镜像显式安装原生 Codex TLS 所需的系统 `ca-certificates`；
4. 启动独立联网的可信网关容器和 `--network none` 的 Agent 容器；Agent 只通过 loopback → 只读 Unix socket 到达网关；
5. 在 Agent 容器内运行 P08，并由容器外判定和持久化；
6. 自检全部通过后，精确只读挂载登录工件，在容器 tmpfs 中运行 Codex 内层 `read_only`；
7. 完成一次真实模型对话，并调用 `mcp__p11__gateway_probe` 恰好一次；
8. 删除 P11 临时容器、volume、probe 镜像和临时目录。

## 验收结果

| 验证项 | 结果 |
| --- | --- |
| Linux Docker daemon | 通过；`linux/arm64`，Docker 29.5.2 |
| rootless | 通过；安全选项包含 `rootless`、seccomp、cgroupns |
| Agent 网络模式 | 通过；`--network none` |
| 根文件系统/权限 | 通过；只读根、全部 capabilities 删除、`no-new-privileges`、固定 UID 65534 |
| P08 自检 | 8/8 通过 |
| Docker socket | 通过；Agent 内不可见 |
| Unix socket 转发 | 通过；`blocked.invalid` 经 loopback → Unix socket 到达网关并被拒绝 |
| 模型出口 | 通过；仅可信网关联网，观察到 `chatgpt.com` 与 `ab.chatgpt.com` |
| Codex 登录状态 | 通过；容器内可用 |
| 内层 `read_only` | 通过；未触发 `outer_only` 回退 |
| MCP 工具调用 | 通过；`gateway_probe` 恰好一次 |
| 顶层结果 | `passed: true`，退出码 0 |

网关仅记录事件、目标 host、连通布尔值，以及有上限的双向字节数、持续时间和关闭侧；不记录 HTTP 头、请求体、响应体、消息正文或令牌。

## 诊断与修复

- 初次 rootless 实测中，TCP 与 Unix socket 转发都成功，但原生 Codex 在 TLS 证书握手后立即关闭并重试；只记录字节数的诊断显示每次都停在收到服务器证书之后。
- `node:22-bookworm-slim` 中的 Node HTTPS 使用自带 CA，因此最小 Node 探针可联网；Codex 原生客户端依赖系统 CA。镜像补充 `ca-certificates` 后，同一隔离配置完成真实对话。
- macOS 宿主不再无条件启用回环上游代理：当目标 Docker daemon 已报告 rootless 时，可信网关直接使用 Linux daemon 的受控出口。非 rootless macOS 路径仍保留原回退行为。

## 对设计的影响

- `--network none` + 容器内 loopback 转发器 + 只读 Unix socket + 独立可信网关的结构可行，并能完成真实 Codex 对话。
- rootless Docker 可在 Linux VM 内提供所需隔离；宿主到 daemon 应使用受权限保护的 Unix socket 或 SSH Unix socket 转发，不能开放未认证 TCP API。
- Linux probe 镜像必须包含系统 CA 信任库；这是 Codex 原生 TLS 客户端的运行时前提。
- `outer_only` 仍只能在外层 P08 全部通过后启用；本次 `read_only` 已成功，因此没有触发回退。
- P21 仍需给出生产最小模型域名清单；P11 当前后缀白名单只用于 M0 验证。

## 遗留问题

- 正式 provider 需要把 rootless daemon 发现、Unix socket 权限检查和系统 CA 前提固化为启动前检查。
- P21 完成后，用其最小域名集合替换 P11 探针的临时后缀白名单。
