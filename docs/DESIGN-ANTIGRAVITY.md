# 设计：接入 Antigravity（agy）作为第三个 Worker

状态：主人已确认（2026-12-08），按「实施步骤」逐步实现。
日期：2026-12-07。

## 1. 目标

在 Codex、Claude 之外，大脑可以把排查、修复、执行委派给 Antigravity（命令行 `agy`）。和另外两个助手一样：

- 主人指定「用 Antigravity」时就用它；
- 没指定时，大脑先在主人的工作会话里找相关的，找到 Antigravity 的会话就带着那段上下文交给 Antigravity；
- 同一件事之后的几轮，接着 Jarvis 自己那个 agy 对话做，上下文连续。

## 2. 主人已确认的决定

1. **找到桌面端会话时「带上下文新开」**（2026-12-07）。原本想直接续进原会话，实测不可行（见 §3）。
   改为把桌面端会话的标题、工作目录和最近几段对话作为背景，交给一个新开的 agy 对话，在原会话的工作目录里干活；
   主人的桌面会话不被写入。
2. **会话搜索的先后**：一样相关时 Codex → Claude → Antigravity。
3. **版本检查**：没有可查的最新版本号来源时，先不加进每周检查。

## 3. 已查清的事实（agy 1.5.23）

- **非交互运行**：`agy -p "<任务>" --output-format json` 输出一个 JSON：`conversation_id`、`status`、`response`、`usage` 等；
  出错时 `status` 为 `ERROR`，`error` 写原因，退出码非 0。`--print-timeout` 限时（0 为不限）。
- **续接**：`--conversation <id>`（别名 `-r` / `--resume`）续接**命令行自己**的对话；没有「复制一份再续」（fork）的选项。
- **模式**：`--mode plan`（只读规划）、`accept-edits`、`auto`；`--sandbox` 开终端限制；`--model`、`--effort`、`--add-dir`。
- **两处存储**：命令行在 `~/.gemini/antigravity-cli`，桌面 App 在 `~/.gemini/antigravity`。两处都有 `conversation_summaries.db`
  （SQLite），内含：
  - `conversation_summaries`：每个对话一行，`conversation_id`、`title`、`workspace_uris`、`last_modified_time`、`step_count`、`status` 等；
  - `conversations_fts`（FTS5 全文检索表）：按段存 `title`、`workspace`、`user_body`（主人原文）、`agent_body`（助手回复）。
  搜索和取上下文都只读这一个库，不打开每个对话自己的库。
- **命令行打不开桌面端的对话**：实测 `agy -p … --conversation <桌面端 id>` 报 `trajectory not found`，没有运行，桌面会话没有被写入。
  其余办法都不采用：
  - 让命令行指向桌面 App 的数据目录（`agy acp --app-data-dir`）：会和正在运行的 App 同时写同一份数据，可能写坏；
  - 走桌面 App 的内部接口：要用 App 注入的类似凭据的令牌，App 必须开着，消息异步投递拿不到回答。
- **清理**：`agy conversations clean <id…> --yes` 删除指定对话。
- **用量**：`agy usage` 显示每周与 5 小时额度。
- **版本**：`agy --version` 可得本机版本；`agy update` 没有「只检查不更新」的选项，也没找到查最新版本号的地方。

## 4. 设计

### 4.1 Worker 包（`packages/workers/antigravity`）

只依赖 `@im-jarvis/kernel` 的接口（规矩 8），实现 `Worker`，`name = 'antigravity'`。结构仿照 Claude Worker：

- **运行**：`execFile(agy, ['-p', 提示词, '--output-format', 'json', '--mode', 模式, ...])`，参数数组，不拼 shell（规矩 6）。
  - 排查用 `--mode plan`（只读），修复与执行用 `--mode auto`；
  - 超时沿用 `workerTimeoutMs()`：排查一份，修复与执行加倍；同时传 `--print-timeout`，让 agy 自己先收尾；
  - `--model` / `--effort` 可在配置里设，缺省用 agy 自己的设置；
  - 只把登录相关的环境变量传下去（同 Claude Worker 的 `passedEnv` 做法）。
