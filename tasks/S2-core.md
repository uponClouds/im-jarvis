# 线 B：核心骨架任务（T01–T07）

通用：先读 `AGENTS.md` 与 `docs/DESIGN.md`。**测试先行**；一个任务一个 PR；严格按序。
所有任务都不依赖 Lark、Codex、网络。

---

## T01 仓库脚手架与 `check_private_data`

**文件**：根 `package.json`（pnpm workspace）、`tsconfig.base.json`、`.eslintrc`、`vitest.config.ts`、`.gitignore`、`packages/*/package.json` 与空的 `src/index.ts`、`scripts/check_private_data.ts`、CI 脚本 `pnpm check`。

**要求**
- `strict`、`noUncheckedIndexedAccess`、ESM、Node 20。
- 包：`core`、`policy`、`gateway`、`sandbox`、`approval`、`responder`、`triage`、`connectors/lark`、`agents/codex`。
- `pnpm check` = typecheck + lint + test + `check_private_data`。

**`check_private_data` 规则（先写测试）**：扫描 git 跟踪的文件，命中即失败：
- 形如 `/Users/<name>/`、`/home/<name>/` 的真实家目录路径（允许 `/home/user/`、`/Users/example/` 这类占位）
- Lark/飞书 ID 模式：`ou_`、`oc_`、`om_`、`cli_` 后接 ≥ 16 位字母数字
- 令牌/密钥特征：`sk-`、`ghp_`、`AKIA`、`-----BEGIN .* PRIVATE KEY-----`、`Bearer ` 后接长串
- 邮箱（排除 `@example.com`、`@example.org`）
- 允许在一个 `scripts/private_data_allowlist.txt` 中显式登记例外，并要求每条带理由

**测试用例（至少）**：每类各 2 个应命中、2 个不应命中的样本；allowlist 生效；allowlist 条目无理由时报错。

**验收**：空仓库 `pnpm check` 通过；故意提交一个假令牌样本，`check` 失败。

---

## T02 配置加载与校验

**文件**：`packages/core/src/config/`；使用 `schemas/policy.schema.json` 与 `policies/default/policy.example.yaml`。

**API**
```ts
type Profile = 'mac-local' | 'linux-cloud';
interface LoadOptions { env: Record<string,string|undefined>; hostname: string; realpath: (p: string) => string | null; }
function loadConfig(yamlText: string, opts: LoadOptions): { config: Config; profile: Profile; warnings: string[] }
function resolveProfile(active: string, opts: Pick<LoadOptions,'env'|'hostname'>): Profile
```

**规则**
- 先用 Ajv 按 schema 校验，再做语义校验。
- `active_profile: auto`：环境变量 `IM_STEWARD_PROFILE` 优先；否则 `process.platform` 约定的映射由调用方传入 `env`，不得读真实环境。无法判定 → 报错，不要默认。
- **`read_allow` 语义校验**（对当前 profile 生效）：
  - 必须是绝对路径；`realpath` 注入后的结果必须仍位于原路径所指目录内（防符号链接逃逸到别处）
  - 拒绝：`/`、任何单级根目录（如 `/etc`、`/usr`）、用户主目录本身、主目录的父目录、以及任何**是**凭据目录或**包含**凭据目录的路径（`.ssh`、`.config/gcloud`、`.aws`、钥匙串目录等）
  - 拒绝与 `read_deny_patterns` 相交的根
  - 不存在的路径 → warning，不是错误
- `host.write` 只能是 `deny_all`；其它值 schema 就拒绝。
- 缺省值全部取安全值：`mode.global: shadow`、`read_allow: []`、`expose_unclassified_to_agent: false`。
- 配置对象 `Object.freeze` 深冻结。

**测试先行（至少）**
- 示例 YAML 通过
- 缺 `version`、`host.write: allow`、相对路径、未知顶层键 → 各自失败，错误信息指向具体路径
- `read_allow` 含 `/`、`/etc`、主目录、`~/.ssh`、`~/.config`（包含 gcloud）→ 失败
- 符号链接：`realpath` 返回目录外 → 失败
- profile：显式变量、`auto` 无法判定 → 报错
- 缺省值断言（INV-6）

