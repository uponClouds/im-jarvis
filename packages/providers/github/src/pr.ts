import { hashOf } from '@im-jarvis/kernel';
import type { Capability, ProposedChange, RiskLevel } from '@im-jarvis/kernel';
import { Type } from 'typebox';
import type { GhCli } from './gh.ts';
import type { RepoAllowlist } from './index.ts';

const prefixes = ['fix', 'feat', 'refactor', 'chore', 'docs', 'test', 'perf'] as const;
const aliases: Record<string, string> = { feature: 'feat', bugfix: 'fix', hotfix: 'fix', bug: 'fix', doc: 'docs', tests: 'test' };
const branchPattern = new RegExp(`^(${prefixes.join('|')})/[a-z0-9]+(?:-[a-z0-9]+)*$`, 'u');

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').split('-').filter(Boolean).slice(0, 6).join('-').slice(0, 50).replace(/-+$/u, '');
}

/**
 * A meaningful branch name such as `fix/agent-runtime-bug`: the worker's
 * proposal if it fits `<type>/<kebab-case>`, else one derived from the title.
 * The mandatory prefix means it can never be `main` or another default branch.
 */
export function normalizeBranchName(proposed: string, title: string): string {
  const candidate = proposed.trim().toLowerCase();
  if (branchPattern.test(candidate) && candidate.length <= 60) return candidate;
  const [rawType = '', ...rest] = candidate.split('/');
  const type = aliases[rawType] ?? rawType;
  const prefix = prefixes.includes(type as (typeof prefixes)[number]) ? type : 'fix';
  const name = slug(rest.join('-')) || slug(candidate) || slug(title) || 'update';
  return `${prefix}/${name}`;
}

export type ChangeSource = (changeId: string) => { contentHash: string; change: ProposedChange } | null;

const draftParameters = Type.Object(
  {
    change_id: Type.String({ minLength: 1, maxLength: 64 }),
    content_hash: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  },
  { additionalProperties: false },
);

const reviewFlags: Record<string, string> = {
  ci_config: '改动了 CI / workflow 配置',
  lockfile: '改动了依赖锁文件',
  dependency_manifest: '改动了依赖声明',
  unreported_files: '包含助手未申报的改动文件',
};

/**
 * `github.draft_pr.create`: commits a stored change to a new branch through the
 * Git Data API and opens a Draft PR. Nothing runs `git` on worker-written
 * files. L1 only for repositories the owner marked safe for automatic drafts
 * and changes without review flags; otherwise L2.
 */
