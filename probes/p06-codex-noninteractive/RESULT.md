# P06 Codex 非交互与结构化输出 — 结果

- 日期：2026-10-22
- 运行者：AGENT
- 环境：macOS 26.2；Node v24.21.0；Codex CLI 0.162.1
- 结论：通过

## 做了什么

1. 使用同一个固定合成任务和 JSON Schema，分别运行 `codex exec` 与 `codex app-server`。
2. `codex exec` 使用临时会话、只读沙箱和 `approval_policy="never"`，验证结构化输出与 JSONL 事件流。
3. 以不存在的命令行参数触发确定性失败，再以 100 ms 宿主超时终止一个合成任务，验证退出语义。
4. 通过 app-server 的 stdio JSONL 协议完成初始化、创建临时 thread、启动 turn 和接收完成通知。
5. 让一个合成任务请求写入临时标记文件；宿主回复 `decline`，并检查文件未创建。
6. 启动一个合成长任务后调用 `turn/interrupt`，检查最终状态为 `interrupted`。
7. 全程只汇总事件名称、计数、退出码、信号、状态和布尔结论；没有记录事件负载或模型正文。临时目录在结束时清理。

## 观察到的现象

| 能力 | `codex exec` | `codex app-server` |
| --- | --- | --- |
| 固定 Schema 输出 | 通过 | 通过 |
| 事件流 | stdout JSONL；本次有 `thread.started`、`turn.started`、`item.completed`、`turn.completed` 各 1 条 | stdio JSONL 请求/响应/通知；本次 3 个 thread、3 个 completed turn |
| 成功判定 | 退出码 `0` | `turn/completed` 且 status=`completed` |
| 确定性失败 | 无效参数退出码 `2` | 请求错误或 turn status=`failed`（本次未专门触发失败 turn） |
| 超时/取消 | 宿主超时后发送 `SIGTERM`；结果为无退出码、outcome=`timeout` | `turn/interrupt`；最终 status=`interrupted` |
| 宿主交互式拒绝审批 | 本次以 `approval_policy="never"` 禁止审批，不依赖交互式回调 | 收到 1 次 `item/commandExecution/requestApproval` 并回复 `decline` |
| 被拒绝操作的副作用 | 不适用 | 审批请求 1、拒绝 1、标记文件不存在 |
| 会话模型 | 单次有界进程 | 长驻进程，可管理多个 thread/turn |

退出语义足以区分本次三类结果：

- 成功：exit code `0`；
- 失败：exit code `2`；
- 超时：exit code `null`、signal `SIGTERM`，且由宿主记录 `timedOut=true`。

事件汇总没有包含负载。app-server 观察到的控制类事件包括 `thread/started`、`turn/started`、`turn/completed`、`item/started`、`item/completed` 和审批请求；`codex exec` 使用点分隔事件名，app-server 使用斜杠分隔 method 名。

## 推荐选择

主实现选择 `codex app-server`，理由是 im-steward 需要在 Agent 运行期间由宿主接收并拒绝审批、流式观察生命周期、精确取消单个 turn；这些都是 app-server 的原生请求/响应能力。

保留 `codex exec` 作为有界的一次性探针、CI 契约测试或故障诊断入口。它的进程退出语义清晰，但不适合作为需要多轮控制与交互审批的主适配器。

## 对设计的影响

- 需要修改完整设计文档的哪一节：后续实现 Agent Adapter 时，将 `docs/DESIGN-FULL.md` 第 5 节“对比后择一”收敛为“主路径 app-server，exec 用于探针/契约测试”。
- 需要新增或调整的任务：后续 Codex Adapter 任务应实现 initialize/initialized、thread/start、turn/start、turn/interrupt、审批请求拒绝和逐 turn Schema 校验；同时固定并回归测试兼容的 Codex CLI 版本。
- 新的风险或假设：app-server 当前标记为 experimental，事件和 Schema 可能随 Codex 版本变化；必须由适配层隔离，并以契约测试覆盖升级。

## 遗留问题

- P07 继续验证 Codex 内置 shell、文件修改等能力是否能在外层沙箱与网关策略下被完整约束。
- P09 决定 Codex 自带只读沙箱与外层 Seatbelt/容器的嵌套方式。
- P19 验证任务级登录状态注入和回收；本探针只使用现有登录状态，没有读取或复制凭据文件。
