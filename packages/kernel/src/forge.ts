import { Type } from 'typebox';
import { hashOf } from './canonical.ts';
import type { Capability, ProposedChange, RiskLevel } from './types.ts';
import { CapabilityUserError, eraseCapability } from './types.ts';

/**
 * Platform-neutral code hosting port (DESIGN-FORGE-WORKFLOW.md §3).
 *
 * The kernel never imports a concrete forge plugin (GitHub, GitLab, …).
 * Every forge exposes read/watch metadata through `ForgeWatch`, and full
 * read/write/snapshot capabilities through `ForgePlugin`. `RoutedForge`
 * multiplexes one or more forges behind a single `forge.*` capability set.
 */

export type ForgeKind = 'github' | 'gitlab';
export type CheckState = 'none' | 'pending' | 'success' | 'failure';
export type ReviewState = 'none' | 'review_required' | 'approved' | 'changes_requested';
export type NoticeReason = 'review_requested' | 'mention' | 'assign';
export type MergeMethod = 'merge' | 'squash' | 'rebase';

/** What Jarvis tracks of a pull request / merge request between polls. */
export interface ChangeState {
  state: 'open' | 'merged' | 'closed';
  title: string;
  url: string;
  checks: CheckState;
  review: ReviewState;
  draft?: boolean;
  /** Head commit SHA when known; bound into `forge.change.merge` approvals (R4/R6). */
  headSha?: string | null;
  headBranch?: string | null;
  baseBranch?: string | null;
}

/** One CI check / pipeline job on a PR or MR. */
export interface ChangeCheckItem {
  name: string;
  stage?: string;
  state: CheckState;
  url: string | null;
  summary?: string;
}

/** One owner notification across any allowlisted forge repository. */
export interface ForgeNotice {
  forgeId: string;
  /** Stable per thread; with `updatedAt` it identifies one notification. */
  id: string;
  repo: string;
  number: number;
  kind: 'change' | 'issue';
  reason: NoticeReason;
  title: string;
  url: string;
  updatedAt: number;
}

export interface ForgeIssue {
  number: number;
  title: string;
  state: string;
  url: string;
  author: string | null;
  labels: string[];
  body: string;
  comments: { author: string | null; body: string }[];
}

export interface ForgeBranchList {
  total?: number;
  shown?: number;
  matched?: number;
  note?: string;
  branches: { name: string; sha: string | null }[];
}

export interface ForgeChangeSummary {
  number: number;
  title: string;
  state: string;
  head: string | null;
  base: string | null;
  author: string | null;
  updatedAt: string | null;
  url: string;
  draft?: boolean;
  headSha?: string | null;
}

export interface RepoSnapshot {
  repo: string;
  dir: string;
  head: string;
  /** The default branch that was cloned. */
  branch: string;
}

/** Read-only forge watch + URL/repo metadata port. */
export interface ForgeWatch {
  readonly id: string;
  readonly kind: ForgeKind;
  readonly label: string;
  readonly host: string;
  readonly repos: readonly string[];
  matchRepo(repo: string): string | null;
  extractChangeLinks(text: string): { repo: string; number: number }[];
  changeUrl(repo: string, number: number): string;
  issueUrl(repo: string, number: number): string;
  notifications(since: number, signal: AbortSignal): Promise<ForgeNotice[]>;
  /** Null when the change cannot be read (deleted, not a PR/MR, no access). */
  change(repo: string, number: number, signal: AbortSignal): Promise<ChangeState | null>;
  checks?(repo: string, number: number, signal: AbortSignal): Promise<ChangeCheckItem[]>;
}

/** Full forge provider plugin: watch + Hub read/write actions + sandbox repo snapshot. */
export interface ForgePlugin extends ForgeWatch {
  readonly autoDraftRepos: readonly string[];
  readonly allowMergeRepos: readonly string[];
  readIssue(repo: string, number: number, signal: AbortSignal): Promise<ForgeIssue>;
  listBranches(repo: string, keyword: string | undefined, signal: AbortSignal): Promise<ForgeBranchList>;
  listChanges(
    repo: string,
    options: { keyword?: string; state?: 'open' | 'closed' | 'merged' | 'all' },
    signal: AbortSignal,
  ): Promise<ForgeChangeSummary[]>;
  createDraftChange(
    change: ProposedChange,
    signal: AbortSignal,
  ): Promise<{ number: number; url: string; branch: string; headSha?: string | null }>;
  markChangeReady(repo: string, number: number, signal: AbortSignal): Promise<{ number: number; ready: boolean }>;
  mergeChange(
    input: { repo: string; number: number; headSha: string; method: MergeMethod },
    signal: AbortSignal,
  ): Promise<{ number: number; merged: boolean; sha?: string | null }>;
  snapshotRepo(input: { repo: string; dir: string; signal?: AbortSignal }): Promise<RepoSnapshot>;
}

