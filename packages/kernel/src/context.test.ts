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
      { ref: 'm2', role: 'member', senderName: '同事甲', text: '几点？', at: 2, replyToRef: 'm1', mentionsOwner: true, to: ['主人'] },
    ]);
    expect(result.contextIncomplete).toBe(false);
    expect(JSON.stringify(result)).not.toContain('om_');
  });

  it('keeps a quoted message out of the quoting one: a ref when it is in view, else who and a short excerpt', () => {
    const task = '国内旧的那套语音服务应该可以下了，想请你帮忙核对一下再缩容。';
    const messages = [
      makeMessage({ id: 'om_1', createdAt: 1, senderId: owner, senderName: 'Gentle', text: `Matthew，${task}` }),
      makeMessage({ id: 'om_2', createdAt: 2, parentId: 'om_1', text: `收到，我先去查。\n[引用 主人 的消息] Matthew，${task}` }),
      makeMessage({ id: 'om_3', createdAt: 3, parentId: 'om_gone', text: `这个呢\n[引用 同事乙 的消息] ${'很长的话'.repeat(40)}` }),
    ];
    const result = buildContext({ messages, requestIds: new Set(['om_2', 'om_3']), ownerId: owner });
    expect(result.requests[0]).toMatchObject({ text: '收到，我先去查。', replyToRef: 'm1' });
    expect(result.requests[0]).not.toHaveProperty('quote');
    expect(result.requests[1]?.text).toBe('这个呢');
    expect(result.requests[1]?.quote?.from).toBe('同事乙');
    expect([...(result.requests[1]?.quote?.text ?? '')].length).toBeLessThanOrEqual(81);
  });

  it('says whom each message is for: the owner, the people it @s or replies to, the other side of a private chat', () => {
    const messages = [
      makeMessage({ id: 'om_1', createdAt: 1, senderId: owner, senderName: 'Gentle', text: 'Matthew，帮忙核对一下' }),
      makeMessage({ id: 'om_2', createdAt: 2, senderName: 'Matthew', parentId: 'om_1', text: '收到' }),
      makeMessage({ id: 'om_3', createdAt: 3, senderName: 'Matthew', text: '查完了' }),
    ];
    const p2p = buildContext({ messages, requestIds: new Set(['om_2', 'om_3']), ownerId: owner, kind: 'p2p' });
    expect(p2p.history[0]?.to).toEqual(['Matthew']);
    expect(p2p.requests.map((message) => message.to)).toEqual([['主人'], ['主人']]);
    const group = buildContext({
      messages: [
        makeMessage({ id: 'om_4', createdAt: 4, senderName: '乙', text: '甲你看下' }),
        makeMessage({ id: 'om_5', createdAt: 5, senderName: '甲', parentId: 'om_4', text: '好', mentions: [{ id: 'ou_test_c', name: '丙' }] }),
      ],
      requestIds: new Set(['om_5']),
      ownerId: owner,
      kind: 'group',
    });
    expect(group.history[0]).not.toHaveProperty('to');
    expect(group.requests[0]?.to).toEqual(['丙', '乙']);
  });

  it('names the people a message @s other than the owner', () => {
    const messages = [
      makeMessage({ id: 'om_1', createdAt: 1, text: '帮忙看下', mentions: [{ id: 'ou_test_b', name: '同事乙' }, { id: 'ou_test_c' }] }),
      makeMessage({ id: 'om_2', createdAt: 2, text: '一起看', mentions: [{ id: owner }, { id: 'ou_test_b', name: '同事乙' }] }),
    ];
    const result = buildContext({ messages, requestIds: new Set(['om_1', 'om_2']), ownerId: owner });
    expect(result.requests[0]).toMatchObject({ mentionsOwner: false, mentionsOthers: ['同事乙', '成员'] });
    expect(result.requests[1]).toMatchObject({ mentionsOwner: true, mentionsOthers: ['同事乙'] });
  });

  it('keeps messages that came after the first request in the timeline, marked as asides', () => {
    const messages = [
      makeMessage({ id: 'om_1', createdAt: 1, text: '早' }),
      makeMessage({ id: 'om_2', createdAt: 2, text: '请求一' }),
      makeMessage({ id: 'om_3', createdAt: 3, text: '旁人插话', senderId: 'ou_test_b', senderName: '同事乙' }),
      makeMessage({ id: 'om_4', createdAt: 4, text: '请求二' }),
      makeMessage({ id: 'om_5', createdAt: 5, text: '我来看', senderId: owner, senderName: '主人' }),
    ];
    const result = buildContext({ messages, requestIds: new Set(['om_2', 'om_4']), ownerId: owner });
    expect(result.history.map((m) => m.text)).toEqual(['早']);
    expect(result.requests.map((m) => [m.ref, m.text, m.aside === true])).toEqual([
      ['m2', '请求一', false], ['m3', '旁人插话', true], ['m4', '请求二', false], ['m5', '我来看', true],
    ]);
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