**验收**：以上全部；`loadConfig` 无 IO（纯函数，除注入的函数外）。

---

## T03 存储：迁移与仓库层

**文件**：`packages/core/src/store/`；`db/migrations/0001_init.sql`（已提供，可补充但不得放宽约束）。

**要求**
- 迁移运行器：按文件名排序、记录 `schema_migrations`、幂等、事务内执行。
- `better-sqlite3`，打开时启用 WAL 与 `foreign_keys=ON`。
- 仓库层最少：`insertMessage`（`(platform,msg_id)` 去重，重复返回 `{inserted:false}`）、`purgeExpired(now)`、`upsertConversation`、`createTask`（`idempotency_key` 唯一）。
- `insertMessage` 对「无关消息」只存元数据（`text` 置 NULL）由调用方传入标志控制，仓库层不做判断。

**测试先行（至少）**
- 迁移重复运行无副作用
- 重复 `msg_id` 不重复写入
- `purgeExpired` 只删过期行，且连带删除 `triage_results`
- 违反 CHECK / 外键 → 抛错
- 向 `audit_log` 执行 UPDATE/DELETE → 被触发器拒绝
- 无通过自检的 `agent_runs` 插入 → 被触发器拒绝（INV-10）
- 并发写（两个连接）不损坏

**验收**：以上全部。

---

## T04 审计哈希链

**文件**：`packages/core/src/audit/`（安全核心）。

**API**
```ts
function appendAudit(db, entry: { kind: string; refId?: string; payload: unknown }, now: number): { seq: number; hash: string }
function verifyChain(db): { ok: true } | { ok: false; firstBadSeq: number; reason: string }
function chainHead(db): { seq: number; hash: string }
function redact(value: unknown): unknown
```

**规则**
- `hash = sha256(prev_hash || canonical({ts,kind,ref_id,payload}))`；创世 `prev_hash` 为 64 个 `0`。
- `payload` 先 `redact()` 再入链。`redact` 规则：键名匹配 `token|secret|password|authorization|cookie|key` 的值替换为 `[REDACTED]`；字符串中匹配令牌特征（同 T01 的密钥模式）的片段替换；消息正文类字段（键名 `text`、`body`、`content`）只保留长度，例如 `[TEXT len=42]`，不保留任何原文字符。
- `canonical` 需与 T06 共用同一实现（先在 `core/canonical.ts` 实现，T06 复用）。

**测试先行（至少）**
- 空链校验通过；追加 3 条后通过
- 直接用 SQL 修改中间一条 payload（绕过触发器：在测试里 `DROP TRIGGER` 后修改）→ `verifyChain` 报告该条的 seq
- 删除中间一条、调换两条顺序 → 都能检出
- `redact`：嵌套对象/数组、令牌特征、大小写不同的键、循环引用不崩溃
- 相同输入同一 `ts` 得到相同 `hash`（确定性）
- 存储的 payload 中不含任何测试里放入的假令牌

**验收**：以上全部；覆盖率 ≥ 90%。

---

## T05 策略引擎（纯函数）

**文件**：`packages/policy/`（安全核心）。**零 IO、零依赖于时间/随机/环境。**

**API**
```ts
type Level = 'L0'|'L1'|'L2'|'L3'|'L4';
type Decision = 'allow'|'record_intent'|'require_approval'|'deny';
type Mode = 'shadow'|'ask'|'auto';
interface EvalInput {
  service: string; tool: string; args: Record<string, unknown>;
  targets: { env?: 'production'|'nonprod'|'unknown'; [k: string]: unknown };
  mode: Mode; phase: 'plan'|'execute';
  llmHint?: Level;                 // 只能上调
  taskContext?: { priorLevels: Level[] };   // 组合效应
}
function evaluate(policy: Policy, input: EvalInput): { level: Level; decision: Decision; reasons: string[] }
function evaluatePath(host: HostPolicy, op: 'read'|'write', rawPath: string, realpath: (p:string)=>string|null): { level: 'L0'|'L4'; reasons: string[] }
function classifyGcpEnv(policy: Policy, projectId: string): 'production'|'nonprod'
function mergeLevels(...ls: (Level|undefined)[]): Level
```

