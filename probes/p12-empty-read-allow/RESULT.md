# P12 空白名单启动 — 结果

- 日期：2026-10-23
- 运行者：AGENT
- 环境：macOS 26.2 宿主；Colima 0.10.3；Ubuntu 24.04.4 Linux VM；rootless Docker 29.5.2 arm64；Node v24.21.0
- 结论：通过

## 做了什么

1. 用 `read_allow: []` 生成锁定的 Docker 启动参数和网关工具注册表；
2. 在 P11 已验证的 rootless Docker daemon 中启动无网络、只读根、固定非 root UID 的合成容器；
3. 从可信侧读取 Docker inspect，只统计显式宿主 bind mount；
4. 在容器内仅对 `/allow` 做 `stat`，不读取任何宿主文件；
5. 核对网关注册工具名，确认没有 `fs.*`；
6. 删除探针容器并检查无遗留资源。

## 观察到的现象

| 验证项 | 结果 |
| --- | --- |
| Linux Docker daemon | 通过；`linux/arm64`，Docker 29.5.2 |
| `read_allow` | 空数组 |
| 显式宿主 bind mount | 0 个 |
| 容器内 `/allow` | 不存在 |
| 网关工具 | 仅 `im.read_context`、`im.propose_reply` |
| `fs.read` / `fs.list` / `fs.grep` | 均未注册 |
| 网络 | `none` |
| 根文件系统 | 只读 |
| 运行身份 | UID 65534，非 root |
| 顶层结果 | `passed: true`，退出码 0 |

## 对设计的影响

- `read_allow: []` 可以直接映射为“没有 `/allow`、没有任何宿主 bind mount”，不需要创建空目录占位。
- `fs.*` 的注册必须由非空 `read_allow` 门控；不能只依赖工具运行时的路径拒绝。
- 正式 Docker provider 应从空挂载集合开始，再逐项添加已校验的白名单根；正式网关应从非文件工具集合开始，再在白名单非空时加入文件工具。
- P12 没有放宽 INV-2、INV-6 或任何默认策略。

## 遗留问题

- 正式 provider 实现时，应保留同样的启动参数与 inspect 回归测试。
- P18 继续验证自检失败时 Agent 完全不被拉起。