// ---------------------------------------------------------------------------
// Multi-segment repo validation & matching (GitHub owner/repo + GitLab group/sub/repo).

const segmentPattern = /^[A-Za-z0-9_.-]{1,100}$/u;
const forgeIdPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

/** Legacy 2-segment rule kept exported for existing callers; prefer `isValidRepoPattern`. */
export const repoPatternRule = /^[A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.-]{1,100}){0,8}\/(?:[A-Za-z0-9_.-]{1,100}|\*\*|\*)$/u;

function isSafeSegment(segment: string): boolean {
  return segmentPattern.test(segment) && segment !== '.' && segment !== '..';
}

/** True for 2–10 safe path segments (e.g. `owner/repo` or `group/sub/repo`). */
export function isValidRepoName(name: string): boolean {
  const parts = name.trim().split('/');
  return parts.length >= 2 && parts.length <= 10 && parts.every(isSafeSegment);
}

/** True for a valid repo name, `prefix/*` (direct children), or `prefix/**` (nested subgroups). */
export function isValidRepoPattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed.endsWith('/**')) {
    const prefix = trimmed.slice(0, -3).split('/');
    return prefix.length >= 1 && prefix.length <= 9 && prefix.every(isSafeSegment);
  }
  if (trimmed.endsWith('/*')) {
    const prefix = trimmed.slice(0, -2).split('/');
    return prefix.length >= 1 && prefix.length <= 9 && prefix.every(isSafeSegment);
  }
  return isValidRepoName(trimmed);
}

/** True for a valid forge instance identifier (`github`, `gitlab`, `gitlab-corp`, …). */
export function isValidForgeId(id: string): boolean {
  return forgeIdPattern.test(id);
}

/** Parses optional `<forgeId>:<repo>` disambiguation prefix. */
export function parseScopedRepo(input: string): { forgeId: string | null; repo: string } {
  const trimmed = input.trim();
  const colon = trimmed.indexOf(':');
  if (colon <= 0) return { forgeId: null, repo: trimmed };
  const prefix = trimmed.slice(0, colon).trim().toLowerCase();
  const rest = trimmed.slice(colon + 1).trim();
  if (isValidForgeId(prefix) && rest.length > 0) return { forgeId: prefix, repo: rest };
  return { forgeId: null, repo: trimmed };
}

/**
 * The allowlisted spelling of `repo`, or null: an exact entry matches
 * case-insensitively (its configured spelling is kept); `prefix/*` matches any
 * direct child repository under `prefix`; `prefix/**` matches any repository
 * nested at any depth under `prefix`.
 */