**规则**：按 `docs/DESIGN.md` 第 2、3、4、5 节。补充：
- `rules` 匹配：`service` 与 `tool` 相等（`*` 通配 service）；`when` 条件全部满足才命中；多条命中取最高等级。
- 无命中：未分类 → `defaults.unclassified_tool`（L2）。
- 最终 `level = max(规则等级, llmHint, 组合效应上调)`；`llmHint` 低于规则等级无效。
- 组合效应：`priorLevels` 中含 ≥ 2 个 L1 写且本次也是写 → 至少 L2（可配置，默认开）。
- `decision` 由 `level × mode × phase` 查表（`DESIGN.md` 第 3 节）。
- `evaluate` 不得抛异常；任何无法判定（参数缺失、目标未知）→ 等级上调一档（INV-5）。

**测试先行：表驱动，至少 45 例**

决策矩阵（5 等级 × 5 列）逐格一例，共 25 例，再加：

| # | 场景 | 期望 |
|---|---|---|
| 1 | 未分类工具 | L2 + require_approval（auto/plan） |
| 2 | `llmHint: L4`，规则 L0 | level L4，deny |
| 3 | `llmHint: L0`，规则 L3 | level 仍为 L3（不可下调） |
| 4 | 规则 L2 且 `llmHint: L3` | L3 |
| 5 | 无法判定（缺 targets.env 的 GCP 工具） | 在规则基础上上调一档 |
| 6 | GitHub push 到 `main` | L3 |
| 7 | GitHub push 到 `feature/x` | 规则未覆盖则 L2（未分类） |
| 8 | SQL `DROP TABLE` | L3 |
| 9 | SQL `delete from t`（无 WHERE，小写） | L3 |
| 10 | 输出含密钥特征 | L4 |
| 11 | `shadow` 下 L1 | record_intent |
| 12 | 两个 L1 写之后再来一个 L1 写 | 上调至 L2 |

`classifyGcpEnv`：`dev-test-1`、`test-app`、`app-test`、`a-test-b` → nonprod；`latest-prod`、`contest-api`、`my-testing`、`prod`、`TEST-app`、空串 → production。

`evaluatePath`（注入 `realpath`）：

| # | 场景 | 期望 |
|---|---|---|
| 1 | 任意写 | L4 |
| 2 | `read_allow` 为空，读任意路径 | L4 |
| 3 | 读白名单内文件 | L0 |
| 4 | `/allow/docs/../../etc/passwd` | L4（规范化后越界） |
| 5 | 白名单内的符号链接，`realpath` 指向白名单外 | L4 |
| 6 | 白名单内 `.env`、`id_rsa`、`credentials.json` | L4（命中 deny） |
| 7 | 白名单根的同名前缀目录（`/allow/docs-evil` 与 `/allow/docs`） | L4 |
| 8 | 含空字节、`\\` 或盘符的路径 | L4 |
| 9 | `realpath` 返回 `null` | L4 |

**属性测试（fast-check，若引入需说明理由；否则用大量随机样本的普通测试）**
- 对任意输入，`level` 不小于规则等级、不小于 `llmHint`
- L4 永远 `deny`
- `shadow` 下除 L0 外永不 `allow`

**验收**：以上全部；覆盖率 ≥ 95%；`policies/default` 的示例规则通过 schema。

---

## T06 计划哈希与规范化

**文件**：`packages/core/src/canonical.ts`、`packages/gateway/src/planhash.ts`（安全核心）。

**API**
```ts
function canonical(value: unknown): string            // 稳定 JSON
function argsHash(args: unknown): string
function planHash(intents: { service: string; tool: string; args: unknown; targets: unknown }[]): string
```

**规则**：键排序；无空白；字符串 NFC；`-0` 视为 `0`；`NaN`/`Infinity`/`undefined`/函数/循环引用 → 抛错；数组顺序有意义；对象中值为 `undefined` 的键视为不存在。

