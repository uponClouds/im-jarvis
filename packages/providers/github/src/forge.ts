import { matchRepo } from '@im-jarvis/kernel';
import type {
  ChangeCheckItem,
  ChangeState,
  CheckState,
  ForgeBranchList,
  ForgeChangeSummary,
  ForgeIssue,
  ForgeNotice,
  ForgePlugin,
  MergeMethod,
  NoticeReason,
  ProposedChange,
  RepoSnapshot,
  ReviewState,
} from '@im-jarvis/kernel';
import type { GhCli } from './gh.ts';
import { RepoAllowlist, sanitizeSearch, snapshotRepo } from './index.ts';
import { normalizeBranchName } from './pr.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clip(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : '';
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join('')}…[截断]` : text;
}

const noticeReasons: ReadonlySet<string> = new Set<NoticeReason>(['review_requested', 'mention', 'assign']);
const failedConclusions = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

function parseCheckItemState(item: Record<string, unknown>): CheckState {
  const conclusion = typeof item.conclusion === 'string' ? item.conclusion.toUpperCase() : '';
  const state = typeof item.state === 'string' ? item.state.toUpperCase() : '';
  const status = typeof item.status === 'string' ? item.status.toUpperCase() : '';
  if (failedConclusions.has(conclusion) || state === 'FAILURE' || state === 'ERROR') return 'failure';
  if ((status !== '' && status !== 'COMPLETED') || state === 'PENDING' || state === 'EXPECTED') return 'pending';
  return 'success';
}

function parseCheckRollup(rollup: unknown): { overall: CheckState; items: ChangeCheckItem[] } {
  if (!Array.isArray(rollup) || rollup.length === 0) return { overall: 'none', items: [] };
  const items: ChangeCheckItem[] = [];
  let overall: CheckState = 'success';
  for (const item of rollup.filter(isRecord)) {
    const state = parseCheckItemState(item);
    if (state === 'failure') overall = 'failure';
    else if (state === 'pending' && overall !== 'failure') overall = 'pending';
    const name = typeof item.name === 'string'
      ? item.name
      : typeof item.context === 'string'
        ? item.context
        : 'check';
    const url = typeof item.detailsUrl === 'string'
      ? item.detailsUrl
      : typeof item.targetUrl === 'string'
        ? item.targetUrl
        : null;
    const summary = typeof item.conclusion === 'string' && item.conclusion !== ''
      ? item.conclusion
      : typeof item.state === 'string' && item.state !== ''
        ? item.state
        : typeof item.status === 'string' && item.status !== ''
          ? item.status
          : undefined;
    items.push({ name, state, url, ...(summary === undefined ? {} : { summary }) });
  }
  return { overall: items.length === 0 ? 'none' : overall, items };
}

function parseReviewState(value: unknown): ReviewState {
  if (value === 'APPROVED') return 'approved';
  if (value === 'CHANGES_REQUESTED') return 'changes_requested';
  if (value === 'REVIEW_REQUIRED') return 'review_required';
  return 'none';
}

const branchLimit = 100;
const branchQuery = `query($owner: String!, $name: String!, $q: String) {
  repository(owner: $owner, name: $name) {
    refs(refPrefix: "refs/heads/", first: ${branchLimit}, query: $q, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
      totalCount
      nodes { name target { oid } }
    }
  }
}`;

export interface GitHubForgeOptions {
  id?: string;
  label?: string;
  host?: string;
  gh: GhCli;
  repos: readonly string[];
  autoDraftRepos?: readonly string[];
  allowMergeRepos?: readonly string[];
}

/**
 * GitHub implementation of `ForgePlugin` backed by the owner's `gh` CLI.
 * Supports github.com as well as GitHub Enterprise Server via `host`.
 */
export class GitHubForge implements ForgePlugin {
  readonly id: string;
  readonly kind = 'github' as const;
  readonly label: string;
  readonly host: string;
  readonly repos: readonly string[];
  readonly autoDraftRepos: readonly string[];
  readonly allowMergeRepos: readonly string[];
  readonly #gh: GhCli;
  readonly #allowlist: RepoAllowlist;
  readonly #linkPattern: RegExp;

  constructor(options: GitHubForgeOptions) {
    this.id = options.id ?? 'github';
    this.label = options.label ?? 'GitHub';
    this.host = options.host ?? 'github.com';
    this.#gh = options.gh;
    this.#allowlist = new RepoAllowlist(options.repos);
    this.repos = this.#allowlist.list;
    this.autoDraftRepos = [...(options.autoDraftRepos ?? [])];
    this.allowMergeRepos = [...(options.allowMergeRepos ?? [])];
    const escaped = this.host.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    this.#linkPattern = new RegExp(`${escaped}/([A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100})/pull/([1-9][0-9]{0,9})`, 'gu');
  }

  matchRepo(repo: string): string | null {
    return this.#allowlist.resolve(repo);
  }

  extractChangeLinks(text: string): { repo: string; number: number }[] {
    const found = new Map<string, { repo: string; number: number }>();
    for (const match of text.matchAll(this.#linkPattern)) {
      const repo = this.#allowlist.resolve(match[1] ?? '');
      if (repo === null) continue;
      const number = Number(match[2]);
      found.set(`${repo}#${number}`, { repo, number });
    }
    return [...found.values()];
  }

  changeUrl(repo: string, number: number): string {
    return `https://${this.host}/${repo}/pull/${number}`;
  }

  issueUrl(repo: string, number: number): string {
    return `https://${this.host}/${repo}/issues/${number}`;
  }

  async notifications(since: number, signal: AbortSignal): Promise<ForgeNotice[]> {
    const path = `notifications?participating=true&per_page=50&since=${new Date(since).toISOString()}`;
    const raw = JSON.parse(await this.#gh.gh(['api', '-X', 'GET', path], { signal })) as unknown;
    if (!Array.isArray(raw)) throw new Error('unexpected gh api output');
    const notices: ForgeNotice[] = [];
    for (const item of raw.filter(isRecord)) {
      const reason = typeof item.reason === 'string' ? item.reason : '';
      if (!noticeReasons.has(reason)) continue;
      const repo = isRecord(item.repository) && typeof item.repository.full_name === 'string' ? this.#allowlist.resolve(item.repository.full_name) : null;
      if (repo === null || !isRecord(item.subject)) continue;
      const type = item.subject.type;
      if (type !== 'PullRequest' && type !== 'Issue') continue;
      const match = /\/(?:pulls|issues)\/([1-9][0-9]{0,9})$/u.exec(typeof item.subject.url === 'string' ? item.subject.url : '');
      const updatedAt = Date.parse(typeof item.updated_at === 'string' ? item.updated_at : '');
      if (match === null || typeof item.id !== 'string' || Number.isNaN(updatedAt)) continue;
      const number = Number(match[1]);
      const kind = type === 'PullRequest' ? 'change' : 'issue';
      notices.push({
        forgeId: this.id,
        id: item.id,
        repo,
        number,
        kind,
        reason: reason as NoticeReason,
        title: typeof item.subject.title === 'string' ? [...item.subject.title].slice(0, 300).join('') : '',
        url: kind === 'change' ? this.changeUrl(repo, number) : this.issueUrl(repo, number),
        updatedAt,
      });
    }
    return notices;
  }

  async #viewPull(repo: string, number: number, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const allowed = this.#allowlist.resolve(repo);
    if (allowed === null) return null;
    try {
      const raw = JSON.parse(await this.#gh.gh([
        'pr', 'view', String(number), '--repo', allowed, '--json',
        'state,isDraft,title,url,headRefOid,headRefName,baseRefName,statusCheckRollup,reviewDecision',
      ], { signal })) as unknown;
      return isRecord(raw) ? raw : null;
    } catch {
      return null;
    }
  }

  async change(repo: string, number: number, signal: AbortSignal): Promise<ChangeState | null> {
    const allowed = this.#allowlist.resolve(repo);
    if (allowed === null) return null;
    const raw = await this.#viewPull(allowed, number, signal);
    if (raw === null) return null;
    const state = raw.state === 'MERGED' ? 'merged' : raw.state === 'CLOSED' ? 'closed' : 'open';
    return {
      state,
      draft: raw.isDraft === true,
      title: typeof raw.title === 'string' ? [...raw.title].slice(0, 300).join('') : '',
      url: typeof raw.url === 'string' ? raw.url : this.changeUrl(allowed, number),
      headSha: typeof raw.headRefOid === 'string' ? raw.headRefOid : null,
      headBranch: typeof raw.headRefName === 'string' ? raw.headRefName : null,
      baseBranch: typeof raw.baseRefName === 'string' ? raw.baseRefName : null,
      checks: parseCheckRollup(raw.statusCheckRollup).overall,
      review: parseReviewState(raw.reviewDecision),
    };
  }

  async checks(repo: string, number: number, signal: AbortSignal): Promise<ChangeCheckItem[]> {
    const allowed = this.#allowlist.resolve(repo);
    if (allowed === null) return [];
    const raw = await this.#viewPull(allowed, number, signal);
    if (raw === null) return [];
    return parseCheckRollup(raw.statusCheckRollup).items;
  }

  async readIssue(repo: string, number: number, signal: AbortSignal): Promise<ForgeIssue> {
    const allowed = this.#allowlist.resolve(repo);
    if (allowed === null) throw new Error('repository not allowed');
    const stdout = await this.#gh.gh(
      ['issue', 'view', String(number), '--repo', allowed, '--json', 'number,title,body,state,author,labels,comments,url'],
      { signal },
    );
    const raw = JSON.parse(stdout) as unknown;
    if (!isRecord(raw)) throw new Error('unexpected gh output');
    const comments = Array.isArray(raw.comments) ? raw.comments.filter(isRecord).slice(-20) : [];
    return {
      number: typeof raw.number === 'number' ? raw.number : number,
      title: clip(raw.title, 500),
      state: typeof raw.state === 'string' ? raw.state : '',
      url: typeof raw.url === 'string' ? raw.url : this.issueUrl(allowed, number),
      author: isRecord(raw.author) && typeof raw.author.login === 'string' ? raw.author.login : null,
      labels: Array.isArray(raw.labels) ? raw.labels.filter(isRecord).flatMap((l) => (typeof l.name === 'string' ? [l.name] : [])) : [],
      body: clip(raw.body, 8_000),
      comments: comments.map((comment) => ({
        author: isRecord(comment.author) && typeof comment.author.login === 'string' ? comment.author.login : null,
        body: clip(comment.body, 2_000),
      })),
    };
  }

  async listBranches(repo: string, keyword: string | undefined, signal: AbortSignal): Promise<ForgeBranchList> {
    const allowed = this.#allowlist.resolve(repo);
    if (allowed === null) throw new Error('repository not allowed');
    const needle = keyword?.trim() ?? '';
    const [owner, name] = allowed.split('/');
    const stdout = await this.#gh.gh(
      [
        'api', 'graphql',
        '-f', `query=${branchQuery}`,
        '-f', `owner=${owner ?? ''}`,
        '-f', `name=${name ?? ''}`,
        ...(needle === '' ? [] : ['-f', `q=${needle}`]),
      ],
      { signal },
    );
    let refs: unknown;
    try {
      refs = (JSON.parse(stdout) as { data?: { repository?: { refs?: unknown } } }).data?.repository?.refs;
    } catch {
      refs = undefined;
    }
    const total = isRecord(refs) && typeof refs.totalCount === 'number' ? refs.totalCount : 0;
    const nodes = isRecord(refs) && Array.isArray(refs.nodes) ? refs.nodes as unknown[] : [];
    const branches = nodes.flatMap((node) => {
      if (!isRecord(node) || typeof node.name !== 'string') return [];
      const oid = isRecord(node.target) && typeof node.target.oid === 'string' ? node.target.oid.slice(0, 12) : null;
      return [{ name: node.name, sha: oid }];
    });
    if (needle !== '') {
      const matched = branches.filter((branch) => branch.name.toLowerCase().includes(needle.toLowerCase()));
      return { matched: matched.length, branches: matched };
    }
    return {
      total,
      shown: branches.length,
      ...(total > branches.length ? { note: `分支太多，只列出其中 ${branchLimit} 个；找具体分支请带关键字` } : {}),
      branches,
    };
  }

  async listChanges(
    repo: string,
    options: { keyword?: string; state?: 'open' | 'closed' | 'merged' | 'all' },
    signal: AbortSignal,
  ): Promise<ForgeChangeSummary[]> {
    const allowed = this.#allowlist.resolve(repo);
    if (allowed === null) throw new Error('repository not allowed');
    const search = sanitizeSearch(options.keyword);
    const stdout = await this.#gh.gh(
      ['pr', 'list', '--repo', allowed, '--state', options.state ?? 'all', '--limit', '20',
        ...(search.length === 0 ? [] : ['--search', search]),
        '--json', 'number,title,state,isDraft,headRefName,headRefOid,baseRefName,author,updatedAt,url'],
      { signal },
    );
    const raw = JSON.parse(stdout) as unknown;
    if (!Array.isArray(raw)) throw new Error('unexpected gh output');
    const prefix = `https://${this.host}/${allowed}/pull/`.toLowerCase();
    return raw.filter(isRecord)
      .filter((pr) => typeof pr.url === 'string' && pr.url.toLowerCase().startsWith(prefix))
      .map((pr) => ({
        number: typeof pr.number === 'number' ? pr.number : 0,
        title: clip(pr.title, 300),
        state: typeof pr.state === 'string' ? pr.state : '',
        head: typeof pr.headRefName === 'string' ? pr.headRefName : null,
        base: typeof pr.baseRefName === 'string' ? pr.baseRefName : null,
        author: isRecord(pr.author) && typeof pr.author.login === 'string' ? pr.author.login : null,
        updatedAt: typeof pr.updatedAt === 'string' ? pr.updatedAt : null,
        url: typeof pr.url === 'string' ? pr.url : '',
        ...(typeof pr.isDraft === 'boolean' ? { draft: pr.isDraft } : {}),
        ...(typeof pr.headRefOid === 'string' ? { headSha: pr.headRefOid } : {}),
      }));
  }

  async createDraftChange(
    change: ProposedChange,
    signal: AbortSignal,
  ): Promise<{ number: number; url: string; branch: string; headSha?: string | null }> {
    const repo = this.#allowlist.resolve(change.repo);
    if (repo === null) throw new Error('repository not allowed');
    const tree: Record<string, unknown>[] = [];
    for (const file of change.files) {
      if (file.content === null) {
        tree.push({ path: file.path, mode: file.mode, type: 'blob', sha: null });
        continue;
      }
      const blob = await this.#gh.api('POST', `repos/${repo}/git/blobs`, { content: file.content, encoding: 'base64' }, signal);
      tree.push({ path: file.path, mode: file.mode, type: 'blob', sha: blob.sha });
    }
    const base = await this.#gh.api('GET', `repos/${repo}/git/commits/${change.baseSha}`, undefined, signal);
    const baseTree = typeof base.tree === 'object' && base.tree !== null ? (base.tree as Record<string, unknown>).sha : undefined;
    if (typeof baseTree !== 'string') throw new Error('base commit not found');
    const newTree = await this.#gh.api('POST', `repos/${repo}/git/trees`, { base_tree: baseTree, tree }, signal);
    const commit = await this.#gh.api('POST', `repos/${repo}/git/commits`, {
      message: `${change.title}\n\n由 Jarvis 委派的助手生成，请人工审查。`,
      tree: newTree.sha,
      parents: [change.baseSha],
    }, signal);
    const wanted = normalizeBranchName(change.branch, change.title);
    let branch = '';
    for (let attempt = 1; attempt <= 10 && branch === ''; attempt += 1) {
      const name = attempt === 1 ? wanted : `${wanted}-${attempt}`;
      const exists = await this.#gh.api('GET', `repos/${repo}/git/ref/heads/${name}`, undefined, signal).then(() => true, () => false);
      if (!exists) branch = name;
    }
    if (branch === '') throw new Error('no free branch name');
    await this.#gh.api('POST', `repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha }, signal);
    const pr = await this.#gh.api('POST', `repos/${repo}/pulls`, {
      title: change.title,
      head: branch,
      base: change.baseBranch,
      body: `${change.body}\n\n---\n由 Jarvis 委派的助手生成的 Draft PR，请审查后再转为 Ready。`,
      draft: true,
    }, signal);
    return {
      number: Number(pr.number),
      url: typeof pr.html_url === 'string' ? pr.html_url : this.changeUrl(repo, Number(pr.number)),
      branch,
      headSha: typeof commit.sha === 'string' ? commit.sha : null,
    };
  }

  async markChangeReady(repo: string, number: number, signal: AbortSignal): Promise<{ number: number; ready: boolean }> {
    const allowed = this.#allowlist.resolve(repo);
    if (allowed === null) throw new Error('repository not allowed');
    await this.#gh.gh(['pr', 'ready', String(number), '--repo', allowed], { signal });
    return { number, ready: true };
  }

  async mergeChange(
    input: { repo: string; number: number; headSha: string; method: MergeMethod },
    signal: AbortSignal,
  ): Promise<{ number: number; merged: boolean; sha?: string | null }> {
    const allowed = this.#allowlist.resolve(input.repo);
    if (allowed === null) throw new Error('repository not allowed');
    if (matchRepo(this.allowMergeRepos, allowed) === null) throw new Error('repository merge not allowed');
    const result = await this.#gh.api(
      'PUT',
      `repos/${allowed}/pulls/${input.number}/merge`,
      { sha: input.headSha, merge_method: input.method },
      signal,
    );
    return {
      number: input.number,
      merged: result.merged !== false,
      sha: typeof result.sha === 'string' ? result.sha : null,
    };
  }

  async snapshotRepo(input: { repo: string; dir: string; signal?: AbortSignal }): Promise<RepoSnapshot> {
    return await snapshotRepo({
      gh: this.#gh,
      repos: this.#allowlist,
      repo: input.repo,
      dir: input.dir,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  }
}
