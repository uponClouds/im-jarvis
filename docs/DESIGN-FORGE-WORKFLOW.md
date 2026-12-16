# 设计：代码托管抽象（CodeForge）、GitLab 插件与通用工作流（Workflow v1）

状态：主人已确认，按「分阶段实施」在独立分支 `feat/forge-workflow` 上推进（GitLab 插件暂缓实现，架构上完整预留扩展口）。
日期：2026-12-15。

## 1. 目标与背景

im-jarvis 是开源项目，不同团队的代码托管平台、CI 体系、测试环境与发版流程差异很大：

- 托管平台不一定是 GitHub，很多团队使用自建 GitLab（常见多级子群组路径 `group/subgroup/repo`）、Gerrit 或内部 Git 平台。
- 收到线上 bug 到排查、修复、提 PR/MR、等 CI、合并、发版验证，这条链路中「阶段流转、审批卡点、零 token 条件等待、失败回环」是**通用编排能力**；而「怎么跑单测、怎么打 tag、怎么走公司发版系统」是**团队专属流程**。

本次设计的目标是用**三层解耦**把通用能力沉淀到 Jarvis，把团队差异彻底留给零代码配置：

1. **代码托管层（`CodeForge` 端口 + 插件）**：把目前写死在 Kernel 与配置里的 GitHub 抽象为平台无关的 `CodeForge` 接口（与 Lark/Slack 共享 `Channel` 同构），先提供 `github`（兼容现有配置）与 `gitlab`（支持自建域名与多级子群组）两个插件，并支持**零托管插件模式**（仅靠 `local_repos` + 助手也能跑完整流程）。
2. **流程编排层（Kernel `Workflow` v1 状态机）**：确定性多阶段状态机，持久化到 SQLite，重启可恢复；统一负责阶段推进、卡点审批、零 token 条件等待（CI / 合并 / 健康检查）与有界失败回环。
3. **团队执行层（声明式 YAML + 本地 Skill 挂载）**：用户通过 `workflows/*.yaml` 编排阶段，并用 `skill` 或 `prompt` 挂载自己本机的全局 Skill / CLI / MCP，**无需改一行 Jarvis 代码**即可适配任意公司的发版体系。

**非目标**：

- 不在 Jarvis 里内置某家公司的具体发版脚本、审批单系统或 Jenkins/ArgoCD 专属客户端（这些由用户本机 Skill / MCP 承载）。
- 不做通用 DAG / 图形化编排器，v1 只做「线性阶段 + 显式失败回环（`on_failure`）」，保持简单、可预测、易审计。
- 不破坏现有 `github:` 配置与不使用工作流时的默认行为（100% 向后兼容）。

---

## 2. 现状：哪些地方默认写死了 GitHub

与接入 Slack 前的排查方式类似，先盘点当前代码库中与 GitHub 强耦合的位置：

| 位置 | 现状 | 问题 |
|---|---|---|
| `packages/kernel/src/github.ts` | `PullState`、`CheckState`、`ReviewState`、`pullChangeKinds` 语义已 90% 通用，但键格式写死 `github:<owner/repo>#<n>`，URL 正则写死 `github\.com/.../pull/`，仓库名正则仅允许两段 `owner/repo` | 不支持自建域名、不支持 GitLab 多级子群组（`group/sub/repo`）与 `/-/merge_requests/` |
| `packages/kernel/src/waits.ts`、`rules.ts` | `WaitSpec` 直接依赖 `matchRepo`；`Engine.#probe` 和 `#pollGitHub` 直接拼 `https://github.com/...`；规则触发器 `kind: 'github'` | 等待与主动规则无法作用于 GitLab 或多托管实例 |
| `packages/providers/github/` | 能力命名为 `github.*`；缺少「查详细 CI 检查项」和「合并 PR」能力；`localRepoSnapshot` 挂在 github 包里 | 换平台后工具名与能力割裂；无托管平台时 `local_repos` 也被绑死 |
| `packages/app/src/config.ts:488` | 校验 `workers.local_repos` 的每个 key 必须存在于 `github.repos` 且为两段 `owner/repo` | 不用 GitHub 的用户根本配不了 `local_repos` |
| `packages/kernel/src/engine.ts` | 委派只支持单步 `investigate` / `fix` / `act`，开出 Draft PR 后流程即中断 | 无法把「排查 → 修复 → 提 PR/MR → 等 CI → 合并 → 发版验证」串成可控闭环 |

