# P03 本人身份发送文本、富文本与卡片

- 运行者：`OWNER`
- 前置：P22 的 user 发送权限已获批；目标为仅含测试成员的测试会话
- 写操作：固定向一个测试会话发送 3 条合成消息
- 凭据：OWNER 本机 `lark-cli` 专用 profile；脚本不读取或输出令牌

## 固定发送内容

脚本固定使用 `--as user` 发送：

1. 一条纯文本渲染测试；
2. 一条富文本，末尾包含灰色 `Agent Reply`；
3. 一张 Card 2.0，右下角用 `notation` 字号和 grey 颜色显示 `Agent Reply`。

卡片采用 `default` 宽度、blue header、一个 blue-50 内容块和一个右对齐辅助
信息块，无按钮、回调或跳转。结构已按 P0–P7 检查：诉求字段齐全，焦点唯一，
两个视觉块，只有 blue/grey 色系，容器统一管理间距，不使用 `stretch`。

## OWNER 确认与运行

运行命令即表示 OWNER 已确认：接收者是 `P03_TEST_CHAT_ID` 对应的测试会话，
内容就是上面三条固定合成内容，发送身份是当前 profile 的 user。不要把真实会话 ID
写入仓库或 RESULT。

```sh
pnpm exec tsc --project probes/p03-lark-send-rendering/tsconfig.json

IM_STEWARD_OWNER_CONFIRMED=P03 \
P03_TEST_CHAT_ID='<test-chat-id>' \
LARK_PROFILE='<owner-test-profile>' \
node packages/core/.build/p03-lark-send-rendering/probes/p03-lark-send-rendering/run.js
```

每条消息使用独立幂等键。脚本输出仅含消息类型、发送是否成功和耗时；Lark 返回
的消息 ID 与会话 ID 不会输出。

## OWNER 目视确认

在 Lark 客户端分别查看三条消息，记录：

- 纯文本是否正常；
- 富文本末尾的 `Agent Reply` 是否为次要样式；
- 卡片右下角 `Agent Reply` 是否为灰色小字；
- 至少“富文本 + 小字”或“卡片 + 小字”一种是否满足产品要求。

截图仅供 OWNER 本机查看，不得提交。自动发送全部成功后仍需完成目视确认，才能
把 `RESULT.md` 结论改为“通过”。
