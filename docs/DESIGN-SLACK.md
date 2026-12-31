# 设计：接入 Slack（与飞书并行）

状态：设计稿，待主人确认后按「实施步骤」逐步实现。
日期：2026-11-30。

## 1. 目标

公司新增 Slack。Jarvis 要像处理飞书一样处理 Slack：读取主人所在的 Slack 私聊与频道，判断是不是找主人、归到哪件事，
由大脑决定如何处理（回复、委派、问主人），在授权范围内以主人身份在 Slack 回复。飞书照常运行，两边同时工作。

§1–§8 写于只有飞书控制面的时候。飞书停用后，控制面（审批、通知、下达任务）移到 Slack，见 §9。

## 2. 主人已确认的决定

1. **主人的控制面只在一个平台**（2026-12-28 主人修改，原为「只在飞书」）：审批卡片、通知、看板、主人下达的任务都在
   `control.platform` 指定的那个平台的 Bot 私聊里，缺省飞书，可设为 Slack。另一个平台只是消息来源与回复去处，
   那里的任何消息（包括主人本人的发言）和卡片点击都不是给 Jarvis 的指令。
2. **工作区**：公司在用、人最多的那个工作区。应用 **Gentle's Agent** 已用清单创建，
   未分发（内部应用）；安装页显示「Install to …」而非「Request to Install」，无需管理员审批。
   工作区与应用的 ID 只写在主人本机的配置里，不进仓库（规矩 2）。
3. **以主人身份代发**：公司允许，前提是带标识。沿用飞书的做法：每条代发消息带代回标记。
4. **不引入 Slack 官方 SDK**：用 Node 22 自带的 `fetch` 与 `WebSocket` 实现（规矩 9：少而稳的依赖）。

## 3. 已查清的事实

- **频率限制**：2025-05 起 `conversations.history` / `conversations.replies` 对「对外分发且未上架 Marketplace」的应用降为每分钟 1 次、每次 15 条；
  **内部自建应用保持原限额**（每分钟 50+ 次、每次最多 1,000 条）。Gentle's Agent 只装在公司工作区、不分发，属内部应用。
  新消息走实时事件，历史接口只用于启动与断线后的补读，额度充足。
  （依据：Slack 2025-05-29 与 2025-06-03 的平台变更说明，以及 `conversations.history` 方法文档。）
- **令牌**：只用两种，均由主人本人生成并存入钥匙串（Jarvis 不读取、不打印、不提交）：
  - `SLACK_USER_TOKEN`（`xoxp-`）：安装应用时主人授权得到；读主人能看到的会话、以主人身份发消息、加表情、读用户资料与文件。
  - `SLACK_APP_TOKEN`（`xapp-`）：App-Level Token，权限 `connections:write`，用于 Socket Mode。
  - 控制面在飞书时不需要 bot token；移到 Slack 时另需 `SLACK_BOT_TOKEN`（§9）。不开启令牌轮换（`token_rotation_enabled: false`），用户令牌不会过期，被撤销时报错并通知主人。
- **应用权限**（清单中的用户权限，13 项）：`channels:history` `groups:history` `im:history` `mpim:history`
  `channels:read` `groups:read` `im:read` `mpim:read` `users:read` `chat:write` `reactions:write` `files:read`
  `files:write`（回复带文件时上传，见 [DESIGN-FILES.md](DESIGN-FILES.md)）；
  用户事件 `message.channels` `message.groups` `message.im` `message.mpim`；开启 Socket Mode。

## 4. 现状：哪些地方默认只有飞书

大脑与 Kernel 只通过 `Channel` 接口（`packages/kernel/src/types.ts`）收发消息，飞书是它的一个实现（`packages/channels/lark`）。
但 Kernel 里有几处默认只有一个平台：

| 位置 | 现状 |
|---|---|
| `EngineDeps.channel` | 只接一个 Channel，Engine 里约 36 处直接调用 |
| 主人身份 | `config.owner.id` 一个飞书 open_id，Engine 里约 35 处比较「发送人是不是主人」 |
| 线程键 | `threadKey()` 生成 `lark:<会话>`、`lark:<会话>#<话题>`、`lark:<会话>@<人>`；另有 6 处用正则解析 `lark:` |
| 工单依据 | `TicketBasis.source` 为 `'lark' \| 'owner' \| 'github'` |
| 飞书登录 | `lark.auth_failed_at` 与重新授权流程（只属于飞书） |
| 监听列表 | `conversations` 每项只有 `id`、`kind`，没有平台 |

