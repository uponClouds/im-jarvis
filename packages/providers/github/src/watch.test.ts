import { describe, expect, it } from 'vitest';
import { GhCli } from './gh.ts';
import type { GhExec } from './gh.ts';
import { RepoAllowlist } from './index.ts';
import { GhWatch } from './watch.ts';

const signal = new AbortController().signal;

function watch(respond: (args: readonly string[]) => { stdout?: string; ok?: boolean }) {
  const calls: string[][] = [];
  const exec: GhExec = async (_file, args) => {
    calls.push([...args]);
    const result = respond(args);
    return { stdout: result.stdout ?? '', ok: result.ok ?? true };
  };
  return { calls, watch: new GhWatch({ gh: new GhCli({ exec, env: {} }), repos: new RepoAllowlist(['Example/App']) }) };
}

const notification = (extra: Record<string, unknown> = {}) => ({
  id: '101',
  reason: 'review_requested',
  updated_at: '2026-11-06T08:00:00Z',
  repository: { full_name: 'example/app' },
  subject: { title: '修复登录', type: 'PullRequest', url: 'https://api.github.com/repos/example/app/pulls/12' },
  ...extra,
});

describe('GhWatch', () => {
  it('reads participating notifications since a time, keeping allowlisted review requests, mentions and assignments', async () => {
    const t = watch(() => ({
      stdout: JSON.stringify([
        notification(),
        notification({ id: '102', reason: 'mention', subject: { title: '登录报错', type: 'Issue', url: 'https://api.github.com/repos/example/app/issues/7' } }),
        notification({ id: '103', reason: 'subscribed' }),
        notification({ id: '104', repository: { full_name: 'someone/else' } }),
        notification({ id: '105', subject: { title: 'x', type: 'Release', url: 'https://api.github.com/repos/example/app/releases/1' } }),
      ]),
    }));
    const notices = await t.watch.notifications(Date.parse('2026-11-06T07:00:00Z'), signal);
    expect(t.calls[0]).toEqual(['api', '-X', 'GET', 'notifications?participating=true&per_page=50&since=2026-11-06T07:00:00.000Z']);
    expect(notices).toEqual([
      { id: '101', repo: 'Example/App', number: 12, kind: 'pull', reason: 'review_requested', title: '修复登录', updatedAt: Date.parse('2026-11-06T08:00:00Z') },
      { id: '102', repo: 'Example/App', number: 7, kind: 'issue', reason: 'mention', title: '登录报错', updatedAt: Date.parse('2026-11-06T08:00:00Z') },
    ]);
  });

  it('reads a pull request\'s state, checks and review decision', async () => {
    const view = (rollup: unknown[], extra: Record<string, unknown> = {}) => watch(() => ({
      stdout: JSON.stringify({ state: 'OPEN', title: '修复登录', url: 'https://github.com/example/app/pull/12', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: rollup, ...extra }),
    }));
    const pending = view([{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' }, { __typename: 'StatusContext', state: 'SUCCESS' }]);
    expect(await pending.watch.pull('example/app', 12, signal)).toEqual({ state: 'open', title: '修复登录', url: 'https://github.com/example/app/pull/12', checks: 'pending', review: 'review_required' });
    expect(pending.calls[0]).toEqual(['pr', 'view', '12', '--repo', 'Example/App', '--json', 'state,title,url,statusCheckRollup,reviewDecision']);
    const failed = view([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }], { reviewDecision: 'CHANGES_REQUESTED' });
    expect(await failed.watch.pull('example/app', 12, signal)).toMatchObject({ checks: 'failure', review: 'changes_requested' });
    const merged = view([{ status: 'COMPLETED', conclusion: 'SUCCESS' }], { state: 'MERGED', reviewDecision: 'APPROVED' });
    expect(await merged.watch.pull('example/app', 12, signal)).toMatchObject({ state: 'merged', checks: 'success', review: 'approved' });
    const none = view([], { state: 'CLOSED', reviewDecision: '' });
    expect(await none.watch.pull('example/app', 12, signal)).toMatchObject({ state: 'closed', checks: 'none', review: 'none' });
  });

  it('never reads repositories outside the allowlist, and gives null when gh cannot read the PR', async () => {
    const t = watch(() => ({ ok: false }));
    expect(await t.watch.pull('someone/else', 1, signal)).toBeNull();
    expect(t.calls).toEqual([]);
    expect(await t.watch.pull('example/app', 1, signal)).toBeNull();
  });
});
