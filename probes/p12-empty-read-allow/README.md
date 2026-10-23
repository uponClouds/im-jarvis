# P12 空白名单启动

- 运行者：`AGENT`（`SAFE-RUN`）
- 凭据：不需要，也不挂载任何登录文件或业务凭据
- 数据：固定合成配置、随机容器名；不读取宿主文件内容

## 验证内容

探针用显式 `read_allow: []` 生成 Docker 启动参数与网关工具注册表，并执行以下检查：

1. 启动参数固定使用非 root UID 65534、只读根文件系统、`--cap-drop ALL`、`no-new-privileges`、`--network none`、tmpfs 写目录及 CPU/内存/pids 上限；
2. 空白名单时不生成 `--mount` 或任何 bind mount 参数；
3. 由可信侧读取 Docker inspect，仅保留 bind mount 数量与安全选项，不记录宿主路径；
4. 容器内只对 `/allow` 做 `stat`，确认该路径不存在；
5. 网关注册表在白名单为空时不包含 `fs.read`、`fs.list`、`fs.grep`；非空合成白名单的单元测试证明这些工具只在有显式读取根时注册；
6. 无论成功或失败，都删除探针容器。

Docker 自带的镜像层、容器根文件系统和 tmpfs 不属于宿主 bind mount。P12 的判定目标是宿主路径没有进入 Agent 文件系统视图。

## 运行

需要 Linux Docker daemon。脚本继承 `DOCKER_HOST`，可指向受权限保护的 rootless Unix socket；不得使用未认证 Docker TCP API。

```sh
pnpm exec tsc --project probes/p12-empty-read-allow/tsconfig.json
node packages/core/.build/p12-empty-read-allow/probes/p12-empty-read-allow/run.js
```

成功条件是退出码 `0`、顶层 `passed: true`、`hostBindMountCount: 0`、`allowPathVisible: false`，且 `filesystemTools` 为空。
