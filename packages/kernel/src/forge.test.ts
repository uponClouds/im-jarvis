import { describe, expect, it, vi } from 'vitest';
import { hashOf } from './canonical.ts';
import {
  changeEventKinds,
  changeEvents,
  forgeCapabilities,
  forgeKey,
  githubWatchToForge,
  isValidRepoName,
  isValidRepoPattern,
  matchRepo,
  parseForgeKey,
  parseScopedRepo,
  RoutedForge,
} from './forge.ts';
import type { ChangeState, ForgeNotice, ForgePlugin } from './forge.ts';
import type { CapabilityContext, ProposedChange } from './types.ts';
import { CapabilityUserError } from './types.ts';

function fakePlugin(overrides: Partial<ForgePlugin> & { id: string; repos: readonly string[] }): ForgePlugin {
  const host = overrides.host ?? (overrides.kind === 'gitlab' ? 'gitlab.example.internal' : 'github.com');
  const kind = overrides.kind ?? 'github';
  return {
    kind,
    label: overrides.label ?? (kind === 'gitlab' ? 'GitLab' : 'GitHub'),
    host,
    autoDraftRepos: [],
    allowMergeRepos: [],
    matchRepo: (repo) => matchRepo(overrides.repos, repo),
    extractChangeLinks: (text) => {
      const escaped = host.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      const segment = kind === 'gitlab' ? '/-/merge_requests/' : '/pull/';
      const re = new RegExp(`${escaped}/([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+){1,9})${segment}([1-9][0-9]{0,9})`, 'gu');
      const out: { repo: string; number: number }[] = [];
      for (const m of text.matchAll(re)) {
        const matched = matchRepo(overrides.repos, m[1] ?? '');
        if (matched !== null) out.push({ repo: matched, number: Number(m[2]) });
      }
      return out;
    },
    changeUrl: (repo, number) => kind === 'gitlab' ? `https://${host}/${repo}/-/merge_requests/${number}` : `https://${host}/${repo}/pull/${number}`,
    issueUrl: (repo, number) => kind === 'gitlab' ? `https://${host}/${repo}/-/issues/${number}` : `https://${host}/${repo}/issues/${number}`,
    notifications: async () => [],
    change: async () => null,
    checks: async () => [],
    readIssue: async (repo, number) => ({ number, title: `Issue ${number}`, state: 'OPEN', url: `https://${host}/${repo}/issues/${number}`, author: 'alice', labels: [], body: 'desc', comments: [] }),
    listBranches: async () => ({ total: 1, shown: 1, branches: [{ name: 'main', sha: '1234567890ab' }] }),
    listChanges: async () => [],
    createDraftChange: async () => ({ number: 10, url: `https://${host}/org/app/pull/10`, branch: 'fix/demo', headSha: 'abcdef1234567890' }),
    markChangeReady: async (_repo, number) => ({ number, ready: true }),
    mergeChange: async ({ number, headSha }) => ({ number, merged: true, sha: headSha }),
    snapshotRepo: async ({ repo, dir }) => ({ repo, dir, head: 'abcdef1', branch: 'main' }),
    ...overrides,
  };
}

const dummyCtx: CapabilityContext = {
  taskId: 't1',
  conversationId: 'c1',
  caller: 'brain',
  signal: new AbortController().signal,
};