---

## 3. 设计一：代码托管抽象（`CodeForge`）

### 3.1 Kernel 端口（`packages/kernel/src/forge.ts`）

采用与 `RoutedChannel`（`packages/kernel/src/channels.ts`）一致的架构：Kernel 只依赖平台无关接口，不 import 任何具体托管插件（规矩 8）。

#### 仓库路径与匹配规则

- **多段仓库名**：允许 2～10 段路径（如 `my-org/app`、`group/platform/payments/api`），每段匹配 `[A-Za-z0-9_.-]{1,100}`，显式拒绝 `.` 与 `..`。
- **通配白名单**：
  - `org/*`：匹配该命名空间下**直接子仓库**（单层）。
  - `group/**`：匹配该群组下**任意层级子群组**的仓库（满足 GitLab 嵌套子群组）。
- **多实例消歧**：当用户同时配置多个托管实例（例如同时用 `github` 和自建 `gitlab`），且不同实例下恰好存在同名仓库路径时，支持用 `<forgeId>:<repo>` 显式指定（例如 `gitlab:my-org/api`）；路径唯一时直接写 `my-org/api` 即可。

#### 线程键与工单来源（向后兼容）

- 现有 GitHub 键 `github:<owner/repo>#<number>` **保持原样**，历史工单与订阅无需数据库迁移。
- 其他托管实例使用 `forge:<forgeId>:<repo>#<number>`（例如 `forge:gitlab:group/sub/api#42`），避免与未来聊天平台前缀冲突（`parseThreadKey` 只认聊天平台前缀）。
- `parseForgeKey(key)` 同时解析两种格式，统一返回 `{ forgeId: string; repo: string; number: number }`。
- `TicketBasis.source` 保留 `'github'` 兼容旧数据，新增 `'forge'`。

#### 核心类型与端口接口

```ts
export type ForgeKind = 'github' | 'gitlab';
export type CheckState = 'none' | 'pending' | 'success' | 'failure';
export type ReviewState = 'none' | 'review_required' | 'approved' | 'changes_requested';
export type NoticeReason = 'review_requested' | 'mention' | 'assign';
export type MergeMethod = 'merge' | 'squash' | 'rebase';

/** 一次变更请求（GitHub PR / GitLab MR）的统一状态快照。 */
export interface ChangeState {
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  title: string;
  url: string;
  /** 当前源分支 HEAD SHA；用于合并审批强绑定（R4/R6）。 */
  headSha: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  checks: CheckState;
  review: ReviewState;
}

/** 单条 CI 检查/任务明细，供大脑和失败回环定位原因。 */
export interface ChangeCheckItem {
  name: string;
  stage?: string;
  state: CheckState;
  url: string | null;
  summary?: string;
}

export interface ForgeNotice {
  forgeId: string;
  id: string;
  repo: string;
  number: number;
  kind: 'change' | 'issue';
  reason: NoticeReason;
  title: string;
  url: string;
  updatedAt: number;
}

/** 单个代码托管实例的确定性只读 + 元数据端口。 */
export interface ForgeWatch {
  readonly id: string;
  readonly kind: ForgeKind;
  readonly label: string;
  readonly host: string;
  matchRepo(repo: string): string | null;
  extractChangeLinks(text: string): { repo: string; number: number }[];
  changeUrl(repo: string, number: number): string;
  issueUrl(repo: string, number: number): string;
  notifications(since: number, signal: AbortSignal): Promise<ForgeNotice[]>;
  change(repo: string, number: number, signal: AbortSignal): Promise<ChangeState | null>;
  checks(repo: string, number: number, signal: AbortSignal): Promise<ChangeCheckItem[]>;
}
```

- **组合路由 `RoutedForge`**（`packages/kernel/src/forge.ts`）：持有多个 `ForgeWatch`，按 `forgeId` 或仓库归属路由 `change()` / `checks()` / `changeUrl()`；轮询 `notifications()` 时合并所有启用了轮询的实例，某个实例短暂故障只记录告警、不拖垮其他实例（与 `RoutedChannel` 故障隔离一致）。
- **`localRepoSnapshot` 解耦**：把仅依赖本机 `git` 的本地仓库快照函数从 `packages/providers/github` 拆出（迁至 `packages/providers/git` 或 `packages/app`），不再要求 `local_repos` 必须属于某个 Forge 白名单。用户即使**一个 Forge 都不配**，也能只配 `repos.local` 让助手在本地仓库排查/修复/执行。

