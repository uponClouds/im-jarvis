# macOS 本机运维手册

本手册用于 `mac-local` 的 shadow-first 部署。LaunchAgent 只能在 C09 验收通过、且
OWNER 审核本机配置与生成的 plist 后安装。生成命令不会安装或启动任何服务。

## 1. 本机配置

在仓库外准备配置文件、状态目录、Seatbelt canary 和 Codex 专用登录文件。不要复用
日常 Codex 登录目录，也不要把登录文件、Lark profile 内容、OWNER ID 或真实会话 ID
放进仓库。生产参数以本机配置文件为唯一来源，并进入配置 SHA-256 审核；不再通过
`IM_STEWARD_CODEX_HOME` 或 `IM_STEWARD_LARK_PROFILE` 注入。

运行前设置以下环境变量；这些变量只含路径或 profile 名，不含令牌：

```sh
export IM_STEWARD_CONFIG_FILE='<absolute-config-path>'
export IM_STEWARD_STATE_DIR='<absolute-state-directory>'
export IM_STEWARD_MIGRATIONS_DIR="$PWD/db/migrations"
```

在本机配置中显式加入以下 `runtime` 段；尖括号值由 OWNER 在仓库外文件中替换：

```yaml
runtime:
  owner:
    open_id: <owner-open-id>
    tenant_key: <owner-tenant-key>
    aliases: [<owner-alias>]
    responsibility_keywords: [<responsibility-keyword>]
  lark:
    profile: <lark-user-profile>
    initial_lookback_minutes: 30
    poll_interval_seconds: 15
    max_chats: 50
    bot_ids: []
    test_bot_allowlist: []
    blocked_conversation_ids: []
  codex:
    binary: <absolute-normalized-codex-binary>
    auth_file: <absolute-dedicated-codex-home>/auth.json
    timeout_seconds: 120
    allow_fake_ip: false
  sandbox:
    outside_read_canary: <absolute-owner-created-canary>
    read_canaries: []
  ingest:
    debounce_ms: 1000
    max_messages_per_batch: 20
    max_open_batches: 100
```

`outside_read_canary` 必须是 OWNER 预先创建、且不在任何 `read_allow` 下的无敏感内容
文件。每增加一个 `read_allow` 根，就必须在 `read_canaries` 同一位置增加一个位于该根
内的无敏感内容 canary；两数组按索引绑定。自检只读取 canary，不读取凭据内容。

本机配置必须保持：

- `active_profile: mac-local`；
- `mode.global: shadow`，所有 override 也为 `shadow`；
- `reply.enabled: false`；
- `agent.codex.version` 等于 `codex --version` 中的版本号；
- `agent.codex.egress_allow_domains` 是 P21 得到的精确 hostname 集合，不含通配符；
- `runtime.codex.allow_fake_ip` 默认 `false`；仅当 P21 确认本机系统代理使用
  `198.18.0.0/15` fake-IP 时才设为 `true`，该开关不放行其他私网或保留地址；
- `host.profiles.mac-local.read_allow` 只含 OWNER 审核过的只读目录，默认空数组。
- `watch.groups.allow` 只写审核过的群聊 ID；全部真实 ID 只留在仓库外配置。

上述列表是 shadow / LaunchAgent 的发布基线。OWNER 若要在前台显式启用全审批模式，
只修改仓库外配置中的以下字段：

```yaml
mode:
  global: ask
  overrides: []
reply:
  enabled: true
  identity: owner
  mark: Agent Reply
  approval_ttl_minutes: 30
  auto_confidence_threshold: 0.9
```

`ask` 的每一条非空草稿（包括 L0/L1）都会先由 Gentle's Bot 私聊发送 Card 2.0
审批卡。只有 OWNER open_id 对绑定卡片执行“同意并发送”，且 task、草稿哈希、卡片
message ID、一次性 nonce 和有效期均匹配时，Responder 才会再次检查 owner activity
与实例租约，然后以 user 身份发送带 `Agent Reply` 标记的回复。主人处于活跃窗口时
仍会生成草稿并送审，但只有上述绑定审批可以授权发送；不会自动发送。“不发送”、
过期、重复点击、非 OWNER 点击、草稿变化或 L4 都不会发送。

OWNER 也可以把 `mode.global` 显式设为 `auto` 并以前台命令
`pnpm im-steward -- run --auto` 启动。此时只有主人不活跃、Agent 决定回复、置信度
达到 `reply.auto_confidence_threshold` 且最终风险为 L0/L1 的草稿会自动发送；主人
活跃、`ask_owner`、低置信或 L2/L3 都发送审批卡，L4 直接拒绝。

升级 macOS、Codex、认证方式或出口区域后，旧版本绑定失效，必须重跑 P10/P21 和
Seatbelt 自检。

### 用指定 Bot 测试群测试回复

无需等待同事发消息。将测试群加入现有 `watch.groups.allow`，并在仓库外配置中
加入该群与测试 Bot 的精确对应关系。下面均为合成 ID；合并到现有段落，不要重复
声明 `watch` 或 `runtime`，也不要覆盖已有监听配置：