export function githubDraftPrCapability(options: {
  gh: GhCli;
  repos: RepoAllowlist;
  changes: ChangeSource;
  autoDraftRepos: readonly string[];
}): Capability<typeof draftParameters> {
  const load = (args: { change_id: string; content_hash: string }) => {
    const stored = options.changes(args.change_id);
    if (stored === null || stored.contentHash !== args.content_hash || hashOf(stored.change) !== args.content_hash) return null;
    return stored.change;
  };
  const autoDraft = new Set(options.autoDraftRepos.map((repo) => repo.toLowerCase()));
  return {
    name: 'github.draft_pr.create',
    description: '把助手提交的修改推到一个新分支并开 Draft PR（仅限白名单仓库）。',
    parameters: draftParameters,
    risk(args): RiskLevel {
      const change = load(args);
      if (change === null || options.repos.resolve(change.repo) === null || change.flags.includes('secret')) return 3;
      if (change.files.length === 0) return 3;
      if (change.flags.some((flag) => flag in reviewFlags)) return 2;
      return autoDraft.has(change.repo.toLowerCase()) ? 1 : 2;
    },
    targets(args) {
      const change = load(args);
      return change === null ? ['change:unknown'] : [`github:${change.repo}`, `branch:${normalizeBranchName(change.branch, change.title)}`];
    },
    describe(args) {
      const change = load(args);
      if (change === null) return '未知的修改';
      const files = change.files.slice(0, 20).map((file) => `${file.content === null ? '删除' : '修改'} ${file.path}`);
      const more = change.files.length > 20 ? [`…另有 ${change.files.length - 20} 个文件`] : [];
      const flags = change.flags.filter((flag) => flag in reviewFlags).map((flag) => `⚠ ${reviewFlags[flag]}`);
      return [
        `在 ${change.repo} 新建分支 ${normalizeBranchName(change.branch, change.title)}（基于 ${change.baseBranch}@${change.baseSha.slice(0, 7)}），开 Draft PR「${change.title}」`,
        ...flags,
        ...files,
        ...more,
      ].join('\n');
    },
    async execute(args, ctx) {
      const change = load(args);
      if (change === null) throw new Error('change not found or modified');
      const repo = options.repos.resolve(change.repo);
      if (repo === null) throw new Error('repository not allowed');
      const gh = options.gh;
      const tree: Record<string, unknown>[] = [];
      for (const file of change.files) {
        if (file.content === null) {
          tree.push({ path: file.path, mode: file.mode, type: 'blob', sha: null });
          continue;
        }
        const blob = await gh.api('POST', `repos/${repo}/git/blobs`, { content: file.content, encoding: 'base64' }, ctx.signal);
        tree.push({ path: file.path, mode: file.mode, type: 'blob', sha: blob.sha });
      }
      const base = await gh.api('GET', `repos/${repo}/git/commits/${change.baseSha}`, undefined, ctx.signal);
      const baseTree = typeof base.tree === 'object' && base.tree !== null ? (base.tree as Record<string, unknown>).sha : undefined;
      if (typeof baseTree !== 'string') throw new Error('base commit not found');
      const newTree = await gh.api('POST', `repos/${repo}/git/trees`, { base_tree: baseTree, tree }, ctx.signal);
      const commit = await gh.api('POST', `repos/${repo}/git/commits`, {
        message: `${change.title}\n\n由 Jarvis 委派的助手生成，请人工审查。`,
        tree: newTree.sha,
        parents: [change.baseSha],
      }, ctx.signal);
      const wanted = normalizeBranchName(change.branch, change.title);
      let branch = '';
      for (let attempt = 1; attempt <= 10 && branch === ''; attempt += 1) {
        const name = attempt === 1 ? wanted : `${wanted}-${attempt}`;
        const exists = await gh.api('GET', `repos/${repo}/git/ref/heads/${name}`, undefined, ctx.signal).then(() => true, () => false);
        if (!exists) branch = name;
      }
      if (branch === '') throw new Error('no free branch name');
      await gh.api('POST', `repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha }, ctx.signal);
      const pr = await gh.api('POST', `repos/${repo}/pulls`, {
        title: change.title,
        head: branch,
        base: change.baseBranch,
        body: `${change.body}\n\n---\n由 Jarvis 委派的助手生成的 Draft PR，请审查后再转为 Ready。`,
        draft: true,
      }, ctx.signal);
      return { number: pr.number, url: pr.html_url, branch };
    },
  };
}

const readyParameters = Type.Object(
  {
    repo: Type.String({ description: '仓库，格式 owner/repo，必须在白名单内' }),
    number: Type.Integer({ minimum: 1, description: 'PR 编号' }),
  },
  { additionalProperties: false },
);

/** `github.pr.ready`: Draft PR → Ready for review. Always L2 (owner approval). */
export function githubPrReadyCapability(options: { gh: GhCli; repos: RepoAllowlist }): Capability<typeof readyParameters> {
  return {
    name: 'github.pr.ready',
    description: '把 Draft PR 转为 Ready for review（需要主人审批）。',
    parameters: readyParameters,
    risk: (args): RiskLevel => (options.repos.resolve(args.repo) === null ? 3 : 2),
    targets: (args) => [`github:${args.repo}#${args.number}`],
    describe: (args) => `把 ${args.repo} 的 Draft PR #${args.number} 转为 Ready for review`,
    async execute(args, ctx) {
      const repo = options.repos.resolve(args.repo);
      if (repo === null) throw new Error('repository not allowed');
      await options.gh.gh(['pr', 'ready', String(args.number), '--repo', repo], { signal: ctx.signal });
      return { number: args.number, ready: true };
    },
  };
}
