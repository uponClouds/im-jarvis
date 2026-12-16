import { describe, expect, it } from 'vitest';
import { GhCli } from './gh.ts';
import type { GhExec } from './gh.ts';
import { GitHubForge } from './forge.ts';

function stubGh(handler: (args: readonly string[], input?: string) => string | { ok: false }): GhCli {
  const exec: GhExec = async (_file, args, options) => {
    const out = handler(args, options.input);
    if (typeof out === 'string') return { stdout: out, ok: true };
    return { stdout: '', ok: false };
  };
  return new GhCli({ exec });
}

describe('GitHubForge', () => {
  it('implements ForgePlugin metadata, custom host link extraction, change state with headSha/draft, and checks', async () => {
    const gh = stubGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return JSON.stringify({
          state: 'OPEN',
          isDraft: true,
          title: 'Fix race condition',
          url: 'https://ghe.example.internal/my-org/web-app/pull/42',
          headRefOid: 'deadbeef1234567890abcdef1234567890abcdef',
          headRefName: 'fix/race',
          baseRefName: 'main',
          reviewDecision: 'REVIEW_REQUIRED',
          statusCheckRollup: [
            { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://ghe.example.internal/runs/1' },
            { name: 'unit-tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://ghe.example.internal/runs/2' },
          ],
        });
      }
      return '{}';
    });

    const forge = new GitHubForge({
      id: 'ghe',
      label: 'GitHub Enterprise',
      host: 'ghe.example.internal',
      gh,
      repos: ['my-org/*'],
      autoDraftRepos: ['my-org/web-app'],
      allowMergeRepos: ['my-org/web-app'],
    });

    expect(forge.extractChangeLinks('See https://ghe.example.internal/my-org/web-app/pull/42 and https://github.com/my-org/web-app/pull/99')).toEqual([
      { repo: 'my-org/web-app', number: 42 },
    ]);
    expect(forge.changeUrl('my-org/web-app', 42)).toBe('https://ghe.example.internal/my-org/web-app/pull/42');

    const signal = new AbortController().signal;
    const state = await forge.change('my-org/web-app', 42, signal);
    expect(state).toMatchObject({
      state: 'open',
      draft: true,
      headSha: 'deadbeef1234567890abcdef1234567890abcdef',
      headBranch: 'fix/race',
      baseBranch: 'main',
      checks: 'failure',
      review: 'review_required',
    });

    const checks = await forge.checks('my-org/web-app', 42, signal);
    expect(checks).toEqual([
      { name: 'lint', state: 'success', url: 'https://ghe.example.internal/runs/1', summary: 'SUCCESS' },
      { name: 'unit-tests', state: 'failure', url: 'https://ghe.example.internal/runs/2', summary: 'FAILURE' },
    ]);
  });

  it('merges a PR via PUT /pulls/:number/merge binding exact headSha and merge_method', async () => {
    const calls: { args: readonly string[]; input: string | undefined }[] = [];
    const gh = stubGh((args, input) => {
      calls.push({ args, input });
      return JSON.stringify({ merged: true, sha: '9999999999999999999999999999999999999999' });
    });

    const forge = new GitHubForge({
      gh,
      repos: ['my-org/web-app'],
      allowMergeRepos: ['my-org/web-app'],
    });

    const res = await forge.mergeChange(
      { repo: 'my-org/web-app', number: 42, headSha: 'deadbeef1234567890', method: 'squash' },
      new AbortController().signal,
    );
    expect(res).toEqual({ number: 42, merged: true, sha: '9999999999999999999999999999999999999999' });
    expect(calls[0]?.args).toEqual(['api', '-X', 'PUT', 'repos/my-org/web-app/pulls/42/merge', '--input', '-']);
    expect(JSON.parse(calls[0]?.input ?? '{}')).toEqual({ sha: 'deadbeef1234567890', merge_method: 'squash' });
  });

  it('refuses mergeChange when repo is not in allowMergeRepos', async () => {
    const gh = stubGh(() => '{}');
    const forge = new GitHubForge({ gh, repos: ['my-org/web-app'], allowMergeRepos: [] });
    await expect(
      forge.mergeChange({ repo: 'my-org/web-app', number: 42, headSha: 'deadbeef1234', method: 'squash' }, new AbortController().signal),
    ).rejects.toThrow(/merge not allowed/i);
  });
});