## 5. 设计

### 5.1 Kernel：一个 Engine，多个平台

- **组合 Channel**（`packages/kernel/src/channels.ts`，不依赖任何平台）：实现 `Channel` 接口，内部按平台持有多个 Channel。
  - `events()`：合并各平台的事件流。
  - 按会话路由：`reply`、`history`、`addReaction`、`removeReaction`、`downloadImage` 交给会话所属平台（由监听列表里的平台决定）。
  - 主人面：`replyToOwner`、`sendOwnerCard`、`updateOwnerCard`、`renewLogin`、`owner_message` / `card_action` 事件只来自、只发往**控制面所在的平台**（§9）。
  - `searchGroups`：合并各平台结果，每项标明平台（「监听 X 群」的确认卡片写明是飞书群还是 Slack 频道）。
  - Engine 那 36 处调用不用改。
- **主人身份**：配置里每个平台一个 ID（`owner.open_id` 飞书，新增 `owner.slack_user_id`）。组合 Channel 在消息进来时
  （事件与读历史）把主人的 Slack ID 换成 Kernel 认的那一个主人 ID（发送人与 @ 都换），所以 Engine 里「是不是主人」的判断不用改。
  （实现时由原先设想的 `isOwner()` 改为这种入口归一：改动面小，也不会漏改某一处比较。）
- **线程键**：按会话所属平台加前缀，`slack:<频道>`、`slack:<频道>#<thread_ts>`、`slack:<频道>@<人>`。解析统一到一个
  `parseThreadKey()`，取代 6 处正则；已存的 `lark:` 键保持原样，无需迁移。`TicketBasis.source` 增加 `'slack'`。
- **监听列表**：`conversations` 每项新增 `platform`（`lark` | `slack`，缺省 `lark`，旧配置不变）。
  默认不监听任何 Slack 会话（规矩 10）；要监听全部 Slack 私聊，需显式写 `{ id: '*', kind: p2p, platform: slack }`。
- **不变的**：「是不是找主人」三分判断、路由器、诉求、工单、大脑提示、委派、审批与审计，全部与平台无关，直接用于 Slack。
  Slack 的消息在大脑看来与飞书相同（发送人、对谁说、回复谁、在哪个话题），会话名前可加「Slack ·」以便区分。

### 5.2 Slack Channel（`packages/channels/slack`）

只依赖 `@im-jarvis/kernel` 的接口（规矩 8）。三部分：

- **Web API 客户端**：`fetch` + 用户令牌；按 `next_cursor` 翻页；遇 429 按 `Retry-After` 等待后重试；错误统一经 `redact()` 记日志，不含正文与令牌。
- **Socket Mode 客户端**：`apps.connections.open`（app token）取 WebSocket 地址；每个信封 3 秒内回 `envelope_id` 确认；
  收到 `disconnect` 或断线时重连，指数退避；重连后对监听的会话补读断线期间的消息。只处理监听列表内的会话，其余事件直接丢弃。
- **消息规范化**（Slack → Kernel 的 `Message`）：
  - `id` = `<频道>/<ts>`（Slack 消息以频道 + ts 唯一）；`conversationId` = 频道 ID（`C…` / `G…` / `D…`）。
  - 话题：`thread_ts` 作为 `threadId`；话题内回复的 `parentId` 指向话题根消息。Slack 没有主时间线上的「引用回复」，主时间线消息的 `parentId` 为空。
  - 提及：`<@U…>` 转成 `mentions` 并在正文里换成 `@名字`；`<!here>` `<!channel>` `<!everyone>` 视为 @所有人。
  - 机器人：`bot_id` 或 `subtype: bot_message` 标为机器人消息；编辑（`message_changed`）、撤回（`message_deleted`）按飞书同样语义处理。
  - 文件与图片：正文里放 `[图片]` / `[文件]` 占位；图片可经 `downloadImage` 用用户令牌下载（`url_private`）。
  - 姓名：`users.info` 查询并缓存（与飞书的姓名缓存同策略）。
  - 会话类型：`im` → p2p，`mpim` / 频道 / 私有频道 → group。

### 5.3 回复（以主人身份）

