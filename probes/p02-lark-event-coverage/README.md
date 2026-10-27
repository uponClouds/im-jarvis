# P02 事件订阅能否覆盖主人私聊

- 运行者：`OWNER`
- 前置：P22 的 `im.message.receive_v1` 长连接配置已完成；P01 的 user 轮询可用
- 凭据：OWNER 本机 `lark-cli` 专用 profile
- 输出：三个场景的事件/轮询布尔值和延迟；不含正文、sender 或真实 ID

## 测试场景

准备三个互不相同、仅含测试成员的会话：

1. 测试账号与主人之间的私聊；
2. 已加入测试应用 bot 的测试群；
3. 未加入测试应用 bot 的测试群。

脚本先启动 `im.message.receive_v1` bot 长连接，看到 CLI 的 ready marker 后才提示
OWNER 发消息。随后用 user 身份调用官方只读消息历史 API 轮询三个会话，按消息 ID
在内存中关联事件与轮询发现时间。这里不使用 `+chat-messages-list` 的展示层输出，
因为它会把 `create_time` 格式化到分钟，无法计算事件/轮询延迟。事件消费者固定用
jq 投影，只接收 `chat_id`、`message_id`、
`create_time`；消息正文不会进入探针事件缓冲区。

## 运行

```sh
pnpm exec tsc --project probes/p02-lark-event-coverage/tsconfig.json

P02_OWNER_P2P_CHAT_ID='<test-owner-p2p-chat-id>' \
P02_GROUP_WITH_BOT_CHAT_ID='<test-group-with-bot-id>' \
P02_GROUP_WITHOUT_BOT_CHAT_ID='<test-group-without-bot-id>' \
P02_SEND_WINDOW_SECONDS=120 \
P02_EVENT_GRACE_SECONDS=10 \
LARK_PROFILE='<owner-test-profile>' \
node packages/core/.build/p02-lark-event-coverage/probes/p02-lark-event-coverage/run.js
```

stderr 出现固定的 listener-ready 提示后，测试账号立即在三个会话各发送一条合成
文本。测试窗口默认 120 秒，三条都被轮询发现后再等待 10 秒事件宽限期。不要在
真实同事会话中运行。

## 输出解释

- `eventObserved`：bot 长连接是否收到与轮询发现的同一消息；
- `eventDelayMs`：事件到达相对消息创建时间的延迟；
- `pollDelayMs`：轮询首次发现相对消息创建时间的延迟；
- `ownerP2pRealtimeCovered`：主人私聊能否被实时事件覆盖；
- `recommendation`：三种场景全覆盖为 `event`，全不覆盖为 `poll`，部分覆盖为
  `mixed`。

P02 不预设事件一定覆盖主人私聊；通过条件是三个测试消息均被 user 轮询发现，
事件覆盖矩阵与推荐策略明确，且 `verdict.passed` 为 `true`。
