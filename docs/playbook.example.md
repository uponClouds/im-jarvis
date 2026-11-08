# Jarvis 手册（示例）

<!--
复制到配置文件旁边的 playbook.md（或配置里 owner.playbook_file 指定的位置），按你的实际情况改写。
每次处理消息时 Jarvis 都会重新读取，改完立刻生效。最多读前 8000 字，写要点即可。
这里的内容会交给大脑（和它委派的 Codex），不要写密钥、密码、令牌。
不想从零写：在 Bot 私聊里说「去熟悉一下我的环境，整理一份手册」，Jarvis 会整理后发卡片请你采纳，
采纳的条目写在同目录的 playbook.learned.md；这个文件留给你自己的约定，冲突时以这里为准。
-->

## 去哪查什么

- 线上 / 国内站服务指标（QPS、延迟、错误率）：Grafana「示例-国内站概览」面板；命令行可用 `curl` 查内部 Prometheus（示例地址：http://prometheus.example.internal）。
- 压测结果：仓库 example-org/loadtest 的 `reports/<日期>/summary.md`；当天是否跑过看该仓库最近的提交。
- 语音服务日志：`kubectl -n voice logs deploy/voice-service --since=1h`（集群上下文 example-cn）。
- 发布 / CI 状态：GitHub Actions；发布记录在 example-org/deploy 的 `CHANGELOG.md`。
- 设计文档：飞书知识库「示例-技术方案」空间。

## 谁负责什么

- 语音服务：我（主人）负责；压测由同事甲执行。
- 网关与认证：同事乙。

## 回复约定

- 指标类问题：先查到数据再回复，附上来源（面板名或文件路径）和时间。
- 查不到或数据异常：说明查了哪里、看到了什么，不要猜。
- 对外承诺上线时间、资源、预算前先问我。