export function matchRepo(patterns: readonly string[], repo: string): string | null {
  const name = repo.trim();
  if (!isValidRepoName(name)) return null;
  const lower = name.toLowerCase();
  for (const pattern of patterns) {
    if (pattern.endsWith('/**')) {
      const prefix = `${pattern.slice(0, -2).toLowerCase()}`;
      if (lower.startsWith(prefix) && lower.length > prefix.length) return name;
    } else if (pattern.endsWith('/*')) {
      const prefix = `${pattern.slice(0, -1).toLowerCase()}`;
      if (lower.startsWith(prefix) && lower.length > prefix.length && !lower.slice(prefix.length).includes('/')) return name;
    } else if (pattern.toLowerCase() === lower) {
      return pattern;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Thread keys (backwards-compatible with `github:<repo>#<number>`).

export function forgeKey(repo: string, number: number, forgeId = 'github'): string {
  return forgeId === 'github' ? `github:${repo}#${number}` : `forge:${forgeId}:${repo}#${number}`;
}

export function parseForgeKey(key: string): { forgeId: string; repo: string; number: number } | null {
  const gh = /^github:([^#]+)#([1-9][0-9]{0,9})$/u.exec(key);
  if (gh !== null) {
    const repo = gh[1] ?? '';
    return isValidRepoName(repo) ? { forgeId: 'github', repo, number: Number(gh[2]) } : null;
  }
  const generic = /^forge:([a-z0-9][a-z0-9_-]{0,31}):([^#]+)#([1-9][0-9]{0,9})$/u.exec(key);
  if (generic !== null) {
    const forgeId = generic[1] ?? '';
    const repo = generic[2] ?? '';
    return isValidRepoName(repo) ? { forgeId, repo, number: Number(generic[3]) } : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Change diff events (shared by GitHub, GitLab, and future forges).

export type ForgeEventKind = 'merged' | 'closed' | 'reopened' | 'ci_failed' | 'ci_recovered' | 'approved' | 'changes_requested' | NoticeReason;

export const forgeEventLabels: Readonly<Record<ForgeEventKind, string>> = {
  merged: '已合并',
  closed: '已关闭（未合并）',
  reopened: '重新打开',
  ci_failed: 'CI 失败',
  ci_recovered: 'CI 恢复通过',
  approved: '评审通过',
  changes_requested: '评审要求修改',
  review_requested: '请你评审',
  mention: '提到了你',
  assign: '指派给你',
};

/** What changed on a PR/MR since the last poll, by kind. */
export function changeEventKinds(before: ChangeState, after: ChangeState): ForgeEventKind[] {
  const kinds: ForgeEventKind[] = [];
  if (before.state === 'open' && after.state === 'merged') kinds.push('merged');
  if (before.state === 'open' && after.state === 'closed') kinds.push('closed');
  if (before.state !== 'open' && after.state === 'open') kinds.push('reopened');
  if (after.checks === 'failure' && before.checks !== 'failure') kinds.push('ci_failed');
  if (after.checks === 'success' && before.checks === 'failure') kinds.push('ci_recovered');
  if (after.review === 'approved' && before.review !== 'approved') kinds.push('approved');
  if (after.review === 'changes_requested' && before.review !== 'changes_requested') kinds.push('changes_requested');
  return kinds;
}

/** What changed on a PR/MR since the last poll, in words for the brain and the owner. */
export function changeEvents(before: ChangeState, after: ChangeState): string[] {
  return changeEventKinds(before, after).map((kind) => forgeEventLabels[kind]);
}

// ---------------------------------------------------------------------------
// RoutedForge: multiplexes multiple ForgeWatch / ForgePlugin instances.

export type ForgeResolution<T extends ForgeWatch = ForgeWatch> =
  | { status: 'ok'; forge: T; repo: string }
  | { status: 'not_found' }
  | { status: 'ambiguous'; matches: { forge: T; repo: string }[] };

export interface RoutedForgeOptions {
  onError?: (forgeId: string, error: unknown) => void;
}

export class RoutedForge<T extends ForgeWatch = ForgeWatch> {
  readonly #forges: readonly T[];
  readonly #byId: Map<string, T>;
  readonly #onError?: (forgeId: string, error: unknown) => void;

  constructor(forges: readonly T[], options: RoutedForgeOptions = {}) {
    this.#forges = [...forges];
    this.#byId = new Map();
    for (const forge of forges) {
      if (this.#byId.has(forge.id)) throw new Error(`duplicate forge id "${forge.id}"`);
      this.#byId.set(forge.id, forge);
    }
    if (options.onError !== undefined) this.#onError = options.onError;
  }

  get list(): readonly T[] {
    return this.#forges;
  }

  /** All allowlisted repo patterns across every configured forge (prefixed when duplicate). */
  get repos(): string[] {
    const counts = new Map<string, number>();
    for (const forge of this.#forges) {
      for (const repo of forge.repos) {
        const key = repo.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const out: string[] = [];
    for (const forge of this.#forges) {
      for (const repo of forge.repos) {
        out.push((counts.get(repo.toLowerCase()) ?? 0) > 1 ? `${forge.id}:${repo}` : repo);
      }
    }
    return out;
  }

  get(id: string): T | undefined {
    return this.#byId.get(id);
  }

  resolveRepo(input: string, explicitForgeId?: string): ForgeResolution<T> {
    const parsed = parseScopedRepo(input);
    const targetId = explicitForgeId ?? parsed.forgeId;
    if (targetId !== null) {
      const forge = this.#byId.get(targetId);
      if (forge === undefined) return { status: 'not_found' };
      const matched = forge.matchRepo(parsed.repo);
      return matched === null ? { status: 'not_found' } : { status: 'ok', forge, repo: matched };
    }
    const matches: { forge: T; repo: string }[] = [];
    for (const forge of this.#forges) {
      const matched = forge.matchRepo(parsed.repo);
      if (matched !== null) matches.push({ forge, repo: matched });
    }
    if (matches.length === 0) return { status: 'not_found' };
    if (matches.length === 1) return { status: 'ok', forge: matches[0]!.forge, repo: matches[0]!.repo };
    return { status: 'ambiguous', matches };
  }

  extractChangeLinks(text: string): { forgeId: string; repo: string; number: number }[] {
    const found = new Map<string, { forgeId: string; repo: string; number: number }>();
    for (const forge of this.#forges) {
      for (const link of forge.extractChangeLinks(text)) {
        const key = forgeKey(link.repo, link.number, forge.id);
        found.set(key, { forgeId: forge.id, repo: link.repo, number: link.number });
      }
    }
    return [...found.values()];
  }

  changeUrl(repo: string, number: number, forgeId?: string): string {
    const resolved = this.resolveRepo(repo, forgeId);
    if (resolved.status === 'ok') return resolved.forge.changeUrl(resolved.repo, number);
    const byId = forgeId === undefined ? undefined : this.#byId.get(forgeId);
    if (byId !== undefined) return byId.changeUrl(repo, number);
    return `https://github.com/${repo}/pull/${number}`;
  }

  issueUrl(repo: string, number: number, forgeId?: string): string {
    const resolved = this.resolveRepo(repo, forgeId);
    if (resolved.status === 'ok') return resolved.forge.issueUrl(resolved.repo, number);
    const byId = forgeId === undefined ? undefined : this.#byId.get(forgeId);
    if (byId !== undefined) return byId.issueUrl(repo, number);
    return `https://github.com/${repo}/issues/${number}`;
  }

  labelOf(forgeId: string): string {
    return this.#byId.get(forgeId)?.label ?? (forgeId === 'github' ? 'GitHub' : forgeId);
  }

  async change(repo: string, number: number, signal: AbortSignal, forgeId?: string): Promise<ChangeState | null> {
    const resolved = this.resolveRepo(repo, forgeId);
    if (resolved.status !== 'ok') return null;
    return await resolved.forge.change(resolved.repo, number, signal);
  }

  async checks(repo: string, number: number, signal: AbortSignal, forgeId?: string): Promise<ChangeCheckItem[]> {
    const resolved = this.resolveRepo(repo, forgeId);
    if (resolved.status !== 'ok' || resolved.forge.checks === undefined) return [];
    return await resolved.forge.checks(resolved.repo, number, signal);
  }

  async notifications(since: number, signal: AbortSignal): Promise<ForgeNotice[]> {
    const results = await Promise.allSettled(
      this.#forges.map(async (forge) => ({ id: forge.id, notices: await forge.notifications(since, signal) })),
    );
    const notices: ForgeNotice[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        notices.push(...result.value.notices);
      } else {
        const id = this.#forges[index]?.id ?? 'unknown';
        this.#onError?.(id, result.reason);
      }
    }
    return notices;
  }
}

// ---------------------------------------------------------------------------
// Legacy adapter: wraps a `GitHubWatch` into a `ForgeWatch` for existing callers/tests.

export interface LegacyGitHubNotice {
  id: string;
  repo: string;
  number: number;
  kind: 'pull' | 'issue';
  reason: NoticeReason;
  title: string;
  updatedAt: number;
}

export interface LegacyGitHubWatch {
  notifications(since: number, signal: AbortSignal): Promise<LegacyGitHubNotice[]>;
  pull(repo: string, number: number, signal: AbortSignal): Promise<ChangeState | null>;
}

export function githubWatchToForge(
  watch: LegacyGitHubWatch,
  repos: readonly string[],
  options: { id?: string; host?: string; label?: string } = {},
): ForgeWatch {
  const id = options.id ?? 'github';
  const host = options.host ?? 'github.com';
  const label = options.label ?? 'GitHub';
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const linkPattern = new RegExp(`${escaped}/([A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100})/pull/([1-9][0-9]{0,9})`, 'gu');
  return {
    id,
    kind: 'github',
    label,
    host,
    repos: [...repos],
    matchRepo: (repo) => matchRepo(repos, repo),
    extractChangeLinks: (text) => {
      const found = new Map<string, { repo: string; number: number }>();
      for (const match of text.matchAll(linkPattern)) {
        const matched = matchRepo(repos, match[1] ?? '');
        if (matched === null) continue;
        const number = Number(match[2]);
        found.set(forgeKey(matched, number, id), { repo: matched, number });
      }
      return [...found.values()];
    },
    changeUrl: (repo, number) => `https://${host}/${repo}/pull/${number}`,
    issueUrl: (repo, number) => `https://${host}/${repo}/issues/${number}`,
    notifications: async (since, signal) => (await watch.notifications(since, signal)).map((n) => ({
      forgeId: id,
      id: n.id,
      repo: n.repo,
      number: n.number,
      kind: n.kind === 'pull' ? 'change' : 'issue',
      reason: n.reason,
      title: n.title,
      url: n.kind === 'pull' ? `https://${host}/${n.repo}/pull/${n.number}` : `https://${host}/${n.repo}/issues/${n.number}`,
      updatedAt: n.updatedAt,
    })),
    change: async (repo, number, signal) => await watch.pull(repo, number, signal),
  };
}

// ---------------------------------------------------------------------------
// Unified Hub capabilities (`forge.*`) backed by `RoutedForge<ForgePlugin>`.

export type ChangeSource = (changeId: string) => { contentHash: string; change: ProposedChange } | null;

const reviewFlags: Readonly<Record<string, string>> = {
  ci_config: '改动了 CI / workflow 配置',
  lockfile: '改动了依赖锁文件',
  dependency_manifest: '改动了依赖声明',
  unreported_files: '包含助手未申报的改动文件',
};

const keywordSchema = Type.Optional(Type.String({ maxLength: 100, description: '关键字（不区分大小写）；省略则不过滤' }));

const issueParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库路径（必须在白名单内；多托管重名时可写 <forgeId>:<repo>）' }),
    number: Type.Integer({ minimum: 1, description: 'issue 编号' }),
  },
  { additionalProperties: false },
);

const branchParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库路径（必须在白名单内；多托管重名时可写 <forgeId>:<repo>）' }),
    keyword: keywordSchema,
  },
  { additionalProperties: false },
);

const changeListParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库路径（必须在白名单内；多托管重名时可写 <forgeId>:<repo>）' }),
    keyword: keywordSchema,
    state: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('closed'), Type.Literal('merged'), Type.Literal('all')], { description: '默认 all' })),
  },
  { additionalProperties: false },
);

const changeChecksParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库路径（必须在白名单内；多托管重名时可写 <forgeId>:<repo>）' }),
    number: Type.Integer({ minimum: 1, description: 'PR / MR 编号' }),
  },
  { additionalProperties: false },
);

