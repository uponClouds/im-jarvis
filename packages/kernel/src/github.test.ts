import { describe, expect, it } from 'vitest';
import { githubKey, larkConversationOf, matchRepo, parseGithubKey, pullChanges, pullLinks } from './github.ts';
import type { PullState } from './github.ts';

const pull = (extra: Partial<PullState> = {}): PullState => ({ state: 'open', title: 't', url: 'u', checks: 'pending', review: 'none', ...extra });

describe('github helpers', () => {
  it('round-trips thread keys and rejects anything else', () => {
    expect(githubKey('example/app', 12)).toBe('github:example/app#12');
    expect(parseGithubKey('github:example/app#12')).toEqual({ repo: 'example/app', number: 12 });
    expect(parseGithubKey('github:example/app#0')).toBeNull();
    expect(parseGithubKey('lark:oc_test#x')).toBeNull();
  });

  it('finds pull request links of allowlisted repositories only', () => {
    const text = '看下 https://github.com/Example/App/pull/12 和 https://github.com/someone/else/pull/3，还有 github.com/example/app/pull/12 与 /issues/4';
    expect(pullLinks(text, ['example/app'])).toEqual([{ repo: 'example/app', number: 12 }]);
  });

  it('takes the conversation out of Lark thread keys', () => {
    expect(larkConversationOf('lark:oc_test_dm')).toBe('oc_test_dm');
    expect(larkConversationOf('lark:oc_test_group#omt_1')).toBe('oc_test_group');
    expect(larkConversationOf('lark:oc_test_group@ou_test_a')).toBe('oc_test_group');
    expect(larkConversationOf('github:example/app#1')).toBeNull();
  });

  it('describes what changed between two polls', () => {
    expect(pullChanges(pull(), pull())).toEqual([]);
    expect(pullChanges(pull(), pull({ state: 'merged', checks: 'success' }))).toEqual(['已合并']);
    expect(pullChanges(pull(), pull({ state: 'closed' }))).toEqual(['已关闭（未合并）']);
    expect(pullChanges(pull(), pull({ checks: 'failure', review: 'changes_requested' }))).toEqual(['CI 失败', '评审要求修改']);
    expect(pullChanges(pull({ checks: 'failure' }), pull({ checks: 'success', review: 'approved' }))).toEqual(['CI 恢复通过', '评审通过']);
    expect(pullChanges(pull({ checks: 'pending' }), pull({ checks: 'success' }))).toEqual([]);
  });
});

describe('matchRepo', () => {
  it('matches listed repositories and every repository of an organization given as owner/*', () => {
    const patterns = ['Example/App', 'example-org/*'];
    expect(matchRepo(patterns, 'example/app')).toBe('Example/App');
    expect(matchRepo(patterns, 'Example-Org/voice-service')).toBe('Example-Org/voice-service');
    expect(matchRepo(patterns, 'example-orgx/voice-service')).toBeNull();
    expect(matchRepo(patterns, 'other/app')).toBeNull();
    expect(matchRepo(patterns, 'example-org/*')).toBeNull();
    expect(matchRepo(patterns, 'example-org/a; rm -rf /')).toBeNull();
    expect(pullLinks('https://github.com/example-org/voice-service/pull/7', patterns)).toEqual([{ repo: 'example-org/voice-service', number: 7 }]);
  });
});
