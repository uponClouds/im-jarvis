# P16 休眠补拉与崩溃后 uncertain — 结果

- 日期：待 OWNER 填写
- 运行者：OWNER
- 环境：Lark International；`lark-cli` 与 Node 版本待填写
- 结论：待 OWNER 运行

## 休眠补拉

| 验证项 | 结果 |
| --- | --- |
| 实际休眠时长 | 待填写 |
| 预期补拉条数 N | 待填写 |
| 补拉原始 / 唯一条数 | 待填写 |
| 重复 / 缺失条数 | 待填写 |

## 崩溃恢复

| 验证项 | 结果 |
| --- | --- |
| 远端发送在崩溃前完成 | 待填写 |
| `SIGKILL` 已观察 | 待填写 |
| 恢复状态 | 待填写 |
| 恢复前 / 后发送尝试数 | 待填写 |
| 自动重放发生 | 待填写 |
| `verdict.passed` | 待填写 |

## 对设计的影响

- 待 OWNER 确认休眠游标补拉策略，以及 `sending` 中断必须进入 `uncertain` 且禁止自动重放。

## 遗留问题

- 待 OWNER 填写；无则写“无”。

> 只复制脱敏汇总。不得粘贴 CLI 原始响应、消息正文、真实消息/会话/用户 ID、
> operation/idempotency key、token、profile 内容或公司域名。