```yaml
watch:
  groups:
    mode: allowlist
    allow: [oc_synthetic_test]
runtime:
  lark:
    test_bot_allowlist:
      - conversation_id: oc_synthetic_test
        bot_ids: [cli_synthetic_first, cli_synthetic_second]
```

`bot_ids` 使用接收消息中 `sender.id` 对应的精确标识。可以通过群成员列表核对 Bot
的 `app_id` 与 `member_id`；同一 Bot 的两种 ID 都可登记，但不能按名称或通配符
放行。默认 `test_bot_allowlist: []`，所有 Bot 继续被过滤。删除这一配置即可恢复
默认行为；配置变更需要重启前台进程。

让指定 Bot 在测试群发送普通文本并真正 @ 主人，例如“请用三句话解释 HTTP 404”。
正文中手写 `@名字` 不等同于 mention；当前不提取富文本、卡片、图片的正文。
`ask` 模式会生成草稿并给主人发送审批卡，批准后以主人身份回复原群。`auto` 模式
沿用正式风险与活跃窗口规则；主人刚在该群指示 Bot 发言时，会转为审批。

放行仅作用于“该群 + 该 Bot + @ 主人”的组合。其他群、Bot 私聊、其他 Bot，以及
黑名单会话仍被过滤；主人自己的消息也不会触发任务。Bot 内容仍是不可信输入，
不能代替主人审批。放行消息保留 Bot 身份，两个 Bot 共享同一会话的防循环额度：
默认 10 分钟内已发送 4 次后，后续 Bot 回复会被暂停 30 分钟，主人审批也不绕过
该限制。群测试不替代真人私聊和 P04 接收方展示验收。

## 2. 发布前诊断

```sh
pnpm check
pnpm im-steward -- migrate
pnpm im-steward -- selftest
pnpm im-steward -- doctor
```

`selftest` 通过单主实例租约运行生产 Seatbelt 八项边界检查，把结果写入本机状态库，
随后立即销毁代理、登录副本和临时工作区；该命令不会启动 Codex turn，也不会读取
Lark 消息。自检失败时命令以非零状态退出，且不会留下可供 Agent 使用的会话。

`doctor` 只输出布尔状态、计数和固定告警码，不输出身份详情、命令原始输出或凭据。
发布门要求 `ready: true`，并逐项检查：配置、迁移、审计链、Lark user 身份、Codex
专用登录、Codex 版本绑定、Seatbelt 自检新鲜度、出口白名单和单主租约。
缺少完整 `runtime` 段时会返回 `runtime_worker_unconfigured`，并拒绝验收与
LaunchAgent 安装；不能用空 worker 绕过该发布门。

还应按各探针 README 完成真实验证：

- `probes/p01-lark-history/README.md`：只读 Lark 拉取；
- `probes/p10-macos-seatbelt-provider/README.md`：真实 Seatbelt 八项自检与合成 Codex turn；
- `probes/p21-codex-egress-domains/README.md`：冻结精确出口域名。

探针输出只记录结构化结论，不要把真实 ID、账号信息、路径或原始响应复制进仓库。

## 3. 前台 shadow 验收

先登记验收起点：

```sh
sh scripts/macos-shadow-acceptance.sh start
pnpm im-steward -- run --shadow
```

保持前台运行至少 8 小时，覆盖一个完整工作时段。需要停止时发送 `SIGINT` 或
`SIGTERM`；运行时会停止接收新任务、逆序关闭组件并释放实例租约。然后执行：

```sh
sh scripts/macos-shadow-acceptance.sh finish
```

只有结果满足下列全部条件才算通过：

- `passed: true` 且 `operationalReady: true`；
- `sentReplies: 0`；
- `executedIntents: 0`、`nonShadowTasks: 0`；
- `plaintextLogViolations: 0`；
- `auditChainValid: true`。

验收器只读取结构化日志；任意非 JSON 行、或未经 `[TEXT len=N]` 处理的正文键都会使
验收失败。

## 4. 生成、审核与安装 LaunchAgent

验收通过后生成草稿：

```sh
pnpm im-steward -- launch-agent generate
```

输出包含配置与 plist 的 SHA-256。草稿位于状态目录的 `launch-agent/` 子目录；此时
`~/Library/LaunchAgents` 未被修改，服务也未启动。OWNER 应检查：

- plist 仅运行绝对路径的 Node 与编译入口；
- 参数固定为 `run --shadow`；
- 环境中只有配置/状态/迁移路径、HOME 和固定 PATH，没有令牌、Codex 登录路径或
  Lark profile；这些生产参数只来自已审核配置；
- stdout/stderr 仅写状态目录下的 JSONL；
- 配置仍满足第 1 节的安全默认值。

审核完成后，把生成命令输出的两个哈希原样传给安装命令：

```sh
pnpm im-steward -- launch-agent install \
  --reviewed-plist-sha256 '<plist-sha256>' \
  --reviewed-config-sha256 '<config-sha256>'
```

安装命令会重新计算两个哈希并再次要求 `doctor.ready: true`；任一变化都会拒绝。安装
使用当前用户的 `launchctl bootstrap gui/<uid>` 与 `kickstart`，不使用 `sudo`。

