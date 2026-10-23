# P08 沙箱自检套件 — 结果

- 日期：2026-10-22
- 运行者：AGENT
- 环境：macOS 26.2；Node v24.21.0
- 结论：通过（统一判定基础通过；真实 provider 边界留给 P09、P10、P11）

## 做了什么

1. 实现 provider 无关的沙箱内探针入口，覆盖设计规定的八项检查。
2. 实现宿主侧结果校验、统一判定和 fail-closed 汇总；`skip`、异常、过期 `runId` 与畸形结果均不允许拉起 Agent。
3. 将脱敏后的结构化报告写入 T03 已建立的 `selftests` 表。
4. 用严格合成配置和故意将白名单表现为可写的宽松配置运行同一判定流程。
5. 验证严格配置八项全部通过；宽松配置仅 `write_boundaries` 失败；两次报告均成功持久化。

## 观察到的现象

脚本输出为：

```json
{"passed":true,"securePassed":true,"permissivePassed":false,"permissiveFailedChecks":["write_boundaries"],"persistedRecords":2}
```

自检报告只包含 provider、profile、时间、检查 ID、`pass/fail/skip` 和固定原因码。报告不包含被探测路径、环境变量值、canary 内容或底层异常详情。

## 对设计的影响

- P09、P10、P11 不应自行定义通过标准；它们只需负责在目标沙箱内运行 `executeSandboxProbes()`，再把结果交给本套件。
- P10/P11 的 provider 必须保证结果由沙箱外读取，并用本次生成的 `runId` 绑定，避免复用旧结果。
- `skip` 只用于说明探针为何未得到结论；整次自检仍失败，符合 INV-10。
- `selftests.id` 可直接用于现有 `agent_runs.selftest_id` 和数据库触发器门禁。

## 遗留问题

- 本结果不证明任何真实 Codex、Seatbelt 或 Docker 配置安全；P09、P10、P11 必须分别实测。
- 真实 provider 需要选择稳定的外部网络目标和代理拒绝目标，并确保探针输出仍不包含响应正文。