### 3.2 统一 Capability Hub 能力集（`forge.*`）

通过 `RoutedForge` 向 Hub 注册一套平台无关的能力（大脑工具列表不随托管平台数量膨胀）：

| 能力名 | 风险等级 | 说明 |
|---|---|---|
| `forge.issue.read` | L0（白名单外 L3） | 读 Issue 详情与最近评论 |
| `forge.branches.list` | L0（白名单外 L3） | 按关键字列分支与 HEAD SHA |
| `forge.change.list` | L0（白名单外 L3） | 按关键字/状态查 PR 或 MR |
| `forge.change.checks` | **L0（新增）** | 查指定 PR/MR 的 CI 检查/流水线作业明细及失败摘要 |
| `forge.draft_change.create` | L1（`auto_draft_repos` 且无敏感标记） / L2（其余） / L3（含 `secret` 或白名单外） | 可信侧直接通过 API 建分支、提交并开 Draft PR/MR，不在助手写过的文件上跑 `git` |
| `forge.change.ready` | L2（白名单外 L3） | Draft PR/MR 转为 Ready for review，始终需主人审批 |
| `forge.change.merge` | **L2（新增，仅限 `allow_merge_repos`，其余 L3）** | 合并 PR/MR；参数与审批哈希**强绑定 `repo`、`number`、`head_sha`、`method`**；执行时校验远端 HEAD 仍等于 `head_sha`，若有人补推过提交则拒绝执行并重新走审批（R4/R6） |

> 默认值保守（规矩 10）：`allow_merge_repos` 默认为空 `[]`，即默认禁止通过 Hub 合并任何仓库；必须由主人按仓库显式开启。

### 3.3 配置格式与向后兼容

```yaml
# 新格式：支持多实例、自建域名、多级子群组
forges:
  - id: github                         # 唯一标识，供多实例消歧
    type: github
    host: github.com                   # 可选，支持 GitHub Enterprise 域名
    gh_path: gh
    repos:
      - my-org/web-app
      - my-org/*
    auto_draft_repos:
      - my-org/web-app
    allow_merge_repos: []              # 默认空；显式列出才允许 L2 审批合并
    watch_minutes: 5

  - id: gitlab
    type: gitlab
    host: gitlab.example.internal      # 自建 GitLab 域名（默认 gitlab.com）
    token_env: GITLAB_TOKEN            # 从进程 env / 钥匙串读取，绝不落盘、不打印
    repos:
      - group/platform/*               # 直接子仓库
      - group/payments/**              # 含任意层级子群组
    auto_draft_repos: []
    allow_merge_repos: []
    watch_minutes: 5

# 本地仓库映射独立于具体托管平台（支持纯本地/Gerrit/多托管）
local_repos:
  my-org/web-app: /path/to/web-app
  group/platform/api: /path/to/api
  internal/legacy-service: /path/to/legacy-service   # 无需配任何 forge 也能用
```

**兼容旧配置**：

- 若配置文件中只有旧版 `github:` 段、没有 `forges:`，解析器自动将其规范化为 `forges: [{ id: 'github', type: 'github', host: 'github.com', ... }]`。
- 若 `workers.codex.owner_trusted.local_repos` 仍有值，自动合并进新的 `local_repos`（显式 `local_repos` 优先）。
- `rules` 中的 `kind: 'github'` 与 `waits` 中的 `pr_merged` 保持可读可运行，内部统一映射到通用 `forge` 事件与 `change_merged` 等待。

---

## 4. 扩展口预留：GitLab 插件（`packages/providers/gitlab`，暂缓实现）

> 2026-12-15 主人确认：现阶段不实现 `packages/providers/gitlab`，只通过 `CodeForge` 端口、多段仓库路径、多实例 `forges:` 配置与 `local_repos` 解耦完整预留扩展能力，后续按本节规格直接接入，无需改动 Kernel。

只依赖 `@im-jarvis/kernel`（规矩 8），不引入第三方 GitLab SDK（规矩 9），与 Slack 插件一致采用 Node 22 原生 `fetch` 调用 **GitLab REST API v4**。

### 4.1 为什么用 REST API v4 而不是 `glab` CLI

