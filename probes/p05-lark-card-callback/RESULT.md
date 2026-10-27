# P05 机器人卡片按钮回调（长连接）— 结果

- 日期：2026-10-26
- 运行者：OWNER 明确授权，由开发 Agent 在 OWNER 本机代为执行并点击测试卡片
- 环境：Lark International；`lark-cli` 1.0.98；Lark 147.0.7727.149
- 结论：通过

## 验收结果

| 验证项 | 结果 |
| --- | --- |
| bot 卡片发送成功 | 是；复用 OWNER 已建立的 bot 私聊 |
| 长连接回调到达 | 是 |
| 操作者匹配 OWNER | 是 |
| 回调绑定原卡 message ID | 是 |
| 一次性 nonce 匹配 | 是 |
| 重复点击被拒绝 | 是 |
| 相关回调数 / 被拒无关事件数 | 2 / 0 |
| 总耗时 | 29,350 ms |
| `verdict.passed` | `true` |

## 对设计的影响

- 长连接 `card.action.trigger` 可作为 INV-9 的主人指令入口，但执行门必须同时绑定
  OWNER 用户 open_id、原卡 message ID 和一次性 nonce，并拒绝 nonce 重用。
- OWNER open_id 必须从已验证认证状态的 `identities.user.openId` 获取；不得递归选取
  任意 open_id，否则可能误取 bot 身份。
- bot 发送卡片时复用 OWNER 已主动建立的 p2p `chat_id`。本环境中通过 OWNER open_id
  主动创建 bot 私聊会返回 `230013`，不应作为默认发送路径。

## 遗留问题

- 无。

> 只复制脱敏汇总。不得粘贴事件原文、token、nonce、card content、真实消息/会话/
> 用户 ID、profile 内容或公司域名。
