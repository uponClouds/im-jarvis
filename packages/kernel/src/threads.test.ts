import { describe, expect, it } from 'vitest';
import { chatPlatforms, conversationOfKey, parseThreadKey, threadKey } from './threads.ts';

describe('thread keys', () => {
  it('name the platform, then the conversation and the thread or the person', () => {
    const message = { conversationId: 'oc_test_group', threadId: null, senderId: 'ou_test_a' };
    expect(threadKey(message, 'group')).toBe('lark:oc_test_group@ou_test_a');
    expect(threadKey({ ...message, threadId: 'omt_1' }, 'group')).toBe('lark:oc_test_group#omt_1');
    expect(threadKey({ ...message, conversationId: 'oc_test_dm' }, 'p2p')).toBe('lark:oc_test_dm');
    expect(threadKey({ conversationId: 'C0TEST1', threadId: '1700000000.000100', senderId: 'U0TESTA' }, 'group', 'slack')).toBe('slack:C0TEST1#1700000000.000100');
    expect(threadKey({ conversationId: 'D0TEST1', threadId: null, senderId: 'U0TESTA' }, 'p2p', 'slack')).toBe('slack:D0TEST1');
  });

  it('parse back into their parts, for every chat platform and nothing else', () => {
    expect(parseThreadKey('lark:oc_test_group@ou_test_a')).toEqual({ platform: 'lark', conversationId: 'oc_test_group', threadId: null, personId: 'ou_test_a' });
    expect(parseThreadKey('slack:C0TEST1#1700000000.000100')).toEqual({ platform: 'slack', conversationId: 'C0TEST1', threadId: '1700000000.000100', personId: null });
    expect(parseThreadKey('slack:D0TEST1')).toEqual({ platform: 'slack', conversationId: 'D0TEST1', threadId: null, personId: null });
    expect(parseThreadKey('github:example/app#1')).toBeNull();
    expect(parseThreadKey('lark:')).toBeNull();
    expect(conversationOfKey('slack:C0TEST1@U0TESTA')).toBe('C0TEST1');
    expect(conversationOfKey('github:example/app#1')).toBeNull();
    expect(chatPlatforms).toEqual(['lark', 'slack']);
  });
});
