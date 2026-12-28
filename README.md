# im-jarvis

个人 IM 助手：常驻后台读取飞书（Lark）与 Slack 的私聊和群聊，由中央大脑（基于 Pi + DeepSeek，可按配置切换模型）理解、归类与分派，必要时委派专业编码 Agent（Codex CLI / Claude Code / Antigravity），经确定性内核与策略审批把关后，以主人身份回复或交由主人确认。

> 架构与安全不变量（R1–R6）见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，完整运维与配置说明见 [`docs/OPERATIONS.md`](docs/OPERATIONS.md)，开发约定见 [`AGENTS.md`](AGENTS.md)。

## 核心能力

- **多渠道并行接入**
  - **飞书（Lark）**：以主人身份轮询读取并辅以 Bot 事件低延迟唤醒，回复自带代发小字标识；支持飞书用户登录失效/即将过期时通过卡片一键续期。
  - **Slack**：基于 Socket Mode 与飞书并行运行，监听指定频道或全部私聊，以主人身份带标识回复。
  - **控制面**：审批卡片、看板、通知与主人下达的任务统一在一个平台的 Bot 私聊里，由 `control.platform` 选飞书或 Slack；移到 Slack 后可以关掉飞书。
- **按事推进与少打扰**
  - 群聊只处理与主人相关的消息（明确判定 + 路由器二次判定），自动合并连发消息；路由器按**工单（Ticket）**与**诉求（Ask）**跨天、跨会话跟踪事项，维护**主题与主题记忆**。
  - 提供看板卡片、带快捷选项的结构化提问、收到回执表情、「稍后回复」提醒与未找主人消息的收件箱摘要。
  - 主人本人在会话发言后，既有诉求自动转为「待核对」并作废旧草稿，避免抢答；支持在 Bot 私聊里临时将指定会话**托管**给其他 Agent。
- **多专业 Agent 委派**
  - 支持 **Codex CLI**、**Claude Code** 与 **Antigravity（`agy`）** 三个 Worker，支持排查（只读）、修复（独立 worktree / 沙箱改动并开 Draft PR）与执行模式。
  - 默认将 Codex 运行在 macOS Seatbelt 沙箱 + 出口白名单代理内（含启动前八项自检）；也支持按需开启完整环境、读取本机工作上下文并接着主人的已有会话继续推进。
- **主人任务、主动性与自进化手册**
  - 在飞书 Bot 私聊中直接下达查询、代发草稿、委派、待办提醒、增减监听会话、托管会话等指令。
  - 支持 GitHub 只读监听（通知与工单关注的 PR）、零 token 条件等待（PR 合并 / CI 完成 / HTTP 探针）与主动规则（`shadow → confirm → auto` 渐进放开）。
  - 支持主人手写手册（`playbook.md`）与可自进化的学习手册（`playbook.learned.md`），持续积累「去哪查什么」与工作约定。
- **安全可控（R1–R6）**
  - 只有纯确定性的 Kernel 执行状态迁移与出站动作，Brain 与 Worker 只产出提议；外部消息、网页、PR 评论、图片与 Worker 输出一律按数据处理。
  - 支持全局与会话级 `ask` / `auto` 模式、全局 `paused` Kill Switch、审批卡片哈希绑定与一次性 nonce、凭据过滤与只追加的脱敏审计日志。
- **本机面板与运维**
  - 内置本机 Web 面板（`jarvis ui`，仅监听 `127.0.0.1` + 一次性令牌），可查看状态与审计，并在线编辑手册、配置及重启服务。
  - 支持配置文件热重载、macOS `launchd` 常驻托管、零 token 健康检查（`jarvis health`）以及合成数据集回放评测（`jarvis replay`）。

## 快速开始

### 环境要求

- Node.js `>= 22.19.0`（直接运行可擦除 TypeScript，内置 `node:sqlite`，无需构建步骤）
- pnpm `9+`
- 已登录的 `lark-cli`（user 身份读/发消息，bot 身份发卡片与收事件）
- 模型凭据环境变量（默认 `DEEPSEEK_API_KEY`；换其他模型时设置对应 provider 的环境变量）
- 按需准备：`gh`（GitHub 能力）、`codex` / `claude` / `agy`（对应 Worker）、Slack 用户/应用令牌

### 安装与运行

> 以下涉及真实凭据与本机环境的步骤由主人本人执行。

1. 安装依赖：

   ```sh
   pnpm install
   ```

2. 准备配置文件与手册（仓库内仅保留示例，切勿提交真实 ID 或密钥）：

   ```sh
   mkdir -p ~/.config/im-jarvis
   cp docs/config.example.yaml ~/.config/im-jarvis/config.yaml
   cp docs/playbook.example.md ~/.config/im-jarvis/playbook.md
   ```

   编辑 `~/.config/im-jarvis/config.yaml`，填入你的 `owner.open_id` 与要监听的会话（首次建议先只放测试群和测试私聊，保持 `mode: ask`）。