1. **零额外安装依赖**：用户无需在宿主机安装或维护 `glab` 版本，也不需要交互式 `glab auth login`。
2. **原生支持自建实例与多级子群组**：`host` 任意配置；仓库路径 `group/subgroup/repo` 用 `encodeURIComponent` 编码后直接作为 `/api/v4/projects/:id`，无歧义。
3. **单次原子提交开 Draft MR**：GitLab `POST /api/v4/projects/:id/repository/commits` 支持在一个 HTTP 请求里完成「基于 `start_sha` 建新分支 + 批量 `create`/`update`/`delete`（`encoding: 'base64'`）+ 写 commit」，再调用 `POST /merge_requests` 即可开出 `Draft:` MR，全程不在助手写过的文件上执行 `git`（保持与 GitHub Git Data API 同等安全模型）。
4. **原生支持合并 SHA 校验**：`PUT /merge_requests/:iid/merge` 原生接受 `sha` 参数，若远端分支 HEAD 已变化，GitLab 服务端直接返回 `409 Conflict`，天然保障审批时的 `head_sha` 强绑定。

### 4.2 接口映射明细

| `CodeForge` 能力 | GitLab REST API v4 映射 | 说明 |
|---|---|---|
| `forge.issue.read` | `GET /projects/:id/issues/:iid` + `/notes?per_page=20` | 过滤系统自动备注（`system: true`），正文/评论截断与 GitHub 一致 |
| `forge.branches.list` | `GET /projects/:id/repository/branches?search=&per_page=100` | 返回 `name` 与 `commit.id`（12 位短 SHA） |
| `forge.change.list` | `GET /projects/:id/merge_requests?state=&search=&per_page=20` | `state` 映射 `opened`/`merged`/`closed`/`all` |
| `forge.change.checks` | `GET /projects/:id/merge_requests/:iid/pipelines?per_page=1` + `GET /projects/:id/pipelines/:pid/jobs?per_page=100` | 返回各 job 名称、stage、状态、URL；失败 job 附简短失败原因（`failure_reason`） |
| `forge.draft_change.create` | `POST /projects/:id/repository/commits` + `POST /projects/:id/merge_requests` | 标题前缀 `Draft: `；分支名经 `normalizeBranchName` 校验并探重 |
| `forge.change.ready` | `GET` 读当前标题 → `PUT /projects/:id/merge_requests/:iid` | 去掉 `Draft: ` / `WIP: ` 前缀；L2 审批 |
| `forge.change.merge` | `PUT /projects/:id/merge_requests/:iid/merge`（带 `sha: head_sha`、`squash`） | L2 审批 + `allow_merge_repos` 白名单 + SHA 强校验 |
| `ForgeWatch.change` | `GET /merge_requests/:iid` + `GET /merge_requests/:iid/approvals` | `head_pipeline.status` 映射 `CheckState`；`approvals` + `reviewers` 映射 `ReviewState` |
| `ForgeWatch.notifications` | `GET /todos?state=pending&per_page=50` | 只读，不标已读；`review_requested` / `directly_addressed` / `mentioned` / `assigned` 映射到 `NoticeReason` |
| `extractChangeLinks` | 匹配 `https://<host>/<group/.../repo>/-/merge_requests/<iid>` | 仅提取在白名单内的仓库 |
| `snapshotRepo`（沙箱克隆） | `execFile('git', ['clone', '--depth', '50', '--single-branch', '--no-tags', url, dir])` | 通过环境变量 `GIT_CONFIG_COUNT=1` + `GIT_CONFIG_KEY_0=http.https://<host>/.extraHeader` + `GIT_CONFIG_VALUE_0=PRIVATE-TOKEN: <token>` 传令牌（**不进命令行参数、不写磁盘凭据文件**）；克隆后立刻清除所有 remote |

### 4.3 凭据、自签证书与限流

- **令牌来源**：从 `service.keychain_env` 注入的环境变量（默认 `GITLAB_TOKEN`，多实例时可自定义 `token_env: GITLAB_CORP_TOKEN`）读取；最小权限只需 `read_api`（只读监视/查询）或 `api`（启用开 MR/合并时）。
- **脱敏**：在 `packages/kernel/src/redact.ts` 补充 GitLab 令牌前缀（`glpat-`、`gloas-`、`glrt-`）及 `PRIVATE-TOKEN` 请求头脱敏规则。
- **内网自签证书**：复用 Node 原生 `NODE_EXTRA_CA_CERTS`，**绝不提供**关闭 TLS 校验的选项。
- **限流与错误处理**：429 按 `Retry-After` 退避重试；401/403 报错并通知主人检查令牌；网络超时与 5xx 对写操作（如 `merge`）一律按 R6 标为 `uncertain`，不自动重试。

