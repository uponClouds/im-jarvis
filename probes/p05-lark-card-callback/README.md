# P05 机器人卡片按钮回调（长连接）

- 运行者：`OWNER`
- 前置：P22 已启用 bot、`card.action.trigger` 回调和长连接；OWNER open_id 已知；
  OWNER 已先向 bot 发过消息并建立测试私聊
- 写操作：bot 向 OWNER 测试私聊发送 1 张合成审批卡片
- 凭据：OWNER 本机 `lark-cli` 专用 profile

## 验证流程

1. 脚本先启动 `card.action.trigger` bot 长连接并等待 ready marker；
2. 生成一次性随机 nonce，发送一张 Card 2.0 合成审批卡片；
3. OWNER 在客户端连续点击同一个按钮两次；
4. 第一次回调必须同时匹配 OWNER open_id、卡片 message ID 和 nonce；
5. 同 nonce 的第二次回调必须被内存门识别为重复并拒绝；
6. 最终只输出布尔结论、计数和耗时。

事件消费者通过 jq 只保留 `event_id`、`operator_id`、`message_id`、
`action_tag`、`action_value`。这些值仅在内存中校验，最终输出不含真实 ID、nonce、
token、card content 或消息正文。脚本不会调用卡片更新 API。

卡片采用 Card 2.0、blue header、一个合成说明块、同意/拒绝两个按钮和灰色辅助
说明。主按钮为 `primary_filled`，拒绝按钮为 `danger`；两个 callback behavior 都绑定
同一个一次性 nonce。

## OWNER 确认与运行

运行命令即表示 OWNER 已确认 bot 将向 `P05_OWNER_CHAT_ID` 对应的既有 OWNER 测试
私聊发送上述固定卡片。`P05_OWNER_OPEN_ID` 只用于核验回调操作者，不用于新建私聊；
这是为了兼容 Lark 不允许当前 bot 通过 open_id 主动发起该私聊的限制。不要在其他
账号或真实同事会话运行。

```sh
pnpm exec tsc --project probes/p05-lark-card-callback/tsconfig.json

IM_STEWARD_OWNER_CONFIRMED=P05 \
P05_OWNER_OPEN_ID='<owner-test-open-id>' \
P05_OWNER_CHAT_ID='<existing-owner-bot-chat-id>' \
LARK_PROFILE='<owner-test-profile>' \
node packages/core/.build/p05-lark-card-callback/probes/p05-lark-card-callback/run.js
```

看到 stderr 的 card-sent 提示后，在三分钟内点击同一个按钮两次。

## 通过标准

- 卡片发送成功且回调通过本机长连接到达；
- 操作者、message ID、nonce 均匹配；
- 第二次点击被识别为重复，未再次接受；
- `relevantEventCount` 为 2，`verdict.passed` 为 `true`。