const draftParameters = Type.Object(
  {
    change_id: Type.String({ minLength: 1, maxLength: 64 }),
    content_hash: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  },
  { additionalProperties: false },
);

const readyParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库路径（必须在白名单内；多托管重名时可写 <forgeId>:<repo>）' }),
    number: Type.Integer({ minimum: 1, description: 'PR / MR 编号' }),
  },
  { additionalProperties: false },
);

const mergeParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库路径（必须在 allow_merge_repos 白名单内）' }),
    number: Type.Integer({ minimum: 1, description: 'PR / MR 编号' }),
    head_sha: Type.String({ pattern: '^[0-9a-fA-F]{7,40}$', description: '待合并 PR / MR 当前 HEAD 提交 SHA，用于审批绑定与防竞态' }),
    method: Type.Optional(Type.Union([Type.Literal('merge'), Type.Literal('squash'), Type.Literal('rebase')], { description: '合并方式，默认 squash' })),
  },
  { additionalProperties: false },
);

function resolveOrThrow(routed: RoutedForge<ForgePlugin>, input: string): { forge: ForgePlugin; repo: string } {
  const res = routed.resolveRepo(input);
  if (res.status === 'ok') return res;
  if (res.status === 'ambiguous') {
    const choices = res.matches.map((m) => `${m.forge.id}:${m.repo}（${m.forge.label}）`).join('、');
    throw new CapabilityUserError(`多个代码托管都包含仓库 ${input}，请用前缀指明：${choices}`);
  }
  throw new Error('repository not allowed');
}

