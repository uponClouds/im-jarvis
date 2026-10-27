# P14 “主人已发言则不抢答”

- 运行者：`OWNER`
- 前置：P01 的 user 身份历史读取可用
- 凭据：OWNER 本机 `lark-cli` 专用 profile
- 输出：布尔判定、查询次数与耗时；不含正文或真实 ID

## 验证方法

脚本开始后，OWNER 在仅含测试成员的测试私聊发送一条合成消息。脚本用 user 身份
轮询并在内存中按 OWNER open_id 找到该消息，然后用 API 返回的真实 `create_time`
构造三个确定性用例：

轮询使用官方 `/open-apis/im/v1/messages` 原始接口，因为 `+chat-messages-list` 的展示型
输出会把 `create_time` 格式化到分钟，无法验证毫秒级窗口边界。原始接口的秒级时间戳
会在内存中规范化为毫秒。

1. `sinceTs` 在消息前 1 ms：应判定已发言；
2. `sinceTs` 在消息后 1 ms：应判定未发言；
3. 合成当前时间恰为消息时间 + 15 分钟：`sinceTs` 等于消息时间，应判定已发言。

边界语义固定为包含起点：`message.create_time >= sinceTs`。这样无需让 OWNER 等待
15 分钟，同时仍以真实 Lark 时间戳验证解析与判断链路。

## 运行

```sh
pnpm exec tsc --project probes/p14-owner-activity/tsconfig.json

P14_TEST_CHAT_ID='<test-private-chat-id>' \
P14_OWNER_OPEN_ID='<owner-open-id>' \
LARK_PROFILE='<owner-test-profile>' \
node packages/core/.build/p14-owner-activity/probes/p14-owner-activity/run.js
```

看到 stderr 的 ready 提示后，在两分钟内发送一条合成消息。真实 chat/open ID 只放
当前终端环境变量，不要写进仓库或 RESULT。脚本解析 CLI 原始响应时会立即丢弃正文
和显示名，最终不输出 message ID、sender ID 或时间戳原值。

## 通过标准

- OWNER 合成消息被轮询观察到；
- 窗口内为 `true`，窗口外为 `false`；
- 恰好 15 分钟边界为 `true`；
- 输出查询耗时，`windowMs` 为 900000；
- `verdict.passed` 为 `true`。