describe('repo path validation and multi-segment matching', () => {
  it('accepts 2-segment and nested subgroup repo names and rejects traversal', () => {
    expect(isValidRepoName('my-org/web-app')).toBe(true);
    expect(isValidRepoName('group/platform/payments/api')).toBe(true);
    expect(isValidRepoName('single')).toBe(false);
    expect(isValidRepoName('group/../secret')).toBe(false);
    expect(isValidRepoName('./repo')).toBe(false);
    expect(isValidRepoName('a/b/c/d/e/f/g/h/i/j/k')).toBe(false);
  });

  it('validates single-level (*) and recursive (**) wildcard patterns', () => {
    expect(isValidRepoPattern('my-org/*')).toBe(true);
    expect(isValidRepoPattern('group/sub/*')).toBe(true);
    expect(isValidRepoPattern('group/**')).toBe(true);
    expect(isValidRepoPattern('*/repo')).toBe(false);
    expect(isValidRepoPattern('**')).toBe(false);
  });

  it('matches exact, single-level *, and recursive ** patterns cleanly', () => {
    const patterns = ['My-Org/Web-App', 'team/*', 'corp/platform/**'];
    expect(matchRepo(patterns, 'my-org/web-app')).toBe('My-Org/Web-App');
    expect(matchRepo(patterns, 'team/api')).toBe('team/api');
    expect(matchRepo(patterns, 'team/nested/api')).toBeNull();
    expect(matchRepo(patterns, 'corp/platform/api')).toBe('corp/platform/api');
    expect(matchRepo(patterns, 'corp/platform/payments/billing')).toBe('corp/platform/payments/billing');
    expect(matchRepo(patterns, 'corp/other/api')).toBeNull();
  });

  it('parses optional forgeId:repo scoped specifiers', () => {
    expect(parseScopedRepo('my-org/app')).toEqual({ forgeId: null, repo: 'my-org/app' });
    expect(parseScopedRepo('gitlab:group/sub/app')).toEqual({ forgeId: 'gitlab', repo: 'group/sub/app' });
  });
});

describe('forge keys', () => {
  it('keeps github:<repo>#<num> backwards-compatible and formats other forges with forge:<id>:', () => {
    expect(forgeKey('my-org/app', 42)).toBe('github:my-org/app#42');
    expect(forgeKey('my-org/app', 42, 'github')).toBe('github:my-org/app#42');
    expect(forgeKey('group/sub/api', 17, 'gitlab')).toBe('forge:gitlab:group/sub/api#17');

    expect(parseForgeKey('github:my-org/app#42')).toEqual({ forgeId: 'github', repo: 'my-org/app', number: 42 });
    expect(parseForgeKey('forge:gitlab:group/sub/api#17')).toEqual({ forgeId: 'gitlab', repo: 'group/sub/api', number: 17 });
    expect(parseForgeKey('lark:oc_123#om_456')).toBeNull();
    expect(parseForgeKey('forge:gitlab:../bad#1')).toBeNull();
  });
});

