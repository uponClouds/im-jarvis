import { describe, expect, it } from 'vitest';
import { findConversation, pickWatchCandidates, WatchedConversations } from './conversations.ts';

const listed = new Map([['oc_test_dm', { kind: 'p2p' as const, name: '与同事甲的私聊', mode: 'auto' as const }]]);

describe('WatchedConversations', () => {
  it('only knows listed conversations without the wildcard', () => {
    const watched = new WatchedConversations(listed);
    expect(watched.discover('oc_test_other', '同事乙')).toBe(false);
    expect(watched.has('oc_test_other')).toBe(false);
    expect(watched.get('oc_test_dm')?.mode).toBe('auto');
  });

  it('adds discovered private chats with the wildcard mode, never excluded ones', () => {
    const watched = new WatchedConversations(listed, { mode: 'ask', exclude: ['oc_test_family'] });
    expect(watched.has('oc_test_other')).toBe(false);
    expect(watched.discover('oc_test_other', '同事乙')).toBe(true);
    expect(watched.get('oc_test_other')).toEqual({ kind: 'p2p', name: '同事乙', mode: 'ask' });
    expect(watched.discover('oc_test_family', '家人')).toBe(false);
    expect(watched.has('oc_test_family')).toBe(false);
    expect(watched.discover('oc_test_unnamed', ' ')).toBe(true);
    expect(watched.get('oc_test_unnamed')?.name).toBe('私聊');
  });

  it('keeps a wildcard per platform: a Slack private chat joins only under the Slack one, as Slack', () => {
    const larkOnly = new WatchedConversations(listed, { mode: 'ask', exclude: [] });
    expect(larkOnly.discover('D0TESTDM', '同事乙', 'slack')).toBe(false);
    const both = new WatchedConversations(listed, { mode: 'ask', exclude: [] }, new Set(), { mode: 'auto', exclude: ['D0TESTFAM'] });
    expect(both.discover('D0TESTDM', '同事乙', 'slack')).toBe(true);
    expect(both.get('D0TESTDM')).toEqual({ kind: 'p2p', name: '同事乙', platform: 'slack', mode: 'auto' });
    expect(both.discover('D0TESTFAM', '家人', 'slack')).toBe(false);
    expect(both.discover('oc_test_other', '同事丙')).toBe(true);
    expect(both.get('oc_test_other')).toEqual({ kind: 'p2p', name: '同事丙', mode: 'ask' });
    const slackOnly = new WatchedConversations(listed, null, new Set(), { mode: 'ask', exclude: [] });
    expect(slackOnly.discover('oc_test_other', '同事丙')).toBe(false);
    // Carried over on a reload only while that platform's wildcard stays.
    const reloaded = new WatchedConversations(listed, { mode: 'ask', exclude: [] });
    reloaded.inherit(both);
    expect(reloaded.has('D0TESTDM')).toBe(false);
    expect(reloaded.has('oc_test_other')).toBe(true);
  });

  it('lets a listed entry win over the wildcard', () => {
    const watched = new WatchedConversations(listed, { mode: 'ask', exclude: [] });
    expect(watched.discover('oc_test_dm', '别名')).toBe(false);
    expect(watched.get('oc_test_dm')).toEqual({ kind: 'p2p', name: '与同事甲的私聊', mode: 'auto' });
  });

  it('shows a placeholder for unnamed listed entries until the real name arrives; explicit names win', () => {
    const entries = new Map([
      ['oc_test_group', { kind: 'group' as const, name: '群聊' }],
      ['oc_test_dm', { kind: 'p2p' as const, name: '与同事甲的私聊' }],
    ]);
    const watched = new WatchedConversations(entries, null, new Set(['oc_test_group']));
    expect(watched.unnamed()).toEqual(['oc_test_group']);
    expect(watched.get('oc_test_group')?.name).toBe('群聊');
    watched.name('oc_test_group', ' 测试群 ');
    watched.name('oc_test_dm', '别名');
    watched.name('oc_test_unknown', '别名');
    expect(watched.get('oc_test_group')).toEqual({ kind: 'group', name: '测试群' });
    expect(watched.get('oc_test_dm')?.name).toBe('与同事甲的私聊');
    expect(watched.has('oc_test_unknown')).toBe(false);
    expect(watched.unnamed()).toEqual([]);
  });

  it('inherits discovered private chats and looked-up names from the config it replaces', () => {
    const before = new WatchedConversations(new Map([['oc_test_group', { kind: 'group' as const, name: '群聊' }]]), { exclude: [] }, new Set(['oc_test_group']));
    before.discover('oc_test_new', '与同事乙的私聊');
    before.discover('oc_test_family', '家人');
    before.name('oc_test_group', '测试群');
    const after = new WatchedConversations(
      new Map([['oc_test_group', { kind: 'group' as const, name: '群聊' }], ['oc_test_other', { kind: 'group' as const, name: '群聊' }]]),
      { exclude: ['oc_test_family'] },
      new Set(['oc_test_group', 'oc_test_other']),
    );
    after.inherit(before);
    expect(after.get('oc_test_group')?.name).toBe('测试群');
    expect(after.unnamed()).toEqual(['oc_test_other']);
    expect(after.get('oc_test_new')?.name).toBe('与同事乙的私聊');
    expect(after.has('oc_test_family')).toBe(false);
    const named = new WatchedConversations(new Map([['oc_test_group', { kind: 'group' as const, name: '手写的名字' }]]));
    named.inherit(before);
    expect(named.get('oc_test_group')?.name).toBe('手写的名字');
    const noWildcard = new WatchedConversations(new Map());
    noWildcard.inherit(before);
    expect(noWildcard.has('oc_test_new')).toBe(false);
  });
});

