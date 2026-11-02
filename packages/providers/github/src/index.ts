import { mkdir, readdir } from 'node:fs/promises';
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
    for (const repo of repos) if (!repoPattern.test(repo)) throw new Error(`invalid repository "${repo}"`);
    this.#repos = new Map(repos.map((repo) => [repo.toLowerCase(), repo]));
  }

  get list(): string[] {
    return [...this.#repos.values()];
  }

  /** Canonical spelling if allowed, else null. */
  resolve(repo: string): string | null {
    return repoPattern.test(repo) ? this.#repos.get(repo.toLowerCase()) ?? null : null;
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

export interface RepoSnapshot {
  repo: string;
  dir: string;
  head: string;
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
  await input.gh.gh(['repo', 'clone', repo, input.dir, '--no-upstream', '--', '--depth', '50', '--single-branch', '--no-tags'], {
    timeoutMs: 5 * 60_000,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  const remotes = (await input.gh.git(input.dir, ['remote'], input.signal)).split('\n').map((line) => line.trim()).filter(Boolean);
  for (const remote of remotes) await input.gh.git(input.dir, ['remote', 'remove', remote], input.signal);
  const head = (await input.gh.git(input.dir, ['rev-parse', 'HEAD'], input.signal)).trim();
  return { repo, dir: input.dir, head };
}