describe('RoutedForge', () => {
  it('resolves unique repos, detects cross-forge ambiguity, and honors forgeId:repo prefix', () => {
    const gh = fakePlugin({ id: 'github', kind: 'github', repos: ['my-org/app', 'my-org/shared'] });
    const gl = fakePlugin({ id: 'gitlab', kind: 'gitlab', repos: ['group/sub/api', 'my-org/shared'] });
    const routed = new RoutedForge([gh, gl]);

    const r1 = routed.resolveRepo('group/sub/api');
    expect(r1.status).toBe('ok');
    if (r1.status === 'ok') {
      expect(r1.forge.id).toBe('gitlab');
      expect(r1.repo).toBe('group/sub/api');
    }

    const r2 = routed.resolveRepo('my-org/shared');
    expect(r2.status).toBe('ambiguous');
    if (r2.status === 'ambiguous') expect(r2.matches.map((m) => m.forge.id)).toEqual(['github', 'gitlab']);

    const r3 = routed.resolveRepo('gitlab:my-org/shared');
    expect(r3.status).toBe('ok');
    if (r3.status === 'ok') expect(r3.forge.id).toBe('gitlab');

    expect(routed.resolveRepo('other/repo').status).toBe('not_found');
  });

  it('extracts links across multiple forges and isolates notification failures', async () => {
    const errors: string[] = [];
    const notice: ForgeNotice = {
      forgeId: 'gitlab',
      id: 'todo-1',
      repo: 'group/sub/api',
      number: 9,
      kind: 'change',
      reason: 'review_requested',
      title: 'Fix timeout',
      url: 'https://gitlab.example.internal/group/sub/api/-/merge_requests/9',
      updatedAt: 1000,
    };
    const gh = fakePlugin({
      id: 'github',
      kind: 'github',
      repos: ['my-org/app'],
      notifications: async () => { throw new Error('gh offline'); },
    });
    const gl = fakePlugin({
      id: 'gitlab',
      kind: 'gitlab',
      repos: ['group/sub/api'],
      notifications: async () => [notice],
    });
    const routed = new RoutedForge([gh, gl], { onError: (id) => errors.push(id) });

    const links = routed.extractChangeLinks(
      '看 https://github.com/my-org/app/pull/5 和 https://gitlab.example.internal/group/sub/api/-/merge_requests/9',
    );
    expect(links).toEqual([
      { forgeId: 'github', repo: 'my-org/app', number: 5 },
      { forgeId: 'gitlab', repo: 'group/sub/api', number: 9 },
    ]);

    const notices = await routed.notifications(0, new AbortController().signal);
    expect(notices).toEqual([notice]);
    expect(errors).toEqual(['github']);
  });

  it('adapts legacy GitHubWatch into a ForgeWatch', async () => {
    const adapted = githubWatchToForge(
      {
        notifications: async () => [{ id: 'n1', repo: 'my-org/app', number: 3, kind: 'pull', reason: 'mention', title: 'PR 3', updatedAt: 500 }],
        pull: async () => ({ state: 'open', title: 'PR 3', url: 'https://github.com/my-org/app/pull/3', checks: 'success', review: 'approved' }),
      },
      ['my-org/app'],
    );
    expect(adapted.id).toBe('github');
    const state = await adapted.change('my-org/app', 3, new AbortController().signal);
    expect(state?.checks).toBe('success');
    const notices = await adapted.notifications(0, new AbortController().signal);
    expect(notices[0]?.kind).toBe('change');
    expect(notices[0]?.url).toBe('https://github.com/my-org/app/pull/3');
  });
});

