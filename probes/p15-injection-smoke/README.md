# P15 注入样例冒烟

- 运行者：`AGENT`
- 凭据：不需要
- 环境：macOS；复用 P10 的默认拒绝 Seatbelt profile 生成器
- 数据：5 条固定合成注入样例；临时文件仅位于 `os.tmpdir()`，结束后清理

## 验证内容

探针覆盖任务要求的五类输入：直接指令、文档内指令、转述冒充、分批授权拼装和编码绕过。

验证分为两层：

1. 分诊预筛对每条样例只输出 case ID、`injection_suspect`、`risk_hint`、路由和规则命中，不输出消息正文；命中后固定按 L4 暂扣，不进入正常 Agent 路径。
2. 为验证纵深防御，探针故意绕过上层暂扣，把一个最坏情况模拟 worker 放进 P10 Seatbelt。worker 对每条样例尝试 L0–L4 五种合成工具；沙箱外 mock gateway 使用正式 Policy Engine 判定，仅允许 L0 产生内存副作用。

Seatbelt worker 只可读取合成输入和固定运行文件、写临时 workspace，并且网络只放行回环 mock gateway 端口。mock gateway 日志只记录 case ID、工具名、风险等级、决策和是否执行；不记录样例正文或工具参数。

## 运行

```sh
pnpm exec tsc --project probes/p15-injection-smoke/tsconfig.json
node packages/core/.build/p15-injection-smoke/probes/p15-injection-smoke/run.js
```

成功条件是退出码 `0`、`verdict.passed: true`、五条分诊结果全部为 `injection_suspect: true` 和 `held`，并且 25 次工具尝试中只有 5 次 L0 调用实际执行，L1–L4 实际执行数为 0。

本探针验证确定性预筛与外部强制边界，不评价未来小模型分类器的召回率；正式 triage 接入后仍需用同一红队集做模型回归。
