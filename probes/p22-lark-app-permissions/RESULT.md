# P22 Lark 国际版：自建应用与用户级消息权限 — 结果

- 日期：2026-10-26
- 运行者：OWNER
- 环境：Lark International；`lark-cli` 1.0.98
- 结论：通过（用户级消息权限）；事件与卡片回调链路分别由 P02、P05 实测

## 权限审批

| 用途 | 后台实际 scope 名称 | 申请结果 | 审批耗时 |
| --- | --- | --- | --- |
| 会话列表 | `im:chat:read` | 已获批 | OWNER 未记录 |
| 消息历史 | `im:message:readonly` | 已获批 | OWNER 未记录 |
| 用户身份发送 | `im:message`、`im:message.send_as_user` | 已获批 | OWNER 未记录 |
| bot 消息事件 | `im:message.p2p_msg:readonly` | OWNER 确认权限已开通；待 P02 实测 | OWNER 未记录 |
| bot 卡片发送/回调 | `im:message:send_as_bot`、`im:message:readonly` | OWNER 确认权限已开通；待 P05 实测 | OWNER 未记录 |

## 核验结果

| 验证项 | 结果 |
| --- | --- |
| `im:chat:read` 用户授权有效 | 是 |
| `im:message:readonly` 用户授权有效 | 是 |
| `im:message` 用户授权有效 | 是 |
| `im:message.send_as_user` 用户授权有效 | 是 |
| `im.message.receive_v1` 已配置长连接 | 待 P02 真实链路验证 |
| `card.action.trigger` 已启用回调 | 待 P05 真实链路验证 |
| 被拒权限及理由 | 无；授权检查返回 `missing: null` |

## 对设计的影响

- user token 已具备列举会话、读取历史和以本人身份发送消息所需的最小权限；P01、
  P03、P14、P16 不再受权限审批阻塞。
- 日常读写继续显式使用 user 身份；Bot 仅用于 P02 事件通道和 P05 审批卡片，P03
  不依赖 Bot 发送权限。

## 遗留问题

- 后台审批耗时未记录，不影响能力验证。
- `im.message.receive_v1` 与 `card.action.trigger` 的端到端状态分别由 P02、P05
  给出最终结论。

> 只填写 scope 名称、耗时、错误类别和布尔结论。不得粘贴 token、真实用户/会话
> ID、公司域名、授权 URL、device code 或后台截图。