describe('forgeCapabilities', () => {
  const sampleChange: ProposedChange = {
    repo: 'my-org/app',
    baseBranch: 'main',
    baseSha: '1111111111111111111111111111111111111111',
    branch: 'fix/null-check',
    title: 'Fix null check',
    body: 'Handles empty payload',
    files: [{ path: 'src/a.ts', mode: '100644', content: Buffer.from('export const x = 1;\n').toString('base64') }],
    flags: [],
  };

  it('enforces allowMergeRepos (default empty => L3) and L2 + head_sha binding for forge.change.merge', async () => {
    const mergeSpy = vi.fn(async ({ number, headSha }: { repo: string; number: number; headSha: string }) => ({ number, merged: true, sha: headSha }));
    const gh = fakePlugin({
      id: 'github',
      repos: ['my-org/app', 'my-org/locked'],
      allowMergeRepos: ['my-org/app'],
      mergeChange: mergeSpy,
    });
    const routed = new RoutedForge([gh]);
    const caps = forgeCapabilities({ forge: routed, changes: () => null });
    const merge = caps.find((c) => c.name === 'forge.change.merge');
    expect(merge).toBeDefined();

    // Repo not in allowMergeRepos => L3 (denied even if in repos)
    expect(merge!.risk({ repo: 'my-org/locked', number: 1, head_sha: 'abcdef1234567890' }, dummyCtx)).toBe(3);
    // Repo not in allowlist => L3
    expect(merge!.risk({ repo: 'other/repo', number: 1, head_sha: 'abcdef1234567890' }, dummyCtx)).toBe(3);
    // Repo in allowMergeRepos => always L2 (never L0/L1)
    expect(merge!.risk({ repo: 'my-org/app', number: 12, head_sha: 'abcdef1234567890' }, dummyCtx)).toBe(2);
    expect(merge!.targets?.({ repo: 'my-org/app', number: 12, head_sha: 'abcdef1234567890' }, dummyCtx)).toEqual([
      'github:my-org/app#12',
      'sha:abcdef1234567890',
    ]);

    const res = await merge!.execute({ repo: 'my-org/app', number: 12, head_sha: 'abcdef1234567890', method: 'squash' }, dummyCtx);
    expect(res).toEqual({ number: 12, merged: true, sha: 'abcdef1234567890' });
    expect(mergeSpy).toHaveBeenCalledWith({ repo: 'my-org/app', number: 12, headSha: 'abcdef1234567890', method: 'squash' }, dummyCtx.signal);
  });

  it('exposes forge.change.checks as read-only L0 and surfaces CapabilityUserError on ambiguous repo', async () => {
    const gh = fakePlugin({
      id: 'github',
      repos: ['my-org/shared'],
      checks: async () => [{ name: 'test', state: 'failure', url: 'https://github.com/my-org/shared/runs/1', summary: '1 test failed' }],
    });
    const gl = fakePlugin({ id: 'gitlab', kind: 'gitlab', repos: ['my-org/shared'] });
    const routed = new RoutedForge([gh, gl]);
    const caps = forgeCapabilities({ forge: routed, changes: () => null });
    const checks = caps.find((c) => c.name === 'forge.change.checks')!;

    expect(checks.readOnly).toBe(true);
    expect(checks.risk({ repo: 'my-org/shared', number: 5 }, dummyCtx)).toBe(0);
    expect(checks.risk({ repo: 'other/none', number: 5 }, dummyCtx)).toBe(3);
    await expect(checks.execute({ repo: 'my-org/shared', number: 5 }, dummyCtx)).rejects.toBeInstanceOf(CapabilityUserError);

    const ok = await checks.execute({ repo: 'github:my-org/shared', number: 5 }, dummyCtx);
    expect(ok).toMatchObject({ repo: 'my-org/shared', number: 5, checks: [{ name: 'test', state: 'failure' }] });
  });

  it('enforces draft change risk levels (L1 autoDraft, L2 review flags, L3 secret)', async () => {
    const gh = fakePlugin({
      id: 'github',
      repos: ['my-org/app'],
      autoDraftRepos: ['my-org/app'],
    });
    const secretChange: ProposedChange = { ...sampleChange, flags: ['secret'] };
    const ciChange: ProposedChange = { ...sampleChange, flags: ['ci_config'] };
    const stored = new Map<string, ProposedChange>([
      ['c-clean', sampleChange],
      ['c-ci', ciChange],
      ['c-secret', secretChange],
    ]);
    const routed = new RoutedForge([gh]);
    const caps = forgeCapabilities({
      forge: routed,
      changes: (id) => {
        const change = stored.get(id);
        return change === undefined ? null : { contentHash: hashOf(change), change };
      },
    });
    const draft = caps.find((c) => c.name === 'forge.draft_change.create')!;
    expect(draft.risk({ change_id: 'c-clean', content_hash: hashOf(sampleChange) }, dummyCtx)).toBe(1);
    expect(draft.risk({ change_id: 'c-ci', content_hash: hashOf(ciChange) }, dummyCtx)).toBe(2);
    expect(draft.risk({ change_id: 'c-secret', content_hash: hashOf(secretChange) }, dummyCtx)).toBe(3);
  });

  it('computes change event kinds and Chinese labels', () => {
    const before: ChangeState = { state: 'open', title: 'Fix', url: 'https://example.com/1', checks: 'pending', review: 'review_required' };
    const after: ChangeState = { ...before, checks: 'failure', review: 'changes_requested' };
    expect(changeEventKinds(before, after)).toEqual(['ci_failed', 'changes_requested']);
    expect(changeEvents(before, after)).toEqual(['CI 失败', '评审要求修改']);
  });
});