function repoTarget(routed: RoutedForge<ForgePlugin>, input: string, number?: number): string {
  const res = routed.resolveRepo(input);
  if (res.status === 'ok') {
    if (number !== undefined) return forgeKey(res.repo, number, res.forge.id);
    return res.forge.id === 'github' ? `github:${res.repo}` : `forge:${res.forge.id}:${res.repo}`;
  }
  return number !== undefined ? `forge:${input}#${number}` : `forge:${input}`;
}

/**
 * Registers the platform-neutral `forge.*` capability set over one or more
 * `ForgePlugin` instances. Every security invariant (allowlist, L2/L3 risk,
 * secret/review flag checks, `allowMergeRepos`, `head_sha` binding) lives here.
 */
export function forgeCapabilities(options: { forge: RoutedForge<ForgePlugin>; changes: ChangeSource }): Capability[] {
  const { forge } = options;
  const listed = forge.repos.join('、') || '（无）';
  const loadChange = (args: { change_id: string; content_hash: string }): ProposedChange | null => {
    const stored = options.changes(args.change_id);
    if (stored === null || stored.contentHash !== args.content_hash || hashOf(stored.change) !== args.content_hash) return null;
    return stored.change;
  };
  const readRisk = (repo: string): RiskLevel => (forge.resolveRepo(repo).status === 'not_found' ? 3 : 0);

  const issueRead: Capability<typeof issueParameters> = {
    name: 'forge.issue.read',
    description: `读取代码托管 Issue（只读）。可用仓库：${listed}`,
    parameters: issueParameters,
    readOnly: true,
    taints: true,
    risk: (args) => readRisk(args.repo),
    targets: (args) => [repoTarget(forge, args.repo, args.number)],
    async execute(args, ctx) {
      const target = resolveOrThrow(forge, args.repo);
      return await target.forge.readIssue(target.repo, args.number, ctx.signal);
    },
  };

  const branchesList: Capability<typeof branchParameters> = {
    name: 'forge.branches.list',
    description: `列出代码仓库的分支（只读），可按关键字过滤。回答「某功能在哪个分支」时先用它和 forge.change.list。可用仓库：${listed}`,
    parameters: branchParameters,
    readOnly: true,
    risk: (args) => readRisk(args.repo),
    targets: (args) => [repoTarget(forge, args.repo)],
    async execute(args, ctx) {
      const target = resolveOrThrow(forge, args.repo);
      return await target.forge.listBranches(target.repo, args.keyword, ctx.signal);
    },
  };

  const changeList: Capability<typeof changeListParameters> = {
    name: 'forge.change.list',
    description: `按关键字搜索代码仓库的 PR / MR（只读），返回标题、状态、来源分支与目标分支。可用仓库：${listed}`,
    parameters: changeListParameters,
    readOnly: true,
    taints: true,
    risk: (args) => readRisk(args.repo),
    targets: (args) => [repoTarget(forge, args.repo)],
    async execute(args, ctx) {
      const target = resolveOrThrow(forge, args.repo);
      return await target.forge.listChanges(
        target.repo,
        { ...(args.keyword === undefined ? {} : { keyword: args.keyword }), ...(args.state === undefined ? {} : { state: args.state }) },
        ctx.signal,
      );
    },
  };

  const changeChecks: Capability<typeof changeChecksParameters> = {
    name: 'forge.change.checks',
    description: `查看 PR / MR 的 CI 检查与流水线明细（只读），定位失败任务。可用仓库：${listed}`,
    parameters: changeChecksParameters,
    readOnly: true,
    taints: true,
    risk: (args) => readRisk(args.repo),
    targets: (args) => [repoTarget(forge, args.repo, args.number)],
    async execute(args, ctx) {
      const target = resolveOrThrow(forge, args.repo);
      const [state, checks] = await Promise.all([
        target.forge.change(target.repo, args.number, ctx.signal),
        target.forge.checks ? target.forge.checks(target.repo, args.number, ctx.signal) : Promise.resolve([]),
      ]);
      return {
        forge: target.forge.id,
        repo: target.repo,
        number: args.number,
        state: state?.state ?? null,
        draft: state?.draft ?? null,
        headSha: state?.headSha ?? null,
        overallChecks: state?.checks ?? 'none',
        review: state?.review ?? 'none',
        url: state?.url ?? target.forge.changeUrl(target.repo, args.number),
        checks,
      };
    },
  };

  const draftCreate: Capability<typeof draftParameters> = {
    name: 'forge.draft_change.create',
    description: '把助手提交的修改推到一个新分支并开 Draft PR / MR（仅限白名单仓库）。',
    parameters: draftParameters,
    risk(args): RiskLevel {
      const change = loadChange(args);
      if (change === null || change.flags.includes('secret') || change.files.length === 0) return 3;
      const res = forge.resolveRepo(change.repo);
      if (res.status !== 'ok') return 3;
      if (change.flags.some((flag) => flag in reviewFlags)) return 2;
      const autoAllowed = matchRepo(res.forge.autoDraftRepos, res.repo) !== null;
      return autoAllowed ? 1 : 2;
    },
    targets(args) {
      const change = loadChange(args);
      return change === null ? ['change:unknown'] : [repoTarget(forge, change.repo), `branch:${change.branch}`];
    },
    describe(args) {
      const change = loadChange(args);
      if (change === null) return '未知的修改';
      const files = change.files.slice(0, 20).map((file) => `${file.content === null ? '删除' : '修改'} ${file.path}`);
      const more = change.files.length > 20 ? [`…另有 ${change.files.length - 20} 个文件`] : [];
      const flags = change.flags.filter((flag) => flag in reviewFlags).map((flag) => `⚠ ${reviewFlags[flag]}`);
      return [
        `在 ${change.repo} 新建分支 ${change.branch}（基于 ${change.baseBranch}@${change.baseSha.slice(0, 7)}），开 Draft PR / MR「${change.title}」`,
        ...flags,
        ...files,
        ...more,
      ].join('\n');
    },
    async execute(args, ctx) {
      const change = loadChange(args);
      if (change === null) throw new Error('change not found or modified');
      const target = resolveOrThrow(forge, change.repo);
      const created = await target.forge.createDraftChange({ ...change, repo: target.repo }, ctx.signal);
      return { forgeId: target.forge.id, repo: target.repo, ...created };
    },
  };

  const changeReady: Capability<typeof readyParameters> = {
    name: 'forge.change.ready',
    description: '把 Draft PR / MR 转为 Ready for review（需要主人审批）。',
    parameters: readyParameters,
    risk: (args): RiskLevel => (forge.resolveRepo(args.repo).status === 'ok' ? 2 : 3),
    targets: (args) => [repoTarget(forge, args.repo, args.number)],
    describe: (args) => `把 ${args.repo} 的 Draft PR / MR #${args.number} 转为 Ready for review`,
    async execute(args, ctx) {
      const target = resolveOrThrow(forge, args.repo);
      return await target.forge.markChangeReady(target.repo, args.number, ctx.signal);
    },
  };

  const changeMerge: Capability<typeof mergeParameters> = {
    name: 'forge.change.merge',
    description: '合并指定 PR / MR（始终需要主人审批，强绑定 head_sha，且仅限 allow_merge_repos 白名单仓库）。',
    parameters: mergeParameters,
    risk(args): RiskLevel {
      const res = forge.resolveRepo(args.repo);
      if (res.status !== 'ok') return 3;
      return matchRepo(res.forge.allowMergeRepos, res.repo) !== null ? 2 : 3;
    },
    targets: (args) => [repoTarget(forge, args.repo, args.number), `sha:${args.head_sha}`],
    describe: (args) => `合并 ${args.repo}#${args.number}（方式：${args.method ?? 'squash'}，绑定提交 ${args.head_sha.slice(0, 12)}）`,
    async execute(args, ctx) {
      const target = resolveOrThrow(forge, args.repo);
      if (matchRepo(target.forge.allowMergeRepos, target.repo) === null) throw new Error('repository merge not allowed');
      return await target.forge.mergeChange(
        { repo: target.repo, number: args.number, headSha: args.head_sha, method: args.method ?? 'squash' },
        ctx.signal,
      );
    },
  };

  return [
    eraseCapability(issueRead),
    eraseCapability(branchesList),
    eraseCapability(changeList),
    eraseCapability(changeChecks),
    eraseCapability(draftCreate),
    eraseCapability(changeReady),
    eraseCapability(changeMerge),
  ];
}
