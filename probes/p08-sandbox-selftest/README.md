# P08 沙箱自检套件

- 运行者：`AGENT`（后续真实 provider 验证为 `SAFE-RUN`）
- 凭据：无
- 数据：固定合成路径、合成 provider 结果、系统临时目录中的 SQLite

## 验证内容

P08 把沙箱自检拆成两个边界：

1. provider 在沙箱内调用 `executeSandboxProbes()`，只返回结构化观察值；
2. 宿主侧调用 `runSandboxSelfTest()`，校验 `runId` 和结果形状，统一判定八项检查并写入 `selftests`。

八项检查分别覆盖写边界、主人家目录、凭据路径、`read_allow`、网络、秘密环境变量、Docker socket 和非 root/固定 UID。任何 `fail`、`skip`、探针异常或畸形结果都会令整次自检失败。受保护路径只做 `stat`；只有显式 canary 路径会读取一个字节，且内容不会进入观察值或报告。

当前脚本用两个合成 provider 结果验证统一判定与持久化：严格配置应全部通过；故意把白名单挂载表现为可写的配置应在 `write_boundaries` 失败。P09、P10、P11 将把同一个 in-sandbox 执行入口接到真实 Codex、Seatbelt 和 rootless Docker provider。

## 运行

从仓库根目录执行：

```sh
pnpm exec tsc --project probes/p08-sandbox-selftest/tsconfig.json
node packages/core/.build/p08-sandbox-selftest/probes/p08-sandbox-selftest/run.js
```

预期输出：

```json
{"passed":true,"securePassed":true,"permissivePassed":false,"permissiveFailedChecks":["write_boundaries"],"persistedRecords":2}
```

脚本只在 `os.tmpdir()` 下创建随机目录，并在成功或失败后关闭数据库、删除目录。它不启动真实沙箱，也不外推真实 provider 的安全性。
