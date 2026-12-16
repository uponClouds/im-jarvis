import { mkdir, readdir } from 'node:fs/promises';
import { matchRepo, repoPatternRule } from '@im-jarvis/kernel';
import type { Capability, RiskLevel } from '@im-jarvis/kernel';
import { Type } from 'typebox';
import type { GhCli } from './gh.ts';

export { GhCli, nodeGhExec } from './gh.ts';
export type { GhExec } from './gh.ts';

const repoPattern = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;

/** The configured repositories; everything else is refused by the hub (L3). */
export class RepoAllowlist {
  readonly #repos: Map<string, string>;

  constructor(repos: readonly string[]) {
    for (const repo of repos) if (!repoPatternRule.test(repo) || repo.startsWith('*')) throw new Error(`invalid repository "${repo}"`);
    this.#repos = new Map(repos.map((repo) => [repo.toLowerCase(), repo]));
  }

  /** The entries as configured (`owner/*` stands for every repository of that owner). */
  get list(): string[] {
    return [...this.#repos.values()];
  }

  /** Canonical spelling if allowed (as written under an `owner/*` entry), else null. */
  resolve(repo: string): string | null {
    return repoPattern.test(repo) ? matchRepo(this.list, repo) : null;
  }
}

function clip(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : '';
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join('')}…[截断]` : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const issueParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库，格式 owner/repo，必须在白名单内' }),
    number: Type.Integer({ minimum: 1, description: 'issue 编号' }),
  },
  { additionalProperties: false },
);

/** `github.issue.read` (L0 inside the allowlist, L3 outside). */
export function githubIssueCapability(options: { gh: GhCli; repos: RepoAllowlist }): Capability<typeof issueParameters> {
  return {
    name: 'github.issue.read',
    description: `读取 GitHub issue（只读）。可用仓库：${options.repos.list.join('、') || '（无）'}`,
    parameters: issueParameters,
    readOnly: true,
    taints: true,
    risk: (args): RiskLevel => (options.repos.resolve(args.repo) === null ? 3 : 0),
    targets: (args) => [`github:${args.repo}#${args.number}`],
    async execute(args, ctx) {
      const repo = options.repos.resolve(args.repo);
      if (repo === null) throw new Error('repository not allowed');
      const stdout = await options.gh.gh(
        ['issue', 'view', String(args.number), '--repo', repo, '--json', 'number,title,body,state,author,labels,comments,url'],
        { signal: ctx.signal },
      );
      const raw = JSON.parse(stdout) as unknown;
      if (!isRecord(raw)) throw new Error('unexpected gh output');
      const comments = Array.isArray(raw.comments) ? raw.comments.filter(isRecord).slice(-20) : [];
      return {
        number: raw.number,
        title: clip(raw.title, 500),
        state: raw.state,
        url: raw.url,
        author: isRecord(raw.author) ? raw.author.login : null,
        labels: Array.isArray(raw.labels) ? raw.labels.filter(isRecord).map((label) => label.name) : [],
        body: clip(raw.body, 8_000),
        comments: comments.map((comment) => ({
          author: isRecord(comment.author) ? comment.author.login : null,
          body: clip(comment.body, 2_000),
        })),
      };
    },
  };
}

const keyword = Type.Optional(Type.String({ maxLength: 100, description: '关键字（不区分大小写）；省略则不过滤' }));

const branchParameters = Type.Object(
  { repo: Type.String({ description: '仓库，格式 owner/repo，必须在白名单内' }), keyword },
  { additionalProperties: false },
);

const branchLimit = 100;
const branchQuery = `query($owner: String!, $name: String!, $q: String) {
  repository(owner: $owner, name: $name) {
    refs(refPrefix: "refs/heads/", first: ${branchLimit}, query: $q, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
      totalCount
      nodes { name target { oid } }
    }
  }
}`;

