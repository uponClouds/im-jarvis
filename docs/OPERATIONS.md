# 运行说明（M1）

以下步骤涉及真实凭据，**由主人本人执行**；开发 Agent 不运行这些命令。

## 准备

1. Node 22.19 或更高，`pnpm install`。
2. `lark-cli` 已登录：user 身份用于读消息和以你的身份回复，bot 身份用于给你发审批卡片。
   Bot 需要订阅 `im.message.receive_v1` 与 `card.action.trigger` 事件。
3. 模型凭据：`export DEEPSEEK_API_KEY=...`（换其他模型时设置对应 provider 的环境变量）。
4. 复制 `docs/config.example.yaml` 到 `~/.config/im-jarvis/config.yaml`，填入你的 open_id
   和要监听的会话。**先只放测试群和测试私聊。**

## 命令

```sh
pnpm jarvis doctor     # 检查 Node、配置、模型凭据来源、lark-cli、状态库
pnpm jarvis run        # 常驻运行；Ctrl-C 优雅退出
pnpm jarvis pause      # Kill Switch：只收消息，不唤醒大脑，不发送；作废待审批
pnpm jarvis resume
pnpm jarvis status
pnpm jarvis resolve <task-id>   # 确认一个「结果不明」的发送已由你核实
```

状态库在 `~/.local/state/im-jarvis/jarvis.db`；可用 `IM_JARVIS_CONFIG`、`IM_JARVIS_STATE_DIR`
（绝对路径）改到别处做隔离测试。

## 建议的首次验证

1. `report_all_decisions: true`，只监听一个测试私聊。
2. 用测试账号发一条消息，确认收到「回复审批」卡片；点「不发送」，确认没有外发。
3. 再发一条，点「同意发送」，确认对方收到带「Agent Reply」小字的回复。
4. 发一条需要你判断的消息，确认收到「需要你补充信息」卡片，填写后重新拟稿并再次审批。
5. 执行 `pnpm jarvis pause`，确认卡片按钮失效、新消息不再触发任何卡片。

## M1 已知限制

- 话题群里「在话题内回复」的消息不会被轮询到（只读取会话主时间线）。
- 机器人发来的消息一律不触发处理，因此暂未实现对机器人的防循环计数。
- Kill Switch 只能通过本机 CLI 切换；机器人私聊中的控制卡片留待后续。
- 发送者姓名通过通讯录接口解析，无权限时显示为「未知成员」。
