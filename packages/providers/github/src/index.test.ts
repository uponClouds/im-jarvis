import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CapabilityContext } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { GhCli } from './gh.ts';
import type { GhExec } from './gh.ts';
import { githubBranchesCapability, githubIssueCapability, githubPrCapability, localRepoSnapshot, RepoAllowlist, sanitizeSearch, snapshotRepo } from './index.ts';

const ctx: CapabilityContext = { taskId: 't1', conversationId: 'oc_test_dm', caller: 'worker', signal: new AbortController().signal };

function fakeGh(respond: (file: string, args: readonly string[]) => { stdout?: string; ok?: boolean } = () => ({})) {
  const calls: { file: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const exec: GhExec = async (file, args, options) => {
    calls.push({ file, args: [...args], env: options.env });
    const result = respond(file, args);
    return { stdout: result.stdout ?? '', ok: result.ok ?? true };
  };
  return { calls, gh: new GhCli({ exec, env: { HOME: '/h', PATH: '/bin', GITHUB_TOKEN: 'x', DEEPSEEK_API_KEY: 'y' } }) };
}

describe('RepoAllowlist', () => {
  it('matches case-insensitively and rejects malformed names', () => {
    const repos = new RepoAllowlist(['Example/App']);
    expect(repos.resolve('example/app')).toBe('Example/App');
    expect(repos.resolve('example/other')).toBeNull();
    expect(repos.resolve('example/app; rm -rf /')).toBeNull();
    expect(() => new RepoAllowlist(['not a repo'])).toThrow();
  });

  it('allows every repository of an organization written as owner/*', () => {
    const repos = new RepoAllowlist(['example-org/*']);
    expect(repos.resolve('Example-Org/voice-service')).toBe('Example-Org/voice-service');
    expect(repos.resolve('other/voice-service')).toBeNull();
    expect(repos.list).toEqual(['example-org/*']);
    expect(() => new RepoAllowlist(['*/*'])).toThrow();
  });
});

describe('github.issue.read', () => {
  it('is L0 inside the allowlist and L3 outside', () => {
    const { gh } = fakeGh();
    const capability = githubIssueCapability({ gh, repos: new RepoAllowlist(['example/app']) });
    expect(capability.risk({ repo: 'example/app', number: 1 }, ctx)).toBe(0);
    expect(capability.risk({ repo: 'someone/else', number: 1 }, ctx)).toBe(3);
  });

  it('reads through gh with an allowlisted environment and bounds the result', async () => {
    const { gh, calls } = fakeGh(() => ({
      stdout: JSON.stringify({ number: 7, title: 'crash', body: 'x'.repeat(9_000), state: 'OPEN', url: 'https://example.invalid/7', author: { login: 'a' }, labels: [{ name: 'bug' }], comments: [{ author: { login: 'b' }, body: 'same here' }] }),
    }));
    const capability = githubIssueCapability({ gh, repos: new RepoAllowlist(['example/app']) });
    const result = await capability.execute({ repo: 'Example/App', number: 7 }, ctx) as Record<string, unknown>;
    expect(calls[0]?.args).toEqual(['issue', 'view', '7', '--repo', 'example/app', '--json', 'number,title,body,state,author,labels,comments,url']);
    expect(calls[0]?.env).toEqual({ GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0', HOME: '/h', PATH: '/bin' });
    expect(String(result.body).endsWith('…[截断]')).toBe(true);
    expect(result.labels).toEqual(['bug']);
  });
});

describe('github.branches.list', () => {
  it('asks GitHub for at most 100 matching branches in one request (no paging through them all)', async () => {
    const response = (nodes: { name: string; oid: string }[], totalCount: number) => ({
      stdout: JSON.stringify({ data: { repository: { refs: { totalCount, nodes: nodes.map((n) => ({ name: n.name, target: { oid: n.oid } })) } } } }),
    });
    const { gh, calls } = fakeGh(() => response([
      { name: 'fix/AgentAPI-timeout', oid: 'cccccccccccccccc' },
      // Whatever GitHub's own matching lets through, the keyword still has to be in the name.
      { name: 'feat/agent-api', oid: 'bbbbbbbbbbbbbbbb' },
    ], 2));
    const capability = githubBranchesCapability({ gh, repos: new RepoAllowlist(['example/app']) });
    const result = await capability.execute({ repo: 'example/app', keyword: 'agentapi' }, ctx);
    const args = calls[0]?.args ?? [];
    expect(args.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(args).not.toContain('--paginate');
    expect(args).toEqual(expect.arrayContaining(['-f', 'owner=example', '-f', 'name=app', '-f', 'q=agentapi']));
    expect(args.join(' ')).toMatch(/first: ?100/u);
    expect(result).toEqual({ matched: 1, branches: [{ name: 'fix/AgentAPI-timeout', sha: 'cccccccccccc' }] });

    const all = fakeGh(() => response([{ name: 'main', oid: 'aaaaaaaaaaaaaaaa' }], 3200));
    const listed = await githubBranchesCapability({ gh: all.gh, repos: new RepoAllowlist(['example/app']) }).execute({ repo: 'example/app' }, ctx);
    expect(all.calls[0]?.args.some((arg) => arg.startsWith('q='))).toBe(false);
    expect(listed).toEqual({ total: 3200, shown: 1, note: '分支太多，只列出其中 100 个；找具体分支请带关键字', branches: [{ name: 'main', sha: 'aaaaaaaaaaaa' }] });
    expect(capability.risk({ repo: 'other/repo' }, ctx)).toBe(3);
  });
});

describe('github.pr.list', () => {
  it('searches PRs with plain keywords only and keeps results from the allowlisted repo', async () => {
    const { gh, calls } = fakeGh(() => ({
      stdout: JSON.stringify([
        { number: 12, title: 'AgentAPI v2', state: 'OPEN', headRefName: 'feat/agent-api', baseRefName: 'test', author: { login: 'a' }, updatedAt: '2026-11-01T00:00:00Z', url: 'https://github.com/example/app/pull/12' },
        { number: 99, title: 'elsewhere', state: 'OPEN', headRefName: 'x', baseRefName: 'main', author: null, updatedAt: '', url: 'https://github.com/other/secret/pull/99' },
      ]),
    }));
    const capability = githubPrCapability({ gh, repos: new RepoAllowlist(['example/app']) });
    const result = await capability.execute({ repo: 'example/app', keyword: 'AgentAPI repo:other/secret org:other' }, ctx) as { number: number; head: string; base: string }[];
    expect(calls[0]?.args).toContain('--search');
    expect(calls[0]?.args[calls[0].args.indexOf('--search') + 1]).toBe('AgentAPI');
    expect(result.map((pr) => [pr.number, pr.head, pr.base])).toEqual([[12, 'feat/agent-api', 'test']]);
  });

  it('strips search qualifiers and quotes', () => {
    expect(sanitizeSearch('  login "fix" is:merged author:x  ')).toBe('login fix');
    expect(sanitizeSearch(undefined)).toBe('');
  });
});

describe('snapshotRepo', () => {
  it('clones shallowly, strips remotes and reports HEAD', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'jarvis-gh-')), 'repo');
    try {
      const { gh, calls } = fakeGh((file, args) => {
        if (file === 'git' && args.includes('remote') && args.length === 3) return { stdout: 'origin\nupstream\n' };
        if (file === 'git' && args.includes('--abbrev-ref')) return { stdout: 'main\n' };
        if (file === 'git' && args.includes('rev-parse')) return { stdout: 'abc123\n' };
        return {};
      });
      const snapshot = await snapshotRepo({ gh, repos: new RepoAllowlist(['example/app']), repo: 'example/app', dir });
      expect(snapshot).toEqual({ repo: 'example/app', dir, head: 'abc123', branch: 'main' });
      expect(calls[0]?.args).toEqual(['repo', 'clone', 'example/app', dir, '--no-upstream', '--', '--depth', '50', '--single-branch', '--no-tags']);
      expect(calls.filter((c) => c.args.includes('remove')).map((c) => c.args.at(-1))).toEqual(['origin', 'upstream']);
    } finally {
      rmSync(join(dir, '..'), { recursive: true, force: true });
    }
  });

  it('says a repository does not exist or is not accessible when the clone fails on that', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-gh-'));
    try {
      const missing = fakeGh((file, args) => (file === 'gh' && (args[0] === 'repo' || args[0] === 'api') ? { ok: false } : {}));
      await expect(snapshotRepo({ gh: missing.gh, repos: new RepoAllowlist(['example/*']), repo: 'example/app', dir: join(root, 'a') }))
        .rejects.toThrow('仓库 example/app 不存在，或当前 GitHub 账号无权访问（检查组织名和仓库名是否写对）');
      expect(missing.calls.at(-1)?.args).toEqual(['api', 'repos/example/app', '--jq', '.full_name']);
      const flaky = fakeGh((file, args) => (file === 'gh' && args[0] === 'repo' ? { ok: false } : { stdout: 'example/app\n' }));
      await expect(snapshotRepo({ gh: flaky.gh, repos: new RepoAllowlist(['example/*']), repo: 'example/app', dir: join(root, 'b') })).rejects.toThrow('gh repo clone failed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses repositories outside the allowlist and non-empty targets', async () => {
    const { gh, calls } = fakeGh();
    await expect(snapshotRepo({ gh, repos: new RepoAllowlist(['example/app']), repo: 'other/repo', dir: '/nonexistent' })).rejects.toThrow(/not allowed/);
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-gh-'));
    writeFileSync(join(dir, 'x'), '');
    try {
      await expect(snapshotRepo({ gh, repos: new RepoAllowlist(['example/app']), repo: 'example/app', dir })).rejects.toThrow(/empty/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(calls).toEqual([]);
  });
});

describe('localRepoSnapshot', () => {
  it('clones committed history and branches of a local checkout, without its files, config or remotes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-local-repo-'));
    try {
      const source = join(root, 'source');
      const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
      execFileSync('git', ['init', '-q', '-b', 'main', source]);
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
      git('branch', 'feature');
      const head = git('rev-parse', 'HEAD');
      git('update-ref', 'refs/remotes/origin/main', head);
      git('update-ref', 'refs/remotes/origin/pr-7', head);
      git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      git('remote', 'add', 'origin', 'https://github.example/synthetic-credential-path/example/app.git');
      writeFileSync(join(source, '.env'), 'SECRET=synthetic');

      const dir = join(root, 'snapshot');
      const result = await localRepoSnapshot({ gh: new GhCli(), repos: new RepoAllowlist(['example/app']), repo: 'example/app', source, dir });
      expect(result).toEqual({ repo: 'example/app', dir, head, branch: 'main' });
      const refs = execFileSync('git', ['-C', dir, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim().split('\n').sort();
      expect(refs).toEqual(expect.arrayContaining(['refs/heads/main', 'refs/remotes/local/feature', 'refs/remotes/local/main', 'refs/remotes/origin/main', 'refs/remotes/origin/pr-7']));
      expect(execFileSync('git', ['-C', dir, 'remote'], { encoding: 'utf8' }).trim()).toBe('');
      expect(readFileSync(join(dir, '.git', 'config'), 'utf8')).not.toContain('synthetic-credential-path');
      expect(existsSync(join(dir, '.env'))).toBe(false);
      await expect(localRepoSnapshot({ gh: new GhCli(), repos: new RepoAllowlist(['example/app']), repo: 'example/other', source, dir: join(root, 'x') })).rejects.toThrow(/not allowed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

