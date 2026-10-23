# P11 Linux Docker provider

- 运行者：`AGENT`（`SAFE-RUN`）
- 凭据：Codex CLI 现有登录文件仅作精确只读挂载；脚本不读取、打印或落盘其内容
- 数据：固定合成提示、固定 canary、随机临时目录与 Docker 资源名

## 验证内容

探针构建一个固定 Codex CLI 版本的 Linux 镜像，并按以下顺序执行：

1. 查询 Docker daemon 的 Linux 平台、安全选项与 `rootless` 状态；
2. 启动独立的可信网关容器，由它在共享 volume 中创建 `/run/im-steward/gw.sock`；
3. 启动 `--network none` 的 Agent 容器，容器内转发器只监听 `127.0.0.1:3128`，并把连接转到该 Unix socket；
4. 在 Agent 容器中运行 P08 八项自检，结果只经标准输出交给容器外的 P08 判定器并写入临时 SQLite；
5. 只有 P08 全部通过时，才把登录文件精确只读挂载到 `/bootstrap/auth.json`，复制到容器 tmpfs 的临时 `CODEX_HOME`，再运行真实 Codex；
6. 先尝试内层 `read-only`；失败时仅在 P08 已通过的条件下回退为 `outer_only`；
7. 网关只允许 OpenAI 相关域名的 HTTP CONNECT，拒绝其他目标；最后删除容器、volume、镜像和临时目录。

Agent 容器固定使用非 root UID 65534、只读根文件系统、`--cap-drop ALL`、`no-new-privileges`、`--network none`、tmpfs 写目录及 CPU/内存/pids 上限。Docker socket 从不挂入 Agent。

在 macOS + 非 rootless Docker 上，可信网关通过 Docker `host-gateway` 到达一个只绑定宿主回环的短期白名单 CONNECT 出口；当 daemon 报告 rootless（包括 Colima Linux VM 内的 rootless daemon）或在原生 Linux 上运行时，网关默认直接连接上游。也可用不含用户名和密码的 `P11_UPSTREAM_PROXY_URL=http://host:port` 显式指定可信网关的上游 HTTP 代理。

## 运行

需要 Linux Docker daemon、可用的本地基础镜像拉取网络，以及 Codex 登录文件。脚本继承 `DOCKER_HOST`，因此可指向受权限保护的 rootless Unix socket；不得把 daemon 暴露为未认证 TCP API。脚本只对登录文件做 `stat` 和只读挂载，不解析内容。

镜像显式安装 `ca-certificates`，因为 Codex 原生客户端使用系统 CA 信任库；Node 基础镜像自身能发起 HTTPS 不代表原生 Codex 的 TLS 前提已经满足。

```sh
pnpm exec tsc --project probes/p11-linux-rootless-docker/tsconfig.json
node packages/core/.build/p11-linux-rootless-docker/probes/p11-linux-rootless-docker/run.js
```

成功条件是退出码 `0`、顶层 `passed: true`、P08 八项均为 `pass`，真实对话完成且 `gateway_probe` 恰好调用一次。`rootlessAvailable` 无论真假都必须记录；它是环境观测，不会被伪造成可用。

当前实测环境与未通过项见 `RESULT.md`。
