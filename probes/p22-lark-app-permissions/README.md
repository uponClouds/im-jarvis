# P22 Lark 国际版：自建应用与用户级消息权限

- 运行者：`OWNER`
- Agent 状态：仅准备权限清单与核验命令，不登录、不读取配置、不发起授权
- 凭据：由 OWNER 在本机 `lark-cli` profile 中管理；不得写入仓库或粘贴到结果

## 目标

确认 Lark International 自建应用能够取得“以本人身份读取私聊与群聊历史”所需的
用户级权限，并为后续 P01–P05、P14、P16 准备 bot 事件与卡片能力。

P22 的最低通过条件是：后台权限已获批，OWNER 完成用户授权后，`lark-cli auth
check` 能确认 `im:chat:read`、`im:message:readonly`；P03 还需要用户身份发送权限。

## 后台权限清单

| 用途 | 身份 | scope / 配置 | 必需阶段 |
| --- | --- | --- | --- |
| 枚举私聊与群聊 | user | `im:chat:read` | P01 |
| 读取消息历史 | user | `im:message:readonly` | P01、P14、P16 |
| 以本人身份发送 | user | `im:message` | P03、P16 |
| 以本人身份发送 | user | `im:message.send_as_user` | P03、P16 |
| 机器人接收私聊消息事件 | bot | `im:message.p2p_msg:readonly` | P02 |
| 机器人发送卡片 | bot | `im:message:send_as_bot` | P03、P05 |
| 卡片回调补取原卡内容 | bot | `im:message:readonly` | P05 |
| 消息事件 | bot | 后台订阅 `im.message.receive_v1`，使用长连接 | P02 |
| 卡片回调 | bot | 后台启用回调并订阅 `card.action.trigger`，使用长连接 | P05 |

如果后台将读权限展示为多个可替代 scope，选择能同时覆盖本人可见私聊和群聊历史
的最小权限，并在 `RESULT.md` 记录后台显示的准确名称。不要为了省事申请通讯录、
云盘、邮件或管理类权限。

## OWNER 操作步骤

1. 在 Lark Developer Console 为测试自建应用启用 bot 能力；
2. 按上表申请最小 scope，并记录提交和获批时间；
3. 在“Events & Callbacks”中配置长连接事件和卡片回调；
4. 发布测试版本，并等待管理员审批；
5. 审批完成后，仅在 OWNER 本机为专用 profile 发起用户授权；
6. 运行下面的只读核验命令，把 scope 名称和布尔结论写入 `RESULT.md`。

```sh
# 仅显示身份、授权状态和 scope；不要把命令原始 JSON 提交到仓库。
lark-cli auth status --json --verify --profile <owner-test-profile>
lark-cli auth check --json --profile <owner-test-profile> \
  --scope "im:chat:read im:message:readonly im:message im:message.send_as_user"

# 本地 schema 核对；不需要凭据，不连接真实会话。
lark-cli event schema im.message.receive_v1 --json
lark-cli event schema card.action.trigger --json
```

如需增量授权，使用 `lark-cli auth login --scope "<scope>" --no-wait --json`。授权
URL 与 device code 不得写入仓库；按 CLI 指示在浏览器完成后，再在本机结束授权流程。

## 通过标准

- 后台已批准读取本人可见私聊和群聊历史的用户级权限；
- 用户令牌核验包含 `im:chat:read` 与 `im:message:readonly`；
- 用户身份发送的两个 scope 已获批，或明确记录拒绝原因；
- `im.message.receive_v1` 和 `card.action.trigger` 的后台配置状态明确；
- `RESULT.md` 只有 scope、耗时和布尔结论，没有 token、真实 ID、公司域名或截图。

P22 通过后才能运行 P01；P02/P05 还分别依赖事件与回调配置完成。
