import { hashOf } from '@im-jarvis/kernel';
import type { CapabilityContext, ProposedChange } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { GhCli } from './gh.ts';
import type { GhExec } from './gh.ts';
import { RepoAllowlist } from './index.ts';
import { githubDraftPrCapability, githubPrReadyCapability, normalizeBranchName } from './pr.ts';

const ctx: CapabilityContext = { taskId: 't1', conversationId: 'oc_test_dm', caller: 'kernel', signal: new AbortController().signal };

describe('normalizeBranchName', () => {
  it.each([
    ['fix/agent-runtime-bug', '', 'fix/agent-runtime-bug'],
    ['Fix/Agent Runtime Bug', '', 'fix/agent-runtime-bug'],
    ['feature/login', '', 'feat/login'],
    ['hotfix/Token expiry', '', 'fix/token-expiry'],
    ['main', 'Fix login null pointer', 'fix/main'],
    ['', 'Fix login null pointer', 'fix/fix-login-null-pointer'],
    ['', '修复登录空指针', 'fix/update'],
    ['refactor/x_y', '', 'refactor/x-y'],
  ])('%s → %s', (proposed, title, expected) => {
    expect(normalizeBranchName(proposed, title)).toBe(expected);
  });

  it('never yields a default-branch name', () => {
    for (const name of ['main', 'master', 'develop', 'HEAD']) expect(normalizeBranchName(name, '')).toMatch(/^fix\//u);
  });
});

const baseChange: ProposedChange = {
  repo: 'example/app', baseBranch: 'main', baseSha: 'a'.repeat(40), branch: 'fix/login-null-check', title: 'Fix login null check', body: '修复',
  files: [
    { path: 'src/login.ts', mode: '100644', content: Buffer.from('ok').toString('base64') },
    { path: 'src/old.ts', mode: '100644', content: null },
  ],
  flags: [],
};

function setup(change: ProposedChange, options: { autoDraft?: string[]; existing?: string[] } = {}) {
  const calls: { args: string[]; input?: string }[] = [];
  const exec: GhExec = async (_file, args, opts) => {
    calls.push({ args: [...args], ...(opts.input === undefined ? {} : { input: opts.input }) });
    const path = args[3] ?? '';
    if (path.endsWith('/git/blobs')) return { stdout: '{"sha":"blob1"}', ok: true };
    if (path.includes('/git/commits/')) return { stdout: '{"tree":{"sha":"basetree"}}', ok: true };
    if (path.endsWith('/git/trees')) return { stdout: '{"sha":"tree1"}', ok: true };
    if (path.endsWith('/git/commits')) return { stdout: '{"sha":"commit1"}', ok: true };
    if (path.includes('/git/ref/heads/')) return (options.existing ?? []).some((name) => path.endsWith(`/heads/${name}`)) ? { stdout: '{}', ok: true } : { stdout: '', ok: false };
    if (path.endsWith('/git/refs')) return { stdout: '{"ref":"x"}', ok: true };
    if (path.endsWith('/pulls')) return { stdout: '{"number":12,"html_url":"https://example.invalid/pull/12"}', ok: true };
    return { stdout: '{}', ok: true };
  };
  const gh = new GhCli({ exec, env: {} });
  const contentHash = hashOf(change);
  const capability = githubDraftPrCapability({
    gh,
    repos: new RepoAllowlist(['example/app']),
    changes: (id) => (id === 'c1' ? { contentHash, change } : null),
    autoDraftRepos: options.autoDraft ?? [],
  });
  return { capability, calls, args: { change_id: 'c1', content_hash: contentHash } };
}

describe('github.draft_pr.create', () => {
  it('is L2 by default, L1 for auto-draft repos, L2 again when review flags are present, L3 for secrets', () => {
    expect(setup(baseChange).capability.risk(setup(baseChange).args, ctx)).toBe(2);
    const auto = setup(baseChange, { autoDraft: ['Example/App'] });
    expect(auto.capability.risk(auto.args, ctx)).toBe(1);
    const flagged = setup({ ...baseChange, flags: ['ci_config'] }, { autoDraft: ['example/app'] });
    expect(flagged.capability.risk(flagged.args, ctx)).toBe(2);
    const secret = setup({ ...baseChange, flags: ['secret'] }, { autoDraft: ['example/app'] });
    expect(secret.capability.risk(secret.args, ctx)).toBe(3);
    const outside = setup({ ...baseChange, repo: 'other/repo' });
    expect(outside.capability.risk(outside.args, ctx)).toBe(3);
  });

  it('refuses when the stored change does not match the bound hash', () => {
    const t = setup(baseChange);
    expect(t.capability.risk({ ...t.args, content_hash: 'f'.repeat(64) }, ctx)).toBe(3);
    expect(t.capability.risk({ ...t.args, change_id: 'other' }, ctx)).toBe(3);
  });

  it('describes branch, base, files and flags for the approval card', () => {
    const t = setup({ ...baseChange, flags: ['lockfile'] });
    const text = t.capability.describe?.(t.args) ?? '';
    expect(text).toContain('fix/login-null-check');
    expect(text).toContain('main@aaaaaaa');
    expect(text).toContain('⚠ 改动了依赖锁文件');
    expect(text).toContain('删除 src/old.ts');
  });

  it('builds the commit through the Git Data API and opens a draft PR on a free branch', async () => {
    const t = setup(baseChange, { existing: ['fix/login-null-check'] });
    const result = await t.capability.execute(t.args, ctx);
    expect(result).toEqual({ number: 12, url: 'https://example.invalid/pull/12', branch: 'fix/login-null-check-2' });
    const posts = t.calls.filter((call) => call.args[2] === 'POST').map((call) => call.args[3]);
    expect(posts).toEqual(['repos/example/app/git/blobs', 'repos/example/app/git/trees', 'repos/example/app/git/commits', 'repos/example/app/git/refs', 'repos/example/app/pulls']);
    const tree = JSON.parse(t.calls.find((call) => call.args[3]?.endsWith('/git/trees'))?.input ?? '{}') as { base_tree: string; tree: unknown[] };
    expect(tree).toEqual({ base_tree: 'basetree', tree: [
      { path: 'src/login.ts', mode: '100644', type: 'blob', sha: 'blob1' },
      { path: 'src/old.ts', mode: '100644', type: 'blob', sha: null },
    ] });
    const pr = JSON.parse(t.calls.find((call) => call.args[3]?.endsWith('/pulls'))?.input ?? '{}') as Record<string, unknown>;
    expect(pr).toMatchObject({ head: 'fix/login-null-check-2', base: 'main', draft: true });
    expect(t.calls.every((call) => !call.args.includes('push'))).toBe(true);
  });
});

describe('github.pr.ready', () => {
  it('is always L2 inside the allowlist and runs gh pr ready', async () => {
    const calls: string[][] = [];
    const gh = new GhCli({ exec: async (_f, args) => { calls.push([...args]); return { stdout: '', ok: true }; }, env: {} });
    const capability = githubPrReadyCapability({ gh, repos: new RepoAllowlist(['example/app']) });
    expect(capability.risk({ repo: 'example/app', number: 3 }, ctx)).toBe(2);
    expect(capability.risk({ repo: 'other/x', number: 3 }, ctx)).toBe(3);
    expect(capability.describe?.({ repo: 'example/app', number: 3 })).toContain('#3');
    expect(await capability.execute({ repo: 'example/app', number: 3 }, ctx)).toEqual({ number: 3, ready: true });
    expect(calls[0]).toEqual(['pr', 'ready', '3', '--repo', 'example/app']);
  });
});