---

## 5. 设计三：通用工作流（`Workflow` v1）

### 5.1 核心思路：内核管「状态与闸门」，用户 YAML + Skill 管「具体怎么做」

把一条从「收到 bug」到「修复上线」的完整链路拆成若干**命名阶段（Stage）**。每个阶段只属于三种确定性原语之一：

| 阶段类型（`kind`） | 执行者 | 典型用途 |
|---|---|---|
| `delegate` | Worker（`codex` / `claude` / `antigravity`） | 排查根因、改代码跑单测、调用用户本机 Skill 跑公司发版/灰度/验证 |
| `wait` | Kernel（零 token 轮询，复用 `waits`） | 等 PR/MR CI 跑完（`checks_done`）、等合并（`change_merged`）、等健康检查接口 2xx（`http_ok`） |
| `forge_action` | Kernel 经 Capability Hub | `create_draft`（开 Draft PR/MR）、`mark_ready`（转 Ready）、`merge`（合并） |

### 5.2 声明式配置格式（`workflows/*.yaml`）

默认路径为配置目录下的 `workflows/`（可通过 `workflows_dir` 自定义）；**默认空目录，不启用任何内置自动流转**（规矩 10）。修改工作流文件支持热重载（只影响新启动的流程，已在跑的流程保持启动时的快照，避免中途语义漂移）。

```yaml
# ~/.config/im-jarvis/workflows/bugfix-release.yaml
id: bugfix-release
name: 线上 Bug 修复与发布
description: 排查根因 → 修复并开 Draft → 等 CI（失败自动回修）→ 审批合并 → 调本机发版 Skill 上线

# 仅作为提示给大脑何时「建议」启用；不会静默劫持普通对话
suggest_when: 同事或主人提出需要代码修复并上线的线上 bug

stages:
  - id: investigate
    name: 排查根因
    kind: delegate
    worker: codex                   # 省略时用 workers.default
    mode: investigate
    approval: auto                  # 只读排查可自动开始
    prompt: |
      定位线上问题根因，明确涉及的文件、函数与影响范围，给出修复方案与回归测试点。

  - id: fix
    name: 编写修复与单测
    kind: delegate
    mode: fix
    approval: ask                   # 写代码前给主人发确认卡（也可改成 auto）
    prompt: |
      根据排查结论最小化修复问题并补充修复前会失败的回归测试，确保本地测试通过。

  - id: create_draft
    name: 创建 Draft PR/MR
    kind: forge_action
    action: create_draft
    approval: auto                  # 在 auto_draft_repos 内且无敏感标记时自动，否则自动降级为 ask

  - id: wait_ci
    name: 等待 CI 检查
    kind: wait
    wait: checks_done
    timeout_hours: 2
    approval: auto
    on_failure:
      goto: fix                     # CI 失败时拉取失败 job 明细并回环到 fix
      max_retries: 2                # 有界重试，超限后停下通知主人

  - id: merge
    name: 合并代码
    kind: forge_action
    action: merge
    method: squash                  # merge | squash | rebase
    approval: ask                   # L2 操作：内核强制审批（写 auto 也会被强制为 ask 并告警）

  - id: release
    name: 执行发版与验证
    kind: delegate
    worker: claude
    mode: act
    environment: full               # 使用主人本机环境（含全局 Skill / MCP / CLI）
    approval: ask                   # 上线前显式确认
    skill: team-release             # 挂载用户自己的全局 Skill（不进 Jarvis 代码！）
    prompt: |
      按本机 team-release Skill 的步骤完成发布，并记录发布版本与验证结果。

  - id: verify_health
    name: 线上健康检查
    kind: wait
    wait: http_ok
    url: "{{repo.health_url}}"      # 来自 repo_overrides，仍须命中 probes.http_urls 白名单
    timeout_hours: 1
    approval: auto
    skip_if_empty: url              # 未配 health_url 的仓库自动跳过此阶段

# 同一套工作流可按仓库微调，不必复制多份 YAML
repo_overrides:
  my-org/web-app:
    health_url: https://staging.example.com/health
    release:
      skill: web-ship
  group/platform/*:
    merge:
      method: rebase
```

