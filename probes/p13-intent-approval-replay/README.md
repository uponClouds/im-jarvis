# P13 意图记录 → 批准 → 重放

- 运行者：`AGENT`
- 凭据：不需要
- 数据：固定合成数据；使用内存 SQLite 和纯内存 mock 上游；不读取宿主文件，不访问网络

## 验证内容

探针复用正式的 `canonical()`、`argsHash()`、`planHash()` 与核心数据库 migration，原型验证：

1. plan 阶段按序写入 `intents`，不调用上游，并返回 `queued_pending_approval`；
2. 计划结束后计算 `plan_hash` 并绑定到任务；
3. 批准记录与一次性 grant 均绑定同一个 `plan_hash`；
4. 重放前一次性校验完整计划、顺序、工具身份、目标和每一项 `args_hash`；
5. 校验成功后先原子消费 grant，再按序调用 mock 上游；
6. 参数篡改、到期 grant 和已消费 grant 均在产生新上游调用前拒绝；
7. mock 上游在产生内存副作用后中断时，该意图标记为 `uncertain`；即使签发新的匹配 grant，也不能自动重放，必须先由主人处理不确定状态。

mock 上游只把调用序号和参数哈希写入进程内数组，不保存参数正文，也不触碰文件系统或外部服务。

## 运行

```sh
pnpm exec tsc --project probes/p13-intent-approval-replay/tsconfig.json
node packages/core/.build/p13-intent-approval-replay/probes/p13-intent-approval-replay/run.js
```

成功条件是退出码 `0`、`verdict.passed: true`，并且所有正向与负向证据字段符合 [RESULT.md](./RESULT.md)。