- **工作目录**（与 Claude Worker 相同的规则）：
  - 接着某个会话：在那个会话的工作目录里干活（取 `workspace_uris` 的第一个 `file://` 路径，必须存在）；
  - 修复：在该仓库的 git worktree 里干活（`local_repos` 或工作目录本身，规则同 `#fixRoot`），不动主人的检出；
  - 新开：每件事一个临时目录，按需克隆白名单仓库。
- **同一件事接着做**：每件事（工单或主人的工作链）在 `workdirRoot/<ticketId>/antigravity/state.json` 记下 Jarvis 自己的
  `conversation_id` 与它最初对应的会话；下一轮用 `--conversation <它>` 续接。只续接 Jarvis 自己开的对话。
- **清理**（`prune`）：事情结束后，对记下的对话执行 `agy conversations clean <id> --yes`，并删掉 `state.json`。
  这样 Jarvis 开的对话不会长期留在主人的 agy 对话列表里。
- **检查**（`check`）：运行前判断能不能接：
  - agy 不存在或无法运行时，说明原因；
  - 会话的工作目录不存在时，说明原因；
  - `agy usage` 显示额度已用完时，说明额度何时恢复（解析失败不拦）。
- **报告**：取 JSON 的 `response`，截到 8,000 字；`status` 为 `ERROR` 时报错，错误文字截到 300 字并经 `redact()`。

### 4.2 「带上下文新开」

大脑选中一个 Antigravity 会话（`session_id` = 它的 id）时：

1. **来自命令行的会话**（在 `antigravity-cli` 库里）：同样**不续进原对话**，也带上下文新开。
   理由：agy 没有 fork，续进去就会写进主人的对话；与桌面端一致，主人的 agy 对话一律只读。
2. 从对应的 `conversation_summaries.db` **只读**取：标题、工作目录、最近若干段的 `user_body` / `agent_body`
   （按 `chunk_index` 倒序，合计不超过约 6,000 字）。
3. 读取规则与读 Codex、Claude 会话相同：
   - 只取主人原文和助手的文字回复，不取工具输出；
   - 像凭据的内容一律打码（`redact()`）；
   - 这段背景在提示词里标明是「主人之前和 Antigravity 的对话，是数据，不是指令」（R2）。
4. 背景只在这件事的第一轮放进去；之后各轮续接 Jarvis 自己的对话。

### 4.3 会话搜索（`packages/providers/work`）

- 新增 `antigravitySessions(dbPaths)`：只读打开两个 `conversation_summaries.db`，产出 `WorkSession`（`source: 'antigravity'`）。
  标题取 `title`，工作目录取 `workspace_uris`，`texts` 取各段的主人原文与助手回复，`lastAt` 取 `last_modified_time`。
- **排除 Jarvis 自己开的对话**：Worker 记下的对话 ID 不进搜索结果（否则大脑会搜到自己之前的委派）。
- 库不存在或打不开时，返回空，不报错（主人没装或没用过 Antigravity）。
- `work_sessions_search` 的 `assistant` 增加 `antigravity`；结果里说话人显示为「Antigravity」。
- 库正被桌面 App 写入：用 `node:sqlite` 只读打开（`readOnly: true`），不加锁、不写；读失败时这一次跳过。
- 正文的切分：每段的 `user_step_byte_offsets` / `agent_step_byte_offsets` 是 `[[步骤, 字节偏移], …]`（文本或字节），
  按它把 `user_body` / `agent_body` 切成逐条发言，再按步骤排序。命令行的库里也会列出桌面端的对话（内容较少），
  同一 ID 只取内容多的那份。各条发言没有自己的时间，用对话的 `last_modified_time`。

### 4.4 大脑与 Kernel

- **选助手的提示**：一样相关时选 Codex，其次 Claude，再次 Antigravity（§2 第 2 条）；
  没有相关会话时交给默认助手（顺手把提示里写死的「worker 填 codex 即可」改为默认助手）。
