import { describe, expect, it } from 'vitest';
import { buildContext } from './context.ts';
import { makeMessage } from './testing.ts';

const owner = 'ou_test_owner';

describe('buildContext', () => {
  it('separates history from requests and maps replies to ephemeral refs', () => {
    const messages = [
      makeMessage({ id: 'om_1', createdAt: 1, senderId: owner, senderName: '主人', text: '今天发版' }),
      makeMessage({ id: 'om_2', createdAt: 2, parentId: 'om_1', text: '几点？', mentions: [{ id: owner }] }),
    ];
    const result = buildContext({ messages, requestIds: new Set(['om_2']), ownerId: owner });
    expect(result.history).toEqual([
      { ref: 'm1', role: 'owner', senderName: '主人', text: '今天发版', at: 1, mentionsOwner: false },
    ]);
    expect(result.requests).toEqual([
      { ref: 'm2', role: 'member', senderName: '同事甲', text: '几点？', at: 2, replyToRef: 'm1', mentionsOwner: true },
    ]);
    expect(result.contextIncomplete).toBe(false);
    expect(JSON.stringify(result)).not.toContain('om_');
  });

  it('marks the context incomplete when it truncates', () => {
    const long = 'x'.repeat(10);
    const messages = [
      makeMessage({ id: 'a', createdAt: 1, text: long }),
      makeMessage({ id: 'b', createdAt: 2, text: long }),
      makeMessage({ id: 'c', createdAt: 3, text: long }),
    ];
    const result = buildContext({
      messages,
      requestIds: new Set(['c']),
      ownerId: owner,
      limits: { maxHistory: 50, maxRequests: 20, maxCharsPerMessage: 100, totalChars: 25 },
    });
    expect(result.history.map((m) => m.ref)).toEqual(['m1']);
    expect(result.history[0]?.text).toBe(long);
    expect(result.contextIncomplete).toBe(true);
  });

  it('clips long messages and skips recalled ones', () => {
    const messages = [
      makeMessage({ id: 'a', createdAt: 1, recalled: true, text: null }),
      makeMessage({ id: 'b', createdAt: 2, text: 'abcdef' }),
    ];
    const result = buildContext({
      messages,
      requestIds: new Set(['b']),
      ownerId: owner,
      limits: { maxHistory: 50, maxRequests: 20, maxCharsPerMessage: 3, totalChars: 100 },
    });
    expect(result.history).toEqual([]);
    expect(result.requests[0]?.text).toBe('abc…[截断]');
    expect(result.contextIncomplete).toBe(true);
  });
});