**测试先行（至少）**
- 键顺序不同 → 相同哈希
- 数组元素顺序不同 → 不同哈希
- 任一参数值、目标、工具名变化 → 不同哈希
- 字符串 NFC/NFD 等价 → 相同哈希
- `0` 与 `-0` → 相同；`1` 与 `1.0` → 相同；`"1"` 与 `1` → 不同
- 非法值抛错
- 固定向量（至少 5 组输入 → 固定 hex）防止实现被无意改动

**验收**：以上全部；`canonical` 被 T04 复用。

---

## T07 任务状态机

**文件**：`packages/core/src/orchestrator/state.ts`（安全核心）。

**API**
```ts
type State = 'RECEIVED'|'TRIAGED'|'DROPPED'|'NOTIFY_ONLY'|'BLOCKED'|'HELD_OWNER_ACTIVE'|'PLANNING'
  |'NEEDS_INFO'|'PLANNED'|'RISK_REVIEWED'|'AWAITING_ACTION_APPROVAL'|'REJECTED'|'EXPIRED'|'APPROVED'
  |'EXECUTING'|'VERIFYING'|'WAITING_EXTERNAL'|'REPLY_DECISION'|'AWAITING_REPLY_APPROVAL'|'SENDING'
  |'SHADOW_LOGGED'|'REPLIED'|'DONE'|'UNCERTAIN'|'FAILED'|'CANCELLED';
type Event = { type: string; [k: string]: unknown };
function transition(state: State, event: Event, ctx: TaskCtx): { next: State; effects: Effect[] } | { error: string }
function recover(state: State, intents: IntentStatus[]): { next: State; markUncertain: number[] }
function killSwitch(tasks: {id: string; state: State}[]): { cancel: string[]; revokeGrants: true; setGlobalMode: 'shadow' }
```

**规则**：按 `docs/DESIGN.md` 第 7 节；迁移表用**数据**表达（便于测试遍历），不是散落的 if。
- 进入 `EXECUTING` 的守卫：`ctx.grantValid && ctx.grantPlanHash === ctx.planHash`，或 `ctx.allIntentsLevel ∈ {L0,L1} && ctx.mode === 'auto'`。
- `UNCERTAIN` 只能经事件 `owner_confirmed_sent` / `owner_confirmed_not_sent` 离开，且 `ctx.actor === 'owner_cli' | 'owner_card'`。
- `DONE`、`DROPPED`、`CANCELLED`、`FAILED` 为终态，任何事件都返回 error。
- 任意非终态收到 `kill_switch` → `CANCELLED`（`UNCERTAIN` 除外：保持 `UNCERTAIN`，因为需要人工确认现实状态）。

**测试先行（至少）**
- 遍历迁移表：每条合法迁移一例；对每个状态枚举所有事件，非法组合全部返回 error（用穷举，而不是挑几个）
- 无 grant、grant 的 `plan_hash` 不匹配、grant 已过期 → 都不能进入 `EXECUTING`
- `auto` + 全 L0/L1 → 可进入 `EXECUTING`；`ask` + 全 L1 → 不可（按规则只有 auto 免审批）
- `recover`：`EXECUTING` 且存在状态为「已发出但无结果」的意图 → `UNCERTAIN` 且列出该意图序号；已 `executed` 的意图不重放
- `SENDING` 中断 → `UNCERTAIN`
- `UNCERTAIN` 不能被普通事件（含 `retry`、`approve`）离开
- `killSwitch`：返回的取消集合包含所有 `AWAITING_*`、`PLANNING`、`PLANNED`、`RISK_REVIEWED`；不包含终态与 `UNCERTAIN`；总是带 `revokeGrants` 与 `setGlobalMode: 'shadow'`

**验收**：以上全部；覆盖率 ≥ 95%。

---

## 完成线 B 之后

- 汇总 `QUESTIONS.md` 中未解决的问题。
- 把各探针的 `RESULT.md` 结论回写到 `docs/DESIGN-FULL.md`，再下发线 C。