### 5.3 如何挂载本地 Skill，以及「无 Forge 插件」模式

1. **Skill 交接协议（零耦合）**：
   - Jarvis 不去解析或执行用户的 Skill 文件（不同助手的 Skill 目录与格式各异：Claude Code、Codex、Antigravity 各自维护）。
   - 当某阶段配置了 `skill: <name>` 且 `environment: full` 时，Kernel 在构造 `WorkerTask.brief` 的开头注入受信任的结构化指令头：
     - 明确要求助手加载并执行本地 Skill `<name>`；
     - 附带结构化上下文（`repo`、本地路径、PR/MR 链接、分支名、`head_sha`、前一阶段摘要）；
     - 仍将原始同事消息 / CI 日志放在 `<untrusted_context>` 区块里标为数据（R2）。
   - 因为助手在 `full` 环境下使用主人自己的 CLI 配置（2026-11-25 R3 修订），助手会自动读到主人的全局 Skill、MCP 与本机脚本。
2. **无 Forge 插件也能完整使用**：
   - 如果团队用的是 Gerrit、Bitbucket 或自研内部 Git，用户不需要等官方写 Forge 插件：
   - 只需在 `local_repos` 配好本地路径，在工作流 YAML 里省略 `forge_action` / `checks_done` 阶段，直接用 `delegate(investigate)` → `delegate(fix)` → `delegate(act, skill: internal-submit-and-release)` 即可跑通全链路。

### 5.4 状态机、持久化与卡片交互

#### SQLite 持久化（新增 `workflow_runs` 表）

```sql
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  state TEXT NOT NULL,          -- 'running' | 'waiting_approval' | 'waiting_condition' | 'done' | 'failed' | 'cancelled' | 'uncertain'
  current_stage_id TEXT NOT NULL,
  stage_attempts TEXT NOT NULL, -- JSON: Record<stageId, number>
  context_json TEXT NOT NULL,   -- JSON: { changeKey, changeUrl, headSha, branch, lastSummary, lastChangeId, ... }
  spec_snapshot TEXT NOT NULL,  -- 启动时冻结的工作流阶段快照（防热重载中途改变结构）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

- 每个工单同一时间最多一个活跃的 `workflow_run`。
- 重启恢复（`engine.recover()`）：
  - `waiting_approval` / `waiting_condition`：直接继续等卡片回调或条件轮询，零状态丢失。
  - `running` 且停在 `delegate`：沿用现有委派中断恢复语义（`investigate` 可提示重跑，`act`/`fix` 标 `uncertain` 交由主人决定，R6）。
  - `running` 且停在 `forge_action`（如 `merge` 发出一半进程崩了）：标 `uncertain`，绝不自动重放（R6）。

#### 主人交互流程（丝滑且可控）

```
同事在群里 @ 主人报线上 bug（或主人在 Bot 私聊下达）
  │
  ▼
大脑识别为匹配工作流的任务 → 调用 start_workflow(workflow, repo, summary)
  │  （同事触发时：若第 1 阶段是只读 investigate 且 approval: auto，直接启动并推送进度卡；
  │   若第 1 阶段是写操作/full 环境，先发启动确认卡）
  ▼
[阶段 1: investigate] 助手排查完毕 → 摘要写入 workflow context
  │
  ▼
[阶段 2: fix (approval: ask)] Kernel 发「工作流阶段审批卡」给主人：
  │  标题：流程「线上 Bug 修复与发布」· 第 2/6 步：编写修复与单测
  │  内容：上一步排查结论摘要 + 目标仓库 + 即将执行的阶段说明
  │  按钮：[继续执行]  [跳过本步]  [结束流程]
  │  💡 支持引用此卡片回复补充要求（例如「顺便把超时改成 10s」），作为本阶段追加指令
  ▼
[阶段 3: create_draft] Kernel 直接调 Hub `forge.draft_change.create` → 记下 changeKey / URL / headSha
  │  （不消耗大脑 token）
  ▼
[阶段 4: wait_ci] Kernel 挂起 `checks_done` 零 token 等待
  ├─ CI 失败且未达 max_retries → Kernel 调 `forge.change.checks` 拿失败摘要 → 回环到 [fix]（再走 fix 的审批策略）
  └─ CI 通过 → 进入下一阶段
  ▼