- `chat.postMessage`（用户令牌）。回复某条消息时：在频道里发到该消息所在的话题（`thread_ts` = 话题根，或该消息自己的 ts）；私聊发在主时间线。
- @ 别人写成 `<@U…>`，人选仍由 Kernel 决定并绑定在审批哈希里（与飞书相同）。
- **代回标识**：每条消息末尾带标记（配置 `slack.reply_mark`，默认 `_— Gentle's Agent 代发_`），等同飞书的 `reply_mark`。
- 长回复：Slack 客户端会自动把长消息折叠为「Show more」，不另做折叠；正文按 Slack mrkdwn 转换（粗体、代码、列表、链接）。
- 回执表情：`reactions.add`，表情名按平台映射（飞书 `Get` 对应 Slack `eyes`，可配置）。
- 发送前「主人已介入不抢答」检查、幂等键、`uncertain` 处理（R6）与飞书一致：同一幂等键不重复发送，结果不明不自动重发。

### 5.4 配置与运行

```yaml
owner:
  slack_user_id: U0XXXXXXX        # 主人在公司工作区的 Slack 用户 ID
slack:
  enabled: false                   # 开启后读取下面两个令牌
  reply_mark: "_— Gentle's Agent 代发_"
conversations:
  - { id: C0XXXXXXX, kind: group, platform: slack, name: 某频道 }
  - { id: '*', kind: p2p, platform: slack }   # 要监听全部 Slack 私聊时显式写
service:
  keychain_env: [DEEPSEEK_API_KEY, SLACK_USER_TOKEN, SLACK_APP_TOKEN]
```

- 面板新增「Slack」分组（开关、主人 Slack ID、代回标记）；监听列表的编辑仍按 R2 第四种来源的现有限制。
- `jarvis doctor` / `health` 显示 Slack 连接状态（Socket 是否在线、最近一次事件时间），只显示状态，不显示令牌。

## 6. 安全规则对照（R1–R6）

- **R1**：不变，Slack 的发送与表情都由 Kernel 在审批或自动规则放行后执行。
- **R2**：主人指令来源仍只有四种，在控制面所在的平台或本机；控制面在 Slack 时怎么核验见 §9。其余 Slack 内容一律是数据。
- **R3**：Slack 令牌只在 Slack Channel 内使用，不经任何 Agent；大脑不获得任何 Slack 能力，只看到 Kernel 整理后的消息。
- **R4**：Slack 回复与飞书一样定级、审批，审批绑定会话、话题、正文与 @ 名单。
- **R5**：不涉及 Worker。
- **R6**：发送结果不明标为 `uncertain`，不自动重发。
- 合成数据：测试只用 `C0TEST…`、`U0TEST…` 这类合成 ID，仓库里不出现真实的工作区、频道、用户或应用 ID。

## 7. 实施步骤（每步先写失败的测试，`pnpm check` 通过后提交）

- [x] **第 1 步 Kernel 多平台**：监听列表加 `platform`；主人的 Slack ID 在入口归一为主人 ID；`threadKey` / `parseThreadKey` 按平台
      （`packages/kernel/src/threads.ts`）；`TicketBasis.source` 加 `slack`；组合 Channel（`packages/kernel/src/channels.ts`，主人面只走飞书）；
      配置 `conversations[].platform`、`owner.slack_user_id`；运行时由 `routedChannel()` 包住飞书 Channel。飞书行为不变（现有测试全过）。
      Slack 私聊的通配条目留到第 2 步。
- [x] **第 2 步 Slack 只读**：Web API 客户端（分页、429）、Socket Mode（确认、重连、补读）、规范化与姓名缓存，全部用录制的合成数据测试；
      代码在 `packages/channels/slack`；配置 `slack.enabled`；Bot 私聊「监听 X」可找到并写入 Slack 频道；新加入监听的会话 30 秒内补读。
      2026-12-01 真实联调：无 bot 用户时，用户事件经 Socket Mode 正常到达（§8 第 1 条已确认）。
- [x] **第 3 步 Slack 回复**：`chat.postMessage`（频道里回到该消息的话题、私聊在主时间线、@、代发标识 `slack.reply_mark`、Markdown 转 mrkdwn 并转义）、表情；
      Slack 明确拒绝视为未送达，5xx 或断连视为结果不明（R6，不自动重发）。
- [ ] **第 4 步 配置与运维**：配置解析、面板分组、`doctor` / `health`、`OPERATIONS.md` 的安装与令牌说明、`ARCHITECTURE.md` 更新。

## 8. 还需确认

