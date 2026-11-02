import { describe, expect, it } from 'vitest';
import { WatchedConversations } from './conversations.ts';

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

  it('lets a listed entry win over the wildcard', () => {
    const watched = new WatchedConversations(listed, { mode: 'ask', exclude: [] });
    expect(watched.discover('oc_test_dm', '别名')).toBe(false);
    expect(watched.get('oc_test_dm')).toEqual({ kind: 'p2p', name: '与同事甲的私聊', mode: 'auto' });
  });
});