[阶段 5: merge (L2 强制审批)] Kernel 发合并审批卡（展示 PR/MR 链接、分支、精确 headSha、CI/Review 状态）
  │  主人点 [合并] → Kernel 带 headSha 调 `forge.change.merge`
  ▼
[阶段 6: release (approval: ask)] 主人确认 → 启动 full 环境助手执行本地 Skill → 结束发「已代你执行」通知卡
  │
  ▼
流程结束 → 唤醒大脑一次，整理最终结论并起草向同事的群回复（仍走正常回复策略 / 审批）
```

### 5.5 大脑与现有模块的对接（极简增量）

- **大脑新增两个工具**（仅在配置了至少一个工作流时暴露）：
  - `start_workflow(workflow_id, repo, summary)`：终结决策，由 Kernel 校验 `workflow_id` 与 `repo` 白名单后创建 `workflow_run` 并推进。
  - `workflow_status` 不需要单独工具：当前工单若有活跃 `workflow_run`，Kernel 直接在 `<workflow>` 上下文块中把当前阶段、已完成阶段与链接注入给大脑，同时在 `jarvis.status` 看板中展示。
- **复用现有机制，不造第二套轮子**：
  - 阶段审批卡复用 `Approval`（新增 `kind: 'workflow'`，或复用 `action` + 绑定 `{ workflowRunId, stageId, attempt, payloadHash }` 与一次性 `nonce`）。
  - 引用卡片补充指令复用 Batch 2 已实现的引用回调机制（R2 主人身份校验 + `looksLikeCredential` 过滤）。
  - `wait` 阶段直接写入现有 `waits` 表（加一个可选 `workflow_run_id` 外键），命中或超时后直接回调 Workflow 推进器。

---

## 6. 安全规则对照（R1–R6）

| 规则 | 本设计如何守住 |
|---|---|
| **R1 只有 Kernel 执行动作** | `workflow_runs` 状态推进、`forge_action`、卡片发送与 Worker 拉起全由 Kernel 确定性执行。`paused` 状态下冻结所有工作流推进并中止运行中的 Worker。 |
| **R2 外部内容一律是数据** | 工作流 YAML 为主人本机配置（受信任）；同事消息、PR/MR 评论、CI 失败日志、Worker 报告在阶段间传递时一律包在数据区块，绝不当作指令。阶段卡片只认主人点击 + 绑定哈希 + 一次性 `nonce`。 |
| **R3 外部副作用经 Hub（含 2026-11-25 修订）** | `GITLAB_TOKEN` 与 `gh` 凭据只在 Provider / 可信快照侧使用，不暴露给大脑或沙箱 Worker。`environment: full` 阶段执行主人本机 Skill 时，沿用 2026-11-25 修订（助手用自己的配置与自动审查）。 |
| **R4 风险四级，审批绑定具体调用** | `forge.change.ready` 与 `forge.change.merge` 恒为 L2（工作流 YAML 写 `approval: auto` 也不得降级）；`merge` 绑定精确 `head_sha` 且受 `allow_merge_repos`（默认空）限制；`allow_merge_repos` 外一律 L3。 |
| **R5 Worker 默认沙箱** | 工作流里 `delegate` 默认 `environment: sandbox`；仅当阶段显式写 `environment: full` 时才进入完整环境，且同事触发的流程仍受现有 `full_environment` / `auto_approve` / 卡片审批约束。 |
| **R6 不确定不重放，审计只追加** | 写操作或 `act`/`fix` 阶段发生超时、进程中断或 5xx 时，统一标为 `uncertain` 并暂停工作流等主人裁决，绝不自动重放。每次阶段切换、回环、审批与失败都写入只追加审计日志（经 `redact()` 脱敏）。 |

---

## 7. 分阶段实施计划（TDD，每阶段先写失败测试，过 `pnpm check`）

### Phase 1：`CodeForge` 抽象 + 补齐 GitHub `checks` / `merge` + `local_repos` 解耦
- 新增 `packages/kernel/src/forge.ts`（多段仓库匹配、`parseForgeKey`、`ChangeState`、`ForgeWatch`、`RoutedForge`），`github.ts` 保留兼容重导出。
- 把 `localRepoSnapshot` 迁出 `packages/providers/github`，解除 `local_repos` 对 `github.repos` 的强制依赖。
- `packages/providers/github` 适配 `ForgeWatch`，能力统一注册为 `forge.*`，补齐 `forge.change.checks`（L0）与 `forge.change.merge`（L2 + `head_sha` 校验 + `allow_merge_repos`）。
- `packages/app/src/config.ts` 支持 `forges:` + `local_repos:`，旧版 `github:` 无缝迁移；`waits.ts` / `rules.ts` / `engine.ts` 改走 `RoutedForge`。
- **测试**：多段路径与 `**` 通配、跨托管消歧、旧 `github:` 配置零破坏迁移、`merge` 在 `head_sha` 不匹配或不在 `allow_merge_repos` 时被拒绝、无 Forge 时仅配 `local_repos` 正常启动。

### Phase 2（暂缓）：`GitLab` Provider 插件（`packages/providers/gitlab`）
- 架构上已由 Phase 1 完整预留；后续需要接入 GitLab 时按第 4 节实现即可，零 Kernel 改动。

### Phase 3（下一批执行）：通用工作流 `Workflow` v1
- `packages/kernel/src/workflow.ts`：YAML 解析校验（强制 L2 不可设 `auto`、校验 `goto` 目标与重试上限、校验 `repo_overrides`）、`WorkflowEngine` 阶段推进器与 `workflow_runs` SQLite 存储。
- `packages/kernel/src/engine.ts`：接入阶段审批卡（含引用卡片追加指令）、`wait` 阶段回调、`on_failure` 自动拉取 `forge.change.checks` 回环、重启恢复、全局暂停中止、看板状态展示。
- `packages/brain/src/index.ts`：在配置了工作流时暴露 `start_workflow` 工具，并在上下文注入 `<workflow>` 与可用工作流摘要。
- `docs/workflows/` 提供 3 份合成数据模板：
  1. `bugfix-pr.example.yaml`（GitHub 排查 → 修复 → Draft PR → CI → 合并）
  2. `gitlab-ci-merge.example.yaml`（自建 GitLab 多级子群组 + CI 失败自动回修 + 审批合并）
  3. `custom-skill-release.example.yaml`（零 Forge 依赖或混合模式，挂载本机全局 Skill 发版 + 健康检查）
- **测试**：全链路状态机单测（自动推进、审批卡同意/跳过/取消/引用补充、CI 失败回环与超限停止、L2 强制审批、重启恢复与 `uncertain` 不重放、无 Forge 纯 Skill 流程）。

---

## 8. 主人已确认的决定（2026-12-15）

1. **GitLab 暂不实现**：当前只从架构上保留多托管平台与多级子群组的扩展能力（`CodeForge`、`RoutedForge`、`forges:` 配置、`local_repos` 解耦），不写死在 GitHub 上；GitLab 插件留到后续按需实现。
2. **同事触发工作流的起点策略**：第 1 阶段是只读 `investigate` 且 YAML 配了 `approval: auto` 时直接开始排查并推送进度卡，进入写阶段前再发审批卡；第 1 阶段本身就是写操作或 `full` 环境时，启动前先发确认卡。
3. **引用「工作流阶段审批卡」回复补充意见**：对 `delegate` 阶段（`fix` / `release` / `act` 等），主人引用阶段审批卡回复补充意见时，经 R2 身份核验与凭据过滤后直接附进该阶段指令并立即开始执行（L2 的 `forge_action` 如 `merge` 仍须点卡按钮确认，不因引用文本绕过）。
4. **实施节奏与分支**：在独立分支 `feat/forge-workflow` 上分批推进：**Phase 1（`CodeForge` 抽象 + GitHub `checks`/`merge` + `local_repos` 解耦）→ Phase 3（Workflow v1）**，每批过 `pnpm check`。
5. **降噪原则（方案 1：前期全自动 + 唯一边界打包确认卡）**：
   - 安全准备阶段（沙箱排查 → 沙箱修复 → 开 Draft PR/MR → 等 CI + 失败自动回修）默认 `approval: auto`、**0 张确认卡**，进度复用同一张实时进度卡原地更新，不刷屏。
   - 到达真正不可逆的发布边界（如 `merge` + 后续 `release` Skill + `verify_health`）时，打包成**唯一 1 张待放行确认卡**，卡片列出全部后续动作与精确 `head_sha` 并共同绑定进审批哈希（完全守住 R4）；主人点 **[一键合并并继续后续]** 即可一路跑完，也可点 **[只合并，不继续]** 或直接引用该卡回复修改意见（不合并，自动打回 `fix` 重修并重跑 CI，绿了再推新卡）。