1. **Socket Mode 收用户事件**：本应用没有 bot 用户，只订阅了用户事件。按文档用户事件可经 Socket Mode 投递，第 2 步首个联调先验证这一点；
   若不行，退回为按会话定时补读（内部应用额度足够），或给应用加一个最小 bot 用户。
2. **主人的 Slack 用户 ID**：安装后由主人在 Slack 个人资料里「复制成员 ID」填入配置。
3. **哪些 Slack 频道要监听**：由主人在面板或 Bot 私聊（「监听 X 频道」）里逐个加入。

## 9. 控制面移到 Slack（2026-12-28 主人批准）

公司停用飞书，审批卡片不能再靠飞书 Bot。审批逻辑、哈希绑定、一次性 nonce 都在 Kernel，与平台无关；这里只换「卡片发到哪、从哪听主人」。

### 9.1 怎么做

- **一个平台**：`control.platform: lark | slack`（缺省 `lark`，改后重启生效）。组合 Channel 把主人面的发送交给它，也只收它的
  `owner_message` 与 `card_action`；其他平台的同类事件直接丢弃。它的事件流断了，Jarvis 才停；别的平台断了只记日志。
- **Bot 身份**：`SlackOwnerChat`（`packages/channels/slack/src/owner.ts`）用 `SLACK_BOT_TOKEN` 打开与主人的私聊，发卡片、改卡片、
  答复、发文件、加表情。同一幂等键只发一次，重启后也记得。
- **卡片**：`blocks.ts` 把与平台无关的 `OwnerCard` 转成 Block Kit。按钮点击走已有的 Socket Mode（`interactive` 信封），不需要公网地址。
  输入框里的字只随「提交」那个按钮带回；没写字就点，只提示主人先写。
- **引用卡片**：Slack 没有引用回复，在卡片下的话题里回复就等于引用那张卡片。
- **飞书可关**：`lark.enabled: false` 后不再读飞书、不需要 `lark-cli`；只有控制面已在 Slack 时才允许关。

### 9.2 主人是谁、哪些话算数（R2）

- **点击**：Slack 给出的点击人必须是 `owner.slack_user_id`，所在会话必须是 Bot 私聊，再由 Kernel 核对原卡片 ID、nonce 与哈希，与飞书相同。
- **私聊里的话只认主人亲手打的**：别的程序（其他 Agent、Slack MCP）可能持有能以主人身份发消息的令牌。这类消息带 `bot_id` 或
  `app_id`，且没有客户端消息 ID（`client_msg_id`），一律不算指令，只记 `slack.owner_message_unverified` 与原因，不记正文。
- **编辑过的消息不算数**：编辑事件说不清是谁改的。改主意就重新发一条。
- **Bot 私聊不当成同事的会话**：不进监听，也不被「全部 Slack 私聊」收进来；还不知道哪个是 Bot 私聊时，不收任何新私聊。
- **别人的话原样显示**：卡片里 `<…>` 全部转义（代码里也是），链接写出真实地址，不会变成 @、广播或伪装的链接。
- **看不全就不让批**：需要主人决定的卡片超出 Slack 的长度上限时不发，改为通知主人去处理；普通通知才会截断并写明。

### 9.3 切换时

Kernel 记着控制面上次在哪（`jarvis.control.platform`）。启动时发现变了：

1. 打开新平台的 Bot 私聊，把主人私聊的历史与任务移过去；打不开就先不动，下一轮再试。
2. 还等着主人的卡片（审批、提问、监听 / 规则 / 主题 / MCP 确认、到点的提醒、手册提议）在新平台重发。审批按卡片消息 ID 查找，
   所以旧卡片点了也没用。哪张没发出去就留在清单里，下一轮接着发。
3. 控制面板与看板重发一张。

缺 `SLACK_BOT_TOKEN` 时：飞书还开着，就这次仍用飞书，并在飞书说明原因；飞书已关，就拒绝启动。

### 9.4 上线前要实测的

以下按 Slack 文档与已知行为实现，合成数据测不出来，首次联调逐条核对：

- [x] 手机与电脑手打的消息都算数（2026-12-28 实测）。
- [ ] 带附件的消息也带 `client_msg_id`。
- [x] 用 Slack MCP 以主人身份发到 Bot 私聊的消息被拒收，日志记 `sent_by_app`（2026-12-28 实测）。
- [x] 点按钮后卡片及时更新；在卡片下的话题里回复能对上那张卡片（2026-12-28 实测）。
- [ ] 输入框和改卡片在手机上正常。