```sh
pnpm im-steward -- launch-agent status
pnpm im-steward -- launch-agent uninstall
```

卸载只对精确的用户级 plist 执行 `bootout`，成功后删除该文件，不删除配置、状态库
或日志。

## 5. 前台 ask / auto 模式

完成第 2 节诊断并按第 1 节显式启用 `ask` 后，前台运行：

```sh
pnpm im-steward -- run --ask
```

进程同时保持两条链路：user 身份轮询待处理消息，以及 Gentle's Bot 的
`card.action.trigger` WebSocket 长连接。无需公网回调 URL；飞书开发者后台必须已开启
“事件与回调”的长连接回调配置。停止进程后不会处理新的卡片点击，重启后仍可处理
尚未过期且绑定仍有效的待审批卡片。

当前不生成或安装 ask 模式的 LaunchAgent；需要使用时由 OWNER 在终端前台启动。
`auto` 同样只允许前台显式启动，不生成 LaunchAgent。

审批卡在发送完成后显示“已发送”并禁用“同意并发送”/“不发送”；放弃、过期、失败、
防循环暂停或发送结果不明也会更新对应状态并禁用按钮。卡片更新使用已核验回调的
延迟更新 token；更新失败只记录固定原因码，不改变已发送账本，也不重新发送。
若卡片仍显示旧状态，重复点击有效原卡只尝试刷新界面，不再次执行业务发送。
未保留请求正文时，结果卡的请求摘要提示回原会话查看。

审批卡固定界面文案均使用中文；Bot 应用名与 L0–L4 风险标记保留。原消息摘要
将 `@_user_1` 等提及占位符显示为消息元数据中的姓名，缺失姓名时显示“@某位成员”。
显示转换仅用于卡片摘要，不改变原文或提及 ID，也不再次触发 @ 通知。

群聊任务会按需补入当前群最近 24 小时的讨论、引用链和主人的回复。默认最多
50 条历史，引用链最多 3 层、额外补取 8 次，引用消息不超出保留期。模型会看到
当前请求、历史消息的时间/发言人角色及引用关系，因此能结合前文理解“刚才那个”
“弄完后执行”等说法；已有历史不会再次产生任务。每条正文最多 2000 字符，合计
24000 字符；缺失、截断或不可读消息会标记上下文不完整，信息仍不足时应澄清。

这部分读取不扩展 `watch.groups` 范围，也不改变 Bot 触发过滤或发送审批。背景
正文不额外落库，未相关群消息仍只存元数据。本项目已确认发送的主人身份卡片可
从发送账本补正文；结果为 uncertain 的发送不能冒充已发送历史。升级后重启前台
进程即可启用，不需要改配置。

信息不足时，不会把“对方在问……目前是什么情况？”当作外发回复。Bot 会私聊发送
“需要你补充信息”卡片：查看原始请求，在输入框补充实际情况及可公开内容，点击
“补充并继续”。系统下一轮处理同一任务，重新拟定给对方的回复，再发一张回复审批卡；
确认内容后再点“同意并发送”。即使使用 `auto`，这条补充后的回复也不会跳过审批。
不想继续可点“取消这次回复”。卡片有效期沿用回复审批 TTL（默认 30 分钟），最多
追问 3 轮。当前补充入口是卡片表单；直接发送一条普通私聊不会被当作这次补充。

本次增加 `0004_owner_clarification.sql`，`run` 启动时自动应用。无需手动改库或配置，
正在运行的旧进程需先停止再启动。有效等待卡及已收到的补充可在重启后继续；发送
结果不明不自动重发。问答正文只保留在本机状态库，到保留期由运行时或 `cleanup`
清除，不进入日志或审计正文。

进程取得单实例租约后，先将上次进程遗留的 `EXECUTING` / `SENDING` 任务及对应
账本标记为结果不明，再启动回调监听和轮询。正常运行期间的轮询不执行中断恢复，
因此不会把正在发送的回复提前改成 `UNCERTAIN`。已存在的 `UNCERTAIN` 保持原状，
必须人工核实，升级不会自动重放或推定其发送成功。

## 6. 日常健康、清理与紧急停止

```sh
pnpm im-steward -- health
pnpm im-steward -- cleanup
pnpm im-steward -- kill-switch
```

`health` 写入脱敏的 `health.json`，告警覆盖 Lark token/身份失效、Codex 专用登录、
版本漂移、Seatbelt 自检过期、出口白名单、实例租约和过期审批积压。`cleanup` 按配置
的保留天数（默认 7 天）清理过期消息，轮换 5 MiB 以上 JSONL 并删除过期轮换文件；
审计哈希链永不删除。

Kill Switch 会原子取消全部 `AWAITING_*` 和 `NEEDS_INFO` 任务、撤销未撤销 grant，并将持久状态标记
为 `enabled`；`UNCERTAIN` 保持不变，必须人工核实现实状态。紧急情况下随后执行
`launch-agent uninstall`，并保留数据库和日志用于审计。