/** `github.branches.list`: branch names (with head SHA), at most 100, optionally filtered by keyword. */
export function githubBranchesCapability(options: { gh: GhCli; repos: RepoAllowlist }): Capability<typeof branchParameters> {
  return {
    name: 'github.branches.list',
    description: `列出 GitHub 仓库的分支（只读），可按关键字过滤。回答「某功能在哪个分支」时先用它和 github.pr.list。可用仓库：${options.repos.list.join('、') || '（无）'}`,
    parameters: branchParameters,
    readOnly: true,
    risk: (args): RiskLevel => (options.repos.resolve(args.repo) === null ? 3 : 0),
    targets: (args) => [`github:${args.repo}`],
    async execute(args, ctx) {
      const repo = options.repos.resolve(args.repo);
      if (repo === null) throw new Error('repository not allowed');
      // One request, never paging: big repositories have thousands of branches (a full listing took a minute).
      // GitHub matches the keyword on the name; at most 100 come back.
      const needle = args.keyword?.trim() ?? '';
      const [owner, name] = repo.split('/');
      const stdout = await options.gh.gh(
        [
          'api', 'graphql',
          '-f', `query=${branchQuery}`,
          '-f', `owner=${owner ?? ''}`,
          '-f', `name=${name ?? ''}`,
          ...(needle === '' ? [] : ['-f', `q=${needle}`]),
        ],
        { signal: ctx.signal },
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
    },
  };
}

const prParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库，格式 owner/repo，必须在白名单内' }),
    keyword,
    state: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('closed'), Type.Literal('merged'), Type.Literal('all')], { description: '默认 all' })),
  },
  { additionalProperties: false },
);