describe('findConversation', () => {
  const entries = [
    { id: 'oc_test_a', name: '后端测试群', kind: 'group' as const },
    { id: 'oc_test_b', name: '前端测试群', kind: 'group' as const },
    { id: 'oc_test_c', name: '测试', kind: 'group' as const },
  ];

  it('prefers an exact name, then a unique partial match, ignoring case and spaces', () => {
    expect(findConversation(entries, ' 测试 ')).toEqual({ ok: true, entry: entries[2] });
    expect(findConversation(entries, '后端')).toEqual({ ok: true, entry: entries[0] });
  });

  it('explains unknown and ambiguous names with the candidates', () => {
    expect(findConversation(entries, '运营群')).toEqual({ ok: false, reason: '找不到会话「运营群」，可用的有：后端测试群、前端测试群、测试' });
    expect(findConversation(entries, '测试群')).toEqual({ ok: false, reason: '有多个会话匹配「测试群」：后端测试群、前端测试群，请写得更具体' });
  });

  it('disambiguates same-named groups across Lark and Slack by platform or prefix', () => {
    const cross = [
      { id: 'oc_test_rel', name: 'release', kind: 'group' as const, platform: 'lark' as const },
      { id: 'C0TESTREL', name: 'release', kind: 'group' as const, platform: 'slack' as const },
      { id: 'C0TESTDEV', name: 'dev-ops', kind: 'group' as const, platform: 'slack' as const },
    ];
    expect(findConversation(cross, 'release')).toEqual({
      ok: false,
      reason: '有多个会话匹配「release」：飞书 · release、Slack · release，请指明渠道（飞书或 Slack）',
    });
    expect(findConversation(cross, 'release', 'lark')).toEqual({ ok: true, entry: cross[0] });
    expect(findConversation(cross, 'release', 'slack')).toEqual({ ok: true, entry: cross[1] });
    expect(findConversation(cross, '[Slack] release')).toEqual({ ok: true, entry: cross[1] });
    expect(findConversation(cross, 'Slack · release')).toEqual({ ok: true, entry: cross[1] });
    expect(findConversation(cross, 'slack:release')).toEqual({ ok: true, entry: cross[1] });
    expect(findConversation(cross, '[飞书] release')).toEqual({ ok: true, entry: cross[0] });
    expect(findConversation(cross, '飞书 · release')).toEqual({ ok: true, entry: cross[0] });
    expect(findConversation(cross, 'lark/release')).toEqual({ ok: true, entry: cross[0] });
    expect(findConversation(cross, '[Slack] release', 'slack')).toEqual({ ok: true, entry: cross[1] });
    expect(findConversation(cross, '[Slack] release', 'lark')).toEqual({
      ok: false,
      reason: '渠道冲突：「[Slack] release」指明的是 Slack，但参数限定为飞书',
    });
    expect(findConversation(cross, 'dev', 'slack')).toEqual({ ok: true, entry: cross[2] });
    expect(findConversation(cross, 'dev', 'lark')).toEqual({
      ok: false,
      reason: '找不到飞书会话「dev」，可用的有：飞书 · release',
    });
  });
});

describe('pickWatchCandidates', () => {
  it('ranks exact matches first and interleaves platforms fairly so neither crowds out the other', () => {
    const found = [
      { id: 'oc_test_1', name: 'release-alpha', platform: 'lark' as const },
      { id: 'oc_test_2', name: 'release-beta', platform: 'lark' as const },
      { id: 'oc_test_3', name: 'release-gamma', platform: 'lark' as const },
      { id: 'oc_test_4', name: 'release', platform: 'lark' as const },
      { id: 'C0TEST1', name: 'release-ops', platform: 'slack' as const },
      { id: 'C0TEST2', name: 'release', platform: 'slack' as const },
    ];
    expect(pickWatchCandidates(found, 'release', 4)).toEqual([
      { id: 'oc_test_4', name: 'release', platform: 'lark' },
      { id: 'C0TEST2', name: 'release', platform: 'slack' },
      { id: 'oc_test_1', name: 'release-alpha', platform: 'lark' },
      { id: 'C0TEST1', name: 'release-ops', platform: 'slack' },
    ]);
  });
});