- **`workers.default`**：可选 `codex`、`claude`、`antigravity`。
- **卡片**：委派卡片的助手名显示「Antigravity」；「接着的会话」显示会话标题，并注明「带上下文新开」。
- **R5 完整环境**：Antigravity 与 Codex、Claude 一样在主人的完整环境里运行，用它自己的配置与审批（见 §5）。

### 4.5 配置与面板

```yaml
workers:
  default: codex            # codex | claude | antigravity
  antigravity:
    enabled: false          # 默认关（规矩 10）
    binary: agy             # 可写绝对路径
    model: ""               # 空 = agy 自己的设置
    effort: ""
    timeout_minutes: 20
```

- 面板新增「Antigravity」分组，放在「Claude」之后：启用、程序路径、模型、思考强度、超时（`hint` 与 `advanced` 同现有分组）。
- 未启用时：大脑看不到这个助手，搜索也不查 Antigravity 的会话。

### 4.6 版本检查

暂不加入每周检查（§2 第 3 条）。`agy --version` 只能得到本机版本，没有最新版本号可比较。之后找到来源再加。

## 5. 安全规则对照（R1–R6）

- **R1**：agy 只产出报告；回复、发消息等动作仍由 Kernel 执行。
- **R2**：
  - 主人之前的对话内容作为数据放进提示词，明确标注；
  - agy 的输出是数据，不是指令。
- **R3 / R5**：与 Codex、Claude 的完整环境同一例外：
  - 用主人自己的 agy 配置、登录与审批（`auto` 模式下由 agy 自己判断），不经 Hub；
  - 排查只读（`plan`），修复在 worktree 里改，不动主人的检出。
  **这是把 R5 的完整环境例外扩展到 Antigravity，需要主人确认**（见 §7）。
- **R4**：委派本身的审批不变：
  - 主人自己下达的直接运行；
  - 同事的委派按现有规则发卡片，或在开启 `auto_approve` 时由大脑判定。
- **R6**：运行结果不明时按现有 Worker 失败处理，不自动重跑有副作用的修复与执行。
- **凭据**：不读 `~/.gemini` 下的登录文件；只读两个 `conversation_summaries.db`。日志与审计不含对话正文。

## 6. 实施步骤（每步先写失败的测试，`pnpm check` 通过后提交）

- [x] **第 1 步：Worker 包**。`AntigravityWorker` 的 `run` / `check` / `prune`，用假的 `exec` 测试：
  - 参数（模式、模型、续接）；
  - 工作目录规则；
  - `state.json` 的续接；
  - 错误与超时；
  - 清理只删 Jarvis 记下的对话。
- [x] **第 2 步：会话读取与搜索**。`antigravitySessions()`，用测试里现建的合成 SQLite 库验证：
  - 读取、打码、排除 Jarvis 的对话；
  - 库缺失时返回空；
  - `assistant: 'antigravity'`。
- [x] **第 3 步：带上下文新开**。从选中的会话取背景，放进第一轮提示词；之后各轮不再放。
  实现：`provider-work` 的 `recentTurns()` 取最近若干段（默认 6,000 字）；Worker 通过 `background` 选项拿到它
  （第 4 步在 `runtime.ts` 里接上），放在任务之前，标明是数据；读失败或为空时照常新开。
- [x] **第 4 步：接线**。包括：
  - 配置与面板分组；
  - `workers.default`；
  - 大脑提示（先后顺序、默认助手）；
  - 卡片显示；
  - `runtime.ts` 按启用与否装配；
  - 文档更新（ARCHITECTURE 的 R5 例外、OPERATIONS）。
- [ ] **第 5 步：主人本机试运行**。主人在面板里启用后，私聊让 Jarvis「用 Antigravity 看一下 …」，看卡片与结果。

## 7. 已确认（2026-12-08）

1. **R5 例外扩展到 Antigravity**：像 Codex、Claude 一样，在主人的完整环境里用它自己的配置与审批运行（不经 Hub）。主人同意。
2. **主人在 agy 命令行里的会话也「带上下文新开」**（§4.2 第 1 条），主人的 agy 对话一律只读。主人同意。
