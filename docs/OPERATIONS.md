# 运行说明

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
pnpm jarvis selftest   # Codex 沙箱自检（不启动 Codex）
pnpm jarvis control    # 让 Jarvis 发一张新的控制面板卡片
```

状态库在 `~/.local/state/im-jarvis/jarvis.db`；可用 `IM_JARVIS_CONFIG`、`IM_JARVIS_STATE_DIR`
（绝对路径）改到别处做隔离测试。

## 建议的首次验证

1. `report_all_decisions: true`，只监听一个测试私聊。
2. 用测试账号发一条消息，确认收到「回复审批」卡片；点「不发送」，确认没有外发。
3. 再发一条，点「同意发送」，确认对方收到带「Agent Reply」小字的回复。
4. 发一条需要你判断的消息，确认收到「需要你补充信息」卡片，填写后重新拟稿并再次审批。
5. 执行 `pnpm jarvis pause`，确认卡片按钮失效、新消息不再触发任何卡片。

## 监听所有私聊

在 `conversations` 里加一条通配条目：

```yaml
conversations:
  - { id: '*', kind: p2p, mode: ask, exclude: [oc_不想处理的私聊] }
```

- Lark 不会把同事发给你的私聊推送给应用，所以 Jarvis 每轮按「最近活跃」列出前 8 个私聊并读取
  其中的新消息（一次列表请求 + 少量读取），延迟约一个轮询间隔。
- 与机器人的私聊、已解散的会话、`exclude` 里的会话都会跳过；`exclude` 的会话连正文都不存。
- 明确列出的会话优先于通配条目，可以给个别私聊单独设 `auto`。
- 建议同时关闭 `report_all_decisions`，否则每条私聊的决策都会通知你。

## auto 模式

`mode: auto`（全局或单个会话）时，满足以下全部条件的回复会自动发送，否则仍走回复审批：

- 你在该会话最近 `owner_active_minutes` 分钟内没有发言（发送前还会实时再查一次）；
- 大脑决定回复，且把握不低于 `auto_confidence_threshold`；
- 最终风险为 L0/L1（群里未被 @ 的公开回复、涉及承诺的内容都会升到 L2）；
- 该任务没有经过你的私下补充（补充后的草稿始终要你审批）。

建议先在测试会话里开 `auto`，并保持 `report_all_decisions: true`，确认自动回复符合预期再扩大范围。

## 用测试机器人发消息

1. 你本人和测试应用都在测试群里（Jarvis 以你的身份轮询读消息）。
2. 在该群的配置下加 `test_bots: [cli_你的应用]`。只有列出的应用、且 @ 了你的消息才会被处理。
3. 用应用发一条 @ 你的消息：

   ```sh
   lark-cli im +messages-send --as bot --chat-id oc_你的测试群 \
     --text '<at user_id="ou_你的open_id">你的名字</at> 今天几点发版？'
   ```

4. 你会在 Bot 私聊里收到回复审批卡片；同意后 Jarvis 以你的身份在群里回复那条消息。

防循环：对机器人 10 分钟内回复满 4 次后，该会话里机器人的消息会被暂停处理 30 分钟（期间的
消息只存不处理，不会在暂停结束后补处理），并私聊通知你。人发的消息不受影响。

## 委派 Codex 排查（M2b）

Jarvis 遇到需要看代码的问题时，可以把它交给 Codex 在沙箱里只读地排查，拿到报告后再起草回复。

1. 确认 `codex` 已登录（Jarvis 借用你日常的登录：每次复制进沙箱、用完销毁，只复制不解析）。
2. 需要读代码时，运行 `gh auth login`，并在配置 `github.repos` 里列出允许的仓库。
3. 在配置里设置 `workers.codex.enabled: true`，然后运行：

   ```sh
   pnpm jarvis doctor
   pnpm jarvis selftest   # 八项沙箱自检，全部通过才会拉起 Codex
   ```

4. 运行时的表现：
   - 大脑决定委派时，你会先收到「已委派 codex」通知；
   - Codex 完成后，大脑带着报告起草回复，照常走回复审批；
   - Codex 失败或自检未通过时，你会收到「委派失败」，这条请求需要你亲自处理；
   - 每个任务最多委派 2 次；`pause` 会中止正在运行的 Codex。

如果自检里网络一项失败，而你的系统代理使用 fake-IP 模式，可把 `workers.codex.allow_fake_ip`
设为 `true` 后重试。Codex 升级后（当前实测版本 0.162.1）请重新运行 `selftest`。

### 同一件事接着做（M5）

同一张工单再次委派 Codex 时，它接着上次的工作继续：

- 上次的代码克隆（含上次的修改）和 Codex 的会话记录保存在状态目录的 `workdirs/<工单>/` 下；下次委派时
  移进新的沙箱，Codex 续跑同一个线程，记得之前查到什么、改过什么。修复模式开出的 PR 包含该工单所有轮次的修改。
- 保存的只有克隆和会话记录；Codex 的登录仍每次借出、用完删除，Codex 自己的配置不保留。
- 换了仓库就从头开始。工单结束后超过 `retention_days` 的目录会被自动删除。
- 沙箱本身没有变化：它看不到 `workdirs/`，只在运行时拿到这张工单的那一份。

### 完整环境（M8，可选）

沙箱里的 Codex 看不到你的家目录、登录和本机仓库，有些事做不了或容易失败。在配置里打开：

```yaml
workers:
  codex:
    enabled: true
    full_environment: true
    owner_trusted:
      local_repos: { example/app: /Volumes/code/app }   # 本机检出，完整环境直接用