3. 自检并启动：

   ```sh
   export DEEPSEEK_API_KEY=...
   pnpm jarvis doctor      # 检查 Node、配置、凭据来源、lark-cli、状态库等
   pnpm jarvis selftest    # 如启用 Codex 沙箱，运行八项沙箱自检
   pnpm jarvis run         # 常驻运行；Ctrl-C 优雅退出
   ```

配置目录默认在 `~/.config/im-jarvis/`，状态库与日志默认在 `~/.local/state/im-jarvis/`（可通过环境变量 `IM_JARVIS_CONFIG`、`IM_JARVIS_STATE_DIR` 覆盖）。更详细的首次验证、Slack 配置、Worker 配置与 `launchd` 托管步骤见 [`docs/OPERATIONS.md`](docs/OPERATIONS.md)。

## 常用命令

### CLI（`pnpm jarvis <命令>`）

| 命令 | 说明 |
|---|---|
| `run` | 启动 Jarvis（常驻运行，支持配置热重载） |
| `pause` / `resume` | 全局 Kill Switch：暂停（只收不处理、作废待审批、中止 Worker）与恢复 |
| `status` | 查看运行状态、待审批与任务概况 |
| `control` | 在 Bot 私聊中重新发送一张「控制面板」卡片（手机端暂停/恢复） |
| `resolve <task>` | 确认一个「结果不明（`uncertain`）」的任务已由主人核实 |
| `doctor` | 检查运行环境、配置、模型凭据来源、工具与状态库 |
| `selftest` | 运行 Codex 沙箱八项自检（不拉起 Codex） |
| `ui [--port N]` | 启动本机面板（查看状态与审计、编辑手册与配置、重启托管服务） |
| `health` | 零 token 健康检查（`ok` / `stalled` / `lost`，退出码 `0` / `1` / `2`），状态变化时通知主人 |
| `service install` / `uninstall` | 安装或移除 macOS `launchd` 常驻托管与每 5 分钟健康检查 |
| `slack-test` | 在你与自己的 Slack 私聊里发一条示例回复，预览格式 |
| `replay <数据集> [--gate-only]` | 用合成数据集回放评测唤醒判定、大脑决策、路由与主题归类准确率 |

### 开发与校验

```sh
pnpm test                # 运行 vitest 单元测试（不联网、仅使用合成数据）
pnpm test:coverage       # 运行测试并统计覆盖率
pnpm typecheck           # TypeScript 类型检查（strict + noUncheckedIndexedAccess）
pnpm lint                # ESLint 检查（含跨包依赖方向约束，零警告）
pnpm check               # 完整检查：typecheck + lint + test + check:private-data
```

## 仓库结构

依赖方向由 lint 强制为 `app → 插件（channels / brain / hub / providers / workers / sandbox） → kernel`，插件之间不互相 import：

```text
packages/
  kernel/               # 确定性内核：领域模型、状态机、工单/诉求、策略、审批、审计、SQLite 存储、调度
  brain/                # Pi 封装、提示词、上下文组装、大脑工具与模型路由
  hub/                  # Capability Hub：能力注册表、策略流水线、进程内与任务级 MCP 传输
  channels/
    lark/               # 飞书（Lark）渠道：轮询、Bot 事件、卡片交互与登录续期
    slack/              # Slack 渠道：Socket Mode 监听、补读与代发
  providers/
    im/                 # IM 只读与跨会话授权读取能力
    github/             # GitHub 能力（基于 gh CLI）：白名单查询、Draft PR、转 Ready 与只读监听
    work/               # 本机工作上下文检索（Claude Code / Codex / Antigravity 会话）
  workers/
    codex/              # Codex CLI Worker（沙箱 / 完整环境，排查、修复、执行与会话分叉）
    claude/             # Claude Code Worker（完整环境，新开与会话分叉）
    antigravity/        # Antigravity（agy）Worker（完整环境，带上下文新开与额度检查）
  sandbox/              # macOS Seatbelt 沙箱配置、出口白名单代理与八项自检
  app/                  # 组合根、CLI、配置解析与热重载、本机面板、launchd 托管、回放评测
scripts/
  check_private_data.ts # 提交前敏感信息与真实 ID 扫描
docs/                   # 架构、运维、设计文档与配置/回放示例
```

## 相关文档

- [`docs/OPERATIONS.md`](docs/OPERATIONS.md)：准备、运行、模式、各 Worker、Slack、托管、本机面板与排障
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)：v2 总体架构、R1–R6 安全不变量、模块职责与里程碑
- [`docs/config.example.yaml`](docs/config.example.yaml) / [`docs/playbook.example.md`](docs/playbook.example.md)：配置与主人手册示例
- [`docs/DESIGN-MATTERS-ASKS.md`](docs/DESIGN-MATTERS-ASKS.md)：工单与诉求设计
- [`docs/DESIGN-SLACK.md`](docs/DESIGN-SLACK.md)：Slack 渠道设计
- [`docs/DESIGN-ANTIGRAVITY.md`](docs/DESIGN-ANTIGRAVITY.md)：Antigravity Worker 设计
- [`docs/PLAN-M4-M7.md`](docs/PLAN-M4-M7.md)：M4–M7 实施计划
- [`AGENTS.md`](AGENTS.md)：仓库开发约定与硬规矩
