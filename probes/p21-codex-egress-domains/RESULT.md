# P21 出口代理域名清单 — 结果

- 日期：2026-10-26
- 运行者：OWNER 授权的 Agent runner
- 环境：macOS `26.6.2`；`codex-cli 0.162.1`；系统代理 fake-IP 模式
- 结论：通过

## 对话结果

| 验证项 | 结果 |
| --- | --- |
| 观察模式对话成功 | 是 |
| 观察到的 hostname 数 | 6 |
| 白名单模式对话成功 | 是 |
| 被拒新 hostname 数 | 0（最终通过轮次） |
| fake-IP 兼容开关 | 已显式启用，仅限 `198.18.0.0/15` |
| 代理绕过 | 否 |
| 临时目录清理 | 是 |
| `verdict.passed` | `true` |

## 最小 hostname 清单

```text
ab.chatgpt.com
chatgpt.com
sdmntprcentralus.oaiusercontent.com
sdmntpreastus2.oaiusercontent.com
sdmntprsouthcentralus.oaiusercontent.com
sdmntprwestus3.oaiusercontent.com
```

## 对设计的影响

- 当前版本的实测出口集合为上面 6 个 hostname；生产代理应精确匹配、默认拒绝，
  不使用通配后缀。
- 区域化 `oaiusercontent.com` hostname 的选择会随轮次变化。一次中间验证中，冻结
  白名单拒绝了两个未观察到的区域 hostname，Codex 仍通过其他已允许区域完成对话，
  证明未知域名可以安全拒绝。
- Codex 版本、认证方式或网络区域变化后必须重跑，不能把本次集合视为永久清单。

## 遗留问题

- 无。

> 只记录 hostname，不得记录 URL、路径、query、header、IP、token、auth JSON、
> Codex JSONL、真实文件路径或账号信息。