```

- **你在 Bot 私聊下达的委派**直接在完整环境运行：用你自己的 Codex 配置与登录，排查时读本机检出，修复时在
  `workdirs/<工单>/worktree`（本机仓库的独立 git worktree，不动你正在用的工作区）里改；同一工单再次委派续跑同一个线程。
- **同事的委派**默认仍在沙箱里。大脑认为必须用完整环境时会申请，你会收到「用完整环境运行？」卡片，
  选「用完整环境」或「在沙箱里」；不回复就在沙箱里跑。是否进入完整环境只看你是否下达或批准，不看消息内容。
- 在完整环境里，Codex 用它自带的沙箱：排查只读、修复只能写 worktree。要联网、写别处、`git push`、开 PR 等
  越界操作时，你会收到「Codex 想要执行命令」这类卡片（写明命令、目录、原因），点「允许」才继续，10 分钟不回视为拒绝。
- 交给 Codex 的环境变量里不含名字像密钥 / 令牌 / 密码的变量（如 `DEEPSEEK_API_KEY`）；它用的是你 Codex 自己的登录。
- 委派失败时不再直接丢给你：大脑会带着失败原因再处理一轮（自己回答、问你，或申请完整环境再试）。
- 工单结束后超过保留期，Jarvis 删除它的 worktree 目录；git 里残留的 worktree 记录可以用 `git worktree prune` 清掉。

## 让 Codex 修复并开 Draft PR（M2c）

对方明确要求修复、且仓库在 `github.repos` 里时，大脑可以用修复模式委派 Codex：Codex 在沙箱里
改代码、经 npm registry 装依赖跑测试，Jarvis 在沙箱外核对改动后开 Draft PR。

- 分支名有实际含义，例如 `fix/agent-runtime-bug`；重名时自动加 `-2`。
- 默认开 Draft PR 前要你在「操作审批」卡片上同意（卡片列出分支、文件与审查标记）。如果你确认
  某个仓库的 Draft PR 不会触发带 secrets 的 CI，可以把它加入 `github.auto_draft_repos`，之后
  无审查标记的修改会自动开 Draft PR。
- 改动 CI、锁文件、依赖声明时一律要审批；疑似含密钥的改动会被拦截，不能审批放行。
- 转为 Ready for review 总是需要你审批；合并永远由你在 GitHub 上完成。
- `pnpm jarvis selftest` 同时检查修复模式用到的 npm / corepack 能否在沙箱内运行。

## 私聊 Jarvis 下达任务（M3）

直接在飞书里给 Jarvis Bot 发消息，就是交给它的任务，例如「测试群今天在聊什么」「现在有哪些待审批」
「example/app 最近有哪些 PR」。Jarvis 查完后在同一个私聊里回复你。

- 只认你本人发的文字；Bot 自己的卡片和通知只作为上下文。你转发、引用、粘贴进来的内容仍当数据。
- 能查看全部监听会话的记录、Jarvis 的运行状态，配置了 `github.repos` 时还能查 GitHub。查到的内容只回给你。
- 让它替你发消息（「跟测试群说一下明天发版推迟」）：Jarvis 起草后发一张回复审批卡片，你点同意才以你的身份
  发出，`auto` 模式也一样。只能发到监听的会话；卡片批准后不能被改投到别的会话。含密钥等禁止项的草稿直接拦截。
- 让它委派 Codex（「让 Codex 看下 example/app 的登录崩溃」）：和同事触发的委派一样先通知「已委派」，
  报告回来后在私聊里告诉你结论；修复模式照常开 Draft PR，转 Ready 仍需你审批。
- 让它提醒你（「明天下午 3 点提醒我跟进 CI 迁移」）：Jarvis 回复「已记下，11月4日 周三 15:00 提醒你：…」，
  以这里写的时间为准。到点 Bot 发提醒卡片，可点「已完成」「延后 1 小时」「不再提醒」；也可以在私聊里问
  「我有哪些待办」或让它取消某条。最长 30 天。时区取配置里的 `owner.time_zone`，没写就用本机时区。
  暂停期间不提醒，恢复后补发。
- 不改配置、不替你审批。暂停时不处理，恢复后补上。
- Jarvis 需要先知道这个私聊：你给 Bot 发第一条消息，或 Jarvis 给你发过任意一张卡片后即可。
- 你发消息时 Bot 事件会让 Jarvis 立即读取；另外按 Bot 身份每分钟最多补读一次，防漏（Bot 身份每次调用都要取
  租户令牌，Lark 对此限流，太频繁会出现 `lark api 429: TAT endpoint rate limited`）。读取失败会出现在 `lark.poll_failed` 里。

## 工单与主题（M4）

Jarvis 把「一件事」记成**工单**，跨天、跨会话跟住它：

- 有人找你时，Jarvis 看这个对话里有没有还开着的工单：有就并进去，没有就新开一张。之后同一件事的后续
  消息不用再 @ 你——私聊里 24 小时内都续上原来的工单；群话题里的任何人都算；群主时间线只跟找你的那个人，
  他转去 @ 别人就不算。
- 大脑每轮都能看到工单的标题、摘要笔记和此前的处理，会自己更新摘要，事情了结时结束工单（需要审批的
  回复在真正发出后才结束）。工单 3 天没动静自动结束。
- 工单的状态（进行中 / 等待 / 待审阅 / 受阻 / 失败 / 已放下）由 Jarvis 按实际发生的事推算，不听大脑自己说：
  还有草稿没批、问题没答、答应的回复没给、或者上一轮发送失败时，大脑说「了结」也不会结束工单。失败或卡住的
  工单会出现在看板的「受阻」里。
- 在 Bot 私聊里可以问「我在跟哪些事」，让 Jarvis 结束或停止某张工单（停止后不再接收它的消息），或者
  「把和某人的私聊挂到某张单上」（群聊要说明是群里的谁）。

**主题**是你的长期领域（如「发布」），带一份记住的事实（约定、负责人、决定），新工单按会话 → 仓库 →
关键词归入主题，大脑处理时会参考这些事实，也会自己补记。

- Jarvis 每天看一次最近 14 天没归入主题的工单：同一个会话（或提到同一个白名单仓库）有 3 件以上，就在 Bot
  私聊发一张「建议新建主题」卡片。点「采纳」才会建立主题并把相关工单归进去；点「不要」，这些会话 30 天内
  不再提议。
- 采纳后可以在私聊里让 Jarvis 改主题名，或问「每个主题记了什么」。
- 也可以在配置里写 `topics:` 作为种子（会话 ID、仓库、关键词），启动时导入一次，不覆盖已确认的主题。
- 开放的工单、主题和记住的事实不随 `retention_days` 删除；消息正文仍按保留期清理。想让提议有更多依据，
  可以把 `retention_days` 调到 30。

## GitHub 作为来源（M7，可选）

在配置里设 `github.watch_minutes`（例如 5，0 为关闭）后，Jarvis 用你的 `gh` 定时**只读**地看 GitHub，不会在
GitHub 上标记已读、评论或做任何改动：

- **你的通知**：白名单仓库里请你评审、@ 你、指派给你的 PR / issue，各开一张 GitHub 工单，在 Bot 私聊发一张
  「GitHub · 请你评审 · 仓库#编号」卡片；之后这个 PR 的变化（CI 失败、评审结果、合并 / 关闭）更新在同一张卡片上，
  合并或关闭后工单自动结束。
- **工单关注的 PR**：同事在对话里贴出白名单仓库的 PR 链接，或 Jarvis 为工单开了 Draft PR，这张工单就会关注它。
  PR 合并 / 关闭、CI 失败或恢复、评审通过 / 要求修改时，Jarvis 带着这条变化在原对话里再处理一轮（比如告诉
  在等的同事「已经合并了」），回复照常按你的审批规则走。
- 第一次看到某个 PR 只记下当时的状态，不发通知；之后只在状态变化时触发。改动需重启。

## 条件等待（M7）

同事问「合并了告诉我」「CI 过了吗」「服务恢复了跟我说」时，大脑可以让 Jarvis 去盯一个条件，不必一遍遍思考：

- 能等的条件：白名单仓库的 PR 合并、PR 的 CI 跑完、`probes.http_urls` 里允许的地址返回 2xx。默认不检查任何地址。
- Jarvis 每 `probes.interval_minutes`（默认 2）分钟自己查一次，不调用模型；满足或到时间（最多 72 小时）后，
  带着结果在原对话里再处理一轮，回复照常按审批规则走。PR 关闭未合并也算有结果。
- 等待期间工单不会结束，也不会因为 3 天无动静自动结束；工单状态显示「等待：等条件 …」。
- HTTP 检查只发一次 GET，不跟随跳转、不读正文。改动 `probes` 需重启。

## 主动规则（M7）

在 Bot 私聊里告诉 Jarvis「以后……就……」，它会整理成一条规则，例如「example/app 的 CI 失败就让 Codex 查原因告诉我」
「每天 9:00 把还开着的工单总结给我」「『发布』主题有群消息就告诉我」。

- **建立**：Jarvis 发一张「新规则」卡片，你点「采纳」才生效。触发只能是 GitHub 事件（CI 失败 / 恢复、合并、关闭、
  评审结果、请你评审、@ 你、指派给你，可限定白名单仓库；PR 事件来自工单关注的 PR 和你的 GitHub 通知）、每天定时
  （你的本地时间）或某个主题有群消息（不必开摘要）。
- **三种模式**，新规则一律从**影子**开始：
  - 影子：触发后大脑照常思考，但只记录「本会怎么做」，看板「影子规则」一栏和私聊里问「规则最近做了什么」都能看到；
  - 确认：每次触发发一张「规则想要执行」卡片，点「执行」才做；
  - 自动：直接做。
  在私聊里说「把这条规则改成自动」会发卡片请你确认；降级和删除直接生效。
- **能做的事**只有：在私聊里告诉你（以卡片形式）、委派 Codex、加提醒、起草发给别人的消息——最后一项无论哪种模式
  都要你在审批卡片上同意才会发出。
- 每条规则每天最多触发 20 次；超出后当天不再触发，并降回影子模式，Jarvis 会告诉你。
- 触发事件（PR 标题、群消息）只作为数据交给大脑，不会被当成指令。

## 路由器（M5，可选）

在 `brain.router_model` 填一个快模型（例如 `deepseek/deepseek-flash`）后，同事的新消息若可能属于已有的事，
先由它判断是新的一件事、某张已有工单的后续（哪怕在别的会话里），还是只是道谢之类可以不处理的话。
只在有候选工单时调用，不配置就按会话规则归入工单。改动需重启。

## 少打扰你（M6）

- **提问带选项**：Jarvis 问你时尽量给 2–4 个选项，点一下就答完；也可以自己写，或在 Bot 私聊里**引用**那张卡片
  回复。开了 `lark.reactions` 后，对带选项的问题点 👍 等于选第一个（👍 永远不会批准以你名义发出的消息）。
  问题等你回答时，对方的新消息不会让它作废，会和你的答案一起交给大脑。
- **只通知、不用回**：同一件事 24 小时内的多次通知只更新同一张卡片。
- **看板**：Bot 私聊里一张「Jarvis 看板」只列需要你处理的事（待回答、待审批、结果不明、24 小时内的提醒），
  内容变了才更新，一切正常时只有一行；私聊发「看板」重发一张。
- **收到表情**（`reply.ack_reaction`，默认关）：同事的请求被接下时以你的身份加「Get」，回复后移除。
- **稍后回复**：回复只是「我确认下再回你」时，工单记着欠对方一个答复，到点还没回会提醒你。
- **收件箱摘要**（`digest.interval_minutes`，默认 120，0 关闭）：群里没找你、但提到主题关键词或仓库的消息先存着，
  按间隔汇总成一张卡片，按主题分组，每个会话最多列 5 条。

## 常驻运行与健康检查（M7）

让 macOS 的 launchd 托管 Jarvis：开机（登录）自启、崩溃后自动重启，并每 5 分钟跑一次健康检查。

1. 把模型密钥存进「钥匙串」（launchd 没有你的 shell 环境变量；密钥不会写进任何 plist 或文件）：

   ```sh
   security add-generic-password -s im-jarvis -a DEEPSEEK_API_KEY -w
   ```

   其他变量名写在配置 `service.keychain_env` 里。`jarvis run` 启动时只补环境里缺少的变量，日志只记变量名。
2. 安装 / 卸载：

   ```sh
   pnpm jarvis service install     # 写入 ~/Library/LaunchAgents/com.im-jarvis.{run,health}.plist 并加载
   pnpm jarvis service uninstall
   ```

   plist 只带 PATH、HOME、语言、代理和 `IM_JARVIS_*` 路径变量；gh、lark-cli、Codex 用它们自己的登录。
   启动输出写到日志目录的 `launchd-run.log` / `launchd-health.log`。改了 PATH 或换了 Node 后重新 install。
3. 健康检查 `pnpm jarvis health`（也可手动跑），不调用模型，只看状态库里的事实：
   - **lost**：没有在运行的 Jarvis（单实例锁过期）；
   - **stalled**：在运行但 5 分钟没有心跳、某一轮处理卡住超过 30 分钟，或有任务等了 15 分钟还没开始；
   - 输出上次心跳、最近一次发出回复、最近一次工具调用的时间；退出码 0 / 1 / 2。
   状态变化时（变坏或恢复）在 Bot 私聊发一张卡片，不重复打扰。

## 回放评测（M7）

改提示词或换模型前，用合成数据集看 Jarvis「该不该找你」判得准不准：

```sh
pnpm jarvis replay docs/replay/sample.yaml --gate-only   # 只测确定性的唤醒判定，不调用模型
pnpm jarvis replay docs/replay/sample.yaml               # 再加上大脑决策与路由（调用配置的模型，会花 token）
```

数据集格式见 `docs/replay/sample.yaml`：每个用例写会话、消息和期望（`addressed` / `decision` / `route`）。
回放在内存里的独立状态库上跑，渠道是假的，不会发出任何消息；输出各项准确率和不一致的用例。
数据集只放合成内容，不要放真实聊天记录。

## 日志

`pnpm jarvis run` 的日志同时写到终端和本地文件，每天一个：`jarvis-YYYY-MM-DD.log`，默认在
`~/.local/state/im-jarvis/logs`，可用 `log.dir`（绝对路径）改位置；`pnpm jarvis doctor` 会显示实际位置。

- 内容与终端相同：JSON 行，经 `redact()` 去掉消息正文与令牌。目录 0700，文件 0600。
- 超过 `log.retention_days`（默认 7 天）的文件在启动时和每天第一次写入时删除；只删 `jarvis-<日期>.log`，
  目录里的其他文件不动。
- 写文件失败（磁盘满、目录不可写）时在终端提示一次，Jarvis 照常运行。
- 找问题时常用：`grep codex.turn_failed ~/.local/state/im-jarvis/logs/jarvis-*.log`。

## 在 Bot 私聊里增减监听的群

不用自己找群 ID：在 Bot 私聊里说「把 XX 群加进监听」「也看看 XX 群」。

- Jarvis 用你的身份按群名搜索你能看到的群（最多列 4 个还没监听的），发一张「开始监听群聊？」卡片，每个候选一个按钮；
  你点哪个才加哪个，点「不要」或不理会都不改任何东西。
- 确认后，Jarvis 把这个群追加到你的配置文件 `conversations` 末尾（保留原有内容和注释），几秒内经热加载生效，
  Bot 私聊会照常收到「配置已更新」。写入前会校验新配置，校验不过就不写。
- 说「不用再看 XX 群了」会发「停止监听？」卡片，确认后从配置里移除。通配发现的私聊不在配置列表里，不能这样移除。
- 只有你本人能点这些卡片；Bot 私聊里的话本身不会直接改配置。

## 修改配置（无需重启）

`pnpm jarvis run` 运行期间，Jarvis 每 10 秒检查一次 `~/.config/im-jarvis/config.yaml`，内容变了就重新读取：

- **立即生效**：`mode`、`conversations`、`report_all_decisions`、`reply.*`、`groups.*`、`retention_days`、
  `owner.name`、`owner.aliases`、`owner.time_zone`。已经在处理中的请求按旧配置走完，之后的按新配置。
- **需重启才生效**：`owner.open_id`、`owner.profile`、`brain.*`、`lark.*`、`workers.*`、`github.*`、`log.*`。
  改了这些时 Jarvis 继续用旧值，并在通知里列出需要重启的项。
- **文件有误**：Jarvis 继续用当前配置，Bot 私聊你一张「配置未生效」卡片，附上错误。同一版错误只提醒一次，
  改对之后自动生效。
- 每次生效或拒绝都会写入审计（`config.reloaded` / `config.rejected`），并通过 Bot 告诉你结果。

## 手机上暂停 / 恢复

Jarvis 启动后会通过 Bot 私聊发一张「Jarvis 控制面板」卡片，按钮在「暂停 Jarvis」和「恢复」之间切换。
只有你本人点击有效；用命令行暂停时卡片也会在几秒内同步状态。找不到这张卡片时运行
`pnpm jarvis control`，运行中的 Jarvis 会发一张新的，旧的随即失效。

## Codex 沙箱的网络

Codex 在沙箱里只能经出站代理访问白名单主机：`chatgpt.com`、`ab.chatgpt.com`、`auth.openai.com`（登录令牌
刷新与 Codex 0.162 起的工作区路由）、几个 `oaiusercontent.com`，修复模式另加 `package_registries`。可用
`workers.codex.egress_hosts` 整体替换。委派失败时，卡片原因会写出被拦截的主机和原因，例如
「（沙箱拦截了：chatgpt.com 解析到 fake-IP 198.18.0.16，需在配置里开启 workers.codex.allow_fake_ip）」，
日志里是 `sandbox.egress_denied`（主机与原因）。原因有：不在出站白名单、无法解析、解析到内网地址、解析到 fake-IP。

系统代理（Clash、Surge 等）开着 fake-IP 模式时，域名都会解析到 `198.18.0.0/15`，沙箱代理默认当作内网拒绝；
设 `workers.codex.allow_fake_ip: true` 只放行这一段，白名单与 443 端口限制不变。`pnpm jarvis doctor` 会按沙箱
代理的规则解析白名单里的每个域名，有问题时直接指出。

### 沙箱里能用的工具

每次委派都能用系统工具与 Apple 的 Command Line Tools（git、python3、make、clang），以及 Jarvis 带进去的
Node、npm、pnpm。同事触发的委派只拿到默认分支最近 50 个提交的浅克隆，没有其他分支。

你在 Bot 私聊里下达的委派可以额外使用 `workers.codex.owner_trusted`（默认全空，需要你自己配置）：

- `tool_paths`：额外可执行的工具目录，例如 `/opt/homebrew`（Go、rg、Homebrew 的 Python）。只读，不能在家目录里。
- `egress_hosts`：额外出口域名，例如 `github.com`、`proxy.golang.org`、`pypi.org`。
- `local_repos`：仓库到本机检出目录的映射。Jarvis 在沙箱外把已提交的历史复制进去：你的本地分支在 `local/*`，
  远端分支在 `origin/*`（以你上次 `git fetch` 为准）。未提交的文件、`.env`、`.git/config` 都不会带进去。

无论哪种委派，家目录与凭据都不可读，宿主机不可写，网络只经白名单代理。

## 已知限制

- 话题内的回复：持续跟踪最近 6 小时内有动静的话题（每个会话最多 10 个）。其他话题里 @ 你的回复，
  靠每分钟一次的消息搜索（`im +messages-search --is-at-me`，仅限监听的群）发现，会有约一分钟加上
  搜索索引的延迟；没有 @ 你的话题回复仍可能漏读。搜索失败时日志出现 `lark.at_me_search_failed`，
  通常是用户身份缺少消息搜索权限。
- 群聊里没点到你的消息只存不处理，例如「大家看下」或别人之间的讨论；它们仍作为上下文给大脑看。
  找你的人紧接着的补充、回复找你那条的消息会一起处理（`groups.follow_up_minutes`）。群里找你的消息
  会等会话安静 `groups.debounce_seconds`（默认 30 秒）再处理。想让 Jarvis 留意某个叫法，加进 `owner.aliases`。
- 机器人消息只有在 `test_bots` 白名单内且 @ 你时才会被处理。
- 发送者姓名通过通讯录接口解析，无权限时显示为「未知成员」。
- 审批或补充信息卡片发送失败时，该请求直接取消，并另发一张通知请你亲自处理。