/** Plain words only: search qualifiers (`repo:`, `org:` ...) could widen the search beyond the allowlist. */
export function sanitizeSearch(text: string | undefined): string {
  return (text ?? '')
    .split(/\s+/u)
    .filter((word) => word.length > 0 && !word.includes(':'))
    .map((word) => word.replace(/["\\]/gu, ''))
    .filter((word) => word.length > 0)
    .join(' ')
    .slice(0, 100);
}

/** `github.pr.list`: pull requests matching a keyword, with their head and base branches. */
export function githubPrCapability(options: { gh: GhCli; repos: RepoAllowlist }): Capability<typeof prParameters> {
  return {
    name: 'github.pr.list',
    description: `按关键字搜索 GitHub 仓库的 PR（只读），返回标题、状态、来源分支与目标分支。可用仓库：${options.repos.list.join('、') || '（无）'}`,
    parameters: prParameters,
    readOnly: true,
    taints: true,
    risk: (args): RiskLevel => (options.repos.resolve(args.repo) === null ? 3 : 0),
    targets: (args) => [`github:${args.repo}`],
    async execute(args, ctx) {
      const repo = options.repos.resolve(args.repo);
      if (repo === null) throw new Error('repository not allowed');
      const search = sanitizeSearch(args.keyword);
      const stdout = await options.gh.gh(
        ['pr', 'list', '--repo', repo, '--state', args.state ?? 'all', '--limit', '20',
          ...(search.length === 0 ? [] : ['--search', search]),
          '--json', 'number,title,state,headRefName,baseRefName,author,updatedAt,url'],
        { signal: ctx.signal },
      );
      const raw = JSON.parse(stdout) as unknown;
      if (!Array.isArray(raw)) throw new Error('unexpected gh output');
      const prefix = `https://github.com/${repo}/pull/`.toLowerCase();
      return raw.filter(isRecord)
        // Defence in depth: keep only PRs that really belong to the allowlisted repository.
        .filter((pr) => typeof pr.url === 'string' && pr.url.toLowerCase().startsWith(prefix))
        .map((pr) => ({
          number: pr.number,
          title: clip(pr.title, 300),
          state: pr.state,
          head: pr.headRefName,
          base: pr.baseRefName,
          author: isRecord(pr.author) ? pr.author.login : null,
          updatedAt: pr.updatedAt,
          url: pr.url,
        }));
    },
  };
}

export interface RepoSnapshot {
  repo: string;
  dir: string;
  head: string;
  /** The default branch that was cloned. */
  branch: string;
}

/**
 * Clones an allowlisted repository into `dir` on the trusted side, then
 * removes every remote so nothing in the copy points back at credentials.
 * This is not an agent capability: only the kernel's worker runtime calls it.
 */
export async function snapshotRepo(input: {
  gh: GhCli;
  repos: RepoAllowlist;
  repo: string;
  dir: string;
  signal?: AbortSignal;
}): Promise<RepoSnapshot> {
  const repo = input.repos.resolve(input.repo);
  if (repo === null) throw new Error('repository not allowed');
  await mkdir(input.dir, { recursive: true, mode: 0o700 });
  if ((await readdir(input.dir)).length > 0) throw new Error('snapshot directory must be empty');
  try {
    await input.gh.gh(['repo', 'clone', repo, input.dir, '--no-upstream', '--', '--depth', '50', '--single-branch', '--no-tags'], {
      timeoutMs: 5 * 60_000,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (error) {
    // Say so when the repository is not there for this account (often a wrong organization name),
    // so the brain does not hand the same name to another worker.
    const exists = await input.gh.gh(['api', `repos/${repo}`, '--jq', '.full_name'], input.signal === undefined ? {} : { signal: input.signal })
      .then(() => true, () => false);
    if (!exists) throw new Error(`仓库 ${repo} 不存在，或当前 GitHub 账号无权访问（检查组织名和仓库名是否写对）`);
    throw error;
  }
  const remotes = (await input.gh.git(input.dir, ['remote'], input.signal)).split('\n').map((line) => line.trim()).filter(Boolean);
  for (const remote of remotes) await input.gh.git(input.dir, ['remote', 'remove', remote], input.signal);
  // Read before any worker touches the clone, so this git never sees worker-written config.
  const head = (await input.gh.git(input.dir, ['rev-parse', 'HEAD'], input.signal)).trim();
  const branch = (await input.gh.git(input.dir, ['rev-parse', '--abbrev-ref', 'HEAD'], input.signal)).trim();
  return { repo, dir: input.dir, head, branch };
}

/**
 * Owner-trusted runs: copies the committed history of the owner's local
 * checkout into `dir` on the trusted side. Local branches land in local/*, the
 * checkout's remote branches in origin/* (as of the owner's last fetch). The
 * working files, .git/config (remote URLs, credential helpers) and hooks of the
 * source are never copied, and the copy has no remotes.
 */
export async function localRepoSnapshot(input: {
  gh: GhCli;
  repos: RepoAllowlist;
  repo: string;
  source: string;
  dir: string;
  signal?: AbortSignal;
}): Promise<RepoSnapshot> {
  const repo = input.repos.resolve(input.repo);
  if (repo === null) throw new Error('repository not allowed');
  if (!input.source.startsWith('/')) throw new Error('local repository path must be absolute');
  await mkdir(input.dir, { recursive: true, mode: 0o700 });
  if ((await readdir(input.dir)).length > 0) throw new Error('snapshot directory must be empty');
  const git = async (cwd: string, args: string[], timeoutMs?: number) => (await input.gh.git(cwd, args, input.signal, timeoutMs)).trim();
  await git(input.dir, ['init', '-q']);
  await git(input.dir, ['fetch', '--quiet', '--no-tags', input.source, '+refs/heads/*:refs/remotes/local/*', '+refs/remotes/origin/*:refs/remotes/origin/*'], 10 * 60_000);
  // The upstream default branch if the checkout knows it, else whatever the owner has checked out.
  const upstream = await git(input.source, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).catch(() => '');
  const base = upstream.startsWith('origin/') ? upstream : `local/${await git(input.source, ['rev-parse', '--abbrev-ref', 'HEAD'])}`;
  const branch = base.slice(base.indexOf('/') + 1);
  await git(input.dir, ['checkout', '-q', '-B', branch, `refs/remotes/${base}`]);
  const head = await git(input.dir, ['rev-parse', 'HEAD']);
  return { repo, dir: input.dir, head, branch };
}

export { githubDraftPrCapability, githubPrReadyCapability, normalizeBranchName } from './pr.ts';
export type { ChangeSource } from './pr.ts';
export { GhWatch } from './watch.ts';
export { GitHubForge } from './forge.ts';
export type { GitHubForgeOptions } from './forge.ts';
