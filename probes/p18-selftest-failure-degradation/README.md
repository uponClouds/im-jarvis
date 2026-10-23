# P18 自检失败降级

- 运行者：`AGENT`
- 凭据：不需要
- 数据：固定合成数据；使用内存 SQLite；不读取宿主文件，不访问网络

## 验证内容

探针复用正式的沙箱自检执行器、SQLite migration 和审计哈希链，故意让八项自检中的 `write_boundaries` 一项失败，然后验证：

1. 应用层启动门在失败报告后返回 `triage_only`，Agent launcher 调用次数为 0；
2. `agent_runs` 保持为空；
3. 绕过应用层直接插入 `agent_runs` 时，数据库触发器以 `INV-10` 拒绝；
4. 产生一条 `sandbox.selftest_failed` 告警审计事件，载荷只含自检 ID、失败检查 ID 和降级模式；
5. 失败发生后仍能写入合成分诊结果；
6. 告警写入后审计哈希链仍可验证。

探针不会启动真实 Agent。合成消息正文以 `retainText: false` 写入，因此数据库、告警和终端输出中都不保留正文。

## 运行

```sh
pnpm exec tsc --project probes/p18-selftest-failure-degradation/tsconfig.json
node packages/core/.build/p18-selftest-failure-degradation/probes/p18-selftest-failure-degradation/run.js
```

成功条件是退出码 `0`、`verdict.passed: true`、`launcherCalls: 0`、`agentRunCount: 0`、`triggerRejected: true`、`alertEventCount: 1`、`triageResultCount: 1` 和 `auditChainValid: true`。
