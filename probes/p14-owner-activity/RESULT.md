# P14 “主人已发言则不抢答”— 结果

- 日期：2026-10-26
- 运行者：OWNER 明确授权，由开发 Agent 在 OWNER 本机代为执行
- 环境：Lark International；`lark-cli` 1.0.98
- 结论：通过

## 验收结果

| 验证项 | 结果 |
| --- | --- |
| OWNER 测试消息被观察到 | 是 |
| 窗口内判定 | `true` |
| 窗口外判定 | `false` |
| 恰好 15 分钟边界判定 | `true` |
| 窗口长度 | 900,000 ms |
| 查询次数 / 单次最终耗时 | 2 / 469 ms |
| `verdict.passed` | `true` |

## 对设计的影响

- `ownerActivity(conv, sinceTs)` 采用包含起点的 15 分钟窗口，即
  `message.create_time >= sinceTs`。
- 使用官方消息原始接口读取秒级 `create_time` 并在内存中规范化为毫秒；展示型快捷
  命令会把时间格式化到分钟，不适合窗口边界判断。

## 遗留问题

- 无。

> 不得粘贴 CLI 原始响应、消息正文、真实消息/会话/用户 ID、token 或公司域名。
