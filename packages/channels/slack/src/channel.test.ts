import { DeliveryRejectedError } from '@im-jarvis/kernel';
import type { ChannelEvent } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { SlackApiError } from './api.ts';
import { SlackChannel } from './channel.ts';
import type { SlackCalls } from './channel.ts';
import type { SocketSignal } from './socket.ts';

type Page = Record<string, unknown>;

function fakeApi(pages: Record<string, (params: Record<string, unknown>) => Page>) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const api: SlackCalls = {
    call: async (method, params) => {
      calls.push({ method, params });
      const page = pages[method];
      if (page === undefined) throw new Error(`unexpected ${method}`);
      return { ok: true, ...page(params) };
    },
    async *paginate(method, params, key) {
      calls.push({ method, params });
      const page = pages[method];
      if (page === undefined) throw new Error(`unexpected ${method}`);
      const items = page(params)[key];
      if (Array.isArray(items)) yield* items;
    },
    download: async () => ({ mimeType: 'image/png', data: 'aGk=' }),
    upload: async (url, data) => {
      calls.push({ method: 'upload', params: { url, data: data.toString() } });
    },
  };
  return { api, calls };
}

const users: Record<string, string> = { U0TESTA: '同事甲', U0TESTB: '同事乙' };
const userInfo = (params: Record<string, unknown>) => ({ user: { id: params.user, profile: { display_name: users[String(params.user)] ?? '' }, real_name: users[String(params.user)] } });

function cursors() {
  const saved = new Map<string, string>();
  return { saved, store: { get: (key: string) => saved.get(key) ?? null, set: (key: string, value: string) => { saved.set(key, value); } } };
}

const watched = ['C0TEST1'];

describe('SlackChannel', () => {
  it('catches up on watched channels when connected, then passes on their live messages with names', async () => {
    const { api } = fakeApi({
      'users.info': userInfo,
      'conversations.history': () => ({ messages: [{ type: 'message', user: 'U0TESTA', text: '早上的消息', ts: '1700000000.000100' }] }),
    });
    const signals: SocketSignal[] = [
      { kind: 'connected' },
      { kind: 'event', payload: { event: { type: 'message', channel: 'C0TEST1', user: 'U0TESTB', text: '<@U0TESTA> 看下', ts: '1700000100.000200' } } },
      { kind: 'event', payload: { event: { type: 'message', channel: 'C0OTHER', user: 'U0TESTB', text: '别的频道', ts: '1700000101.000300' } } },
    ];
    const c = cursors();
    const controller = new AbortController();
    const channel = new SlackChannel({
      api,
      // The script ends the run when it runs out (otherwise the channel keeps listening).
      socket: { async *signals() { yield* signals; controller.abort(); } },
      watched: () => watched,
      cursors: c.store,
      now: () => 1_700_000_200_000,
    });
    const seen: ChannelEvent[] = [];
    for await (const event of channel.events(controller.signal)) seen.push(event);
    expect(seen.map((event) => (event.type === 'message' ? [event.message.id, event.message.senderName, event.message.text] : event.type))).toEqual([
      ['C0TEST1/1700000000.000100', '同事甲', '早上的消息'],
      ['C0TEST1/1700000100.000200', '同事乙', '@同事甲 看下'],
    ]);
    expect(c.saved.get('slack.cursor.C0TEST1')).toBe('1700000100.000200');
  });

  it('catches up a conversation watched after connecting, without waiting for a reconnect', async () => {
    const { api } = fakeApi({
      'users.info': userInfo,
      'conversations.history': () => ({ messages: [{ type: 'message', user: 'U0TESTA', text: '加入监听前的消息', ts: '1700000000.000100' }] }),
    });
    let now: string[] = [];
    const controller = new AbortController();
    const logged: string[] = [];
    const channel = new SlackChannel({
      api,
      socket: { async *signals() { yield { kind: 'connected' }; now = ['C0TEST1']; } },
      watched: () => now,
      cursors: cursors().store,
      now: () => 1_700_000_200_000,
      sleep: async () => {},
      info: (event) => { logged.push(event); },
    });
    const seen: string[] = [];
    for await (const event of channel.events(controller.signal)) {
      if (event.type === 'message') seen.push(event.message.text ?? '');
      controller.abort();
    }
    expect(seen).toEqual(['加入监听前的消息']);
    expect(logged).toContain('slack.connected');
  });

  it('with every DM watched, takes up a DM that was active in the last day on connecting, and a new one when it speaks', async () => {
    const discovered: [string, string][] = [];
    let watchedNow: string[] = [];
    const { api, calls } = fakeApi({
      'users.info': userInfo,
      'users.conversations': () => ({ channels: [{ id: 'D0TESTBUSY', user: 'U0TESTA', is_im: true }, { id: 'D0TESTQUIET', user: 'U0TESTB', is_im: true }] }),
      'conversations.info': (params) => ({ channel: { id: params.channel, is_im: true, user: 'U0TESTB' } }),
      'conversations.history': (params) => ({ messages: params.channel === 'D0TESTBUSY' ? [{ type: 'message', user: 'U0TESTA', text: '昨天的私聊', ts: '1700000100.000100' }] : [] }),
    });
    const controller = new AbortController();
    const channel = new SlackChannel({
      api,
      socket: {
        async *signals() {
          yield { kind: 'connected' };
          await new Promise((resolve) => setTimeout(resolve, 15));
          // Someone not yet watched writes in a DM.
          yield { kind: 'event', payload: { event: { type: 'message', channel: 'D0TESTQUIET', channel_type: 'im', user: 'U0TESTB', text: '在吗', ts: '1700000200.000200' } } };
          controller.abort();
        },
      },
      watched: () => watchedNow,
      dms: { enabled: () => true, discover: (id, name) => { discovered.push([id, name]); watchedNow = [...watchedNow, id]; return true; } },
      cursors: cursors().store,
      now: () => 1_700_000_300_000,
    });
    const seen: string[] = [];
    for await (const event of channel.events(controller.signal)) if (event.type === 'message') seen.push(`${event.message.conversationId}:${event.message.text}`);
    expect(discovered).toEqual([['D0TESTBUSY', '同事甲'], ['D0TESTQUIET', '同事乙']]);
    expect(seen).toEqual(['D0TESTBUSY:昨天的私聊', 'D0TESTQUIET:在吗']);
    expect(calls.find((call) => call.method === 'users.conversations')?.params.types).toBe('im');
  });

  it('skips a DM Slack will not read (say, with someone who left) and still takes up the rest', async () => {
    const warned: [string, Record<string, unknown>][] = [];
    const discovered: string[] = [];
    const { api } = fakeApi({
      'users.info': userInfo,
      'users.conversations': () => ({ channels: [{ id: 'D0TESTGONE', user: 'U0TESTX', is_im: true }, { id: 'D0TESTBUSY', user: 'U0TESTA', is_im: true }] }),
      'conversations.history': (params) => {
        if (params.channel === 'D0TESTGONE') throw new SlackApiError('conversations.history', 'channel_not_found');
        return { messages: [{ type: 'message', user: 'U0TESTA', text: '昨天的私聊', ts: '1700000100.000100' }] };
      },
    });
    const controller = new AbortController();
    let watchedNow: string[] = [];
    const channel = new SlackChannel({
      api,
      socket: { async *signals() { yield { kind: 'connected' }; await new Promise((resolve) => setTimeout(resolve, 15)); controller.abort(); } },
      watched: () => watchedNow,
      dms: { enabled: () => true, discover: (id) => { discovered.push(id); watchedNow = [...watchedNow, id]; return true; } },
      cursors: cursors().store,
      now: () => 1_700_000_300_000,
      warn: (event, data) => { warned.push([event, data]); },
    });
    for await (const event of channel.events(controller.signal)) void event;
    expect(discovered).toEqual(['D0TESTBUSY']);
    expect(warned).toEqual([['slack.dm_skipped', { channel: 'D0TESTGONE', error: 'channel_not_found' }]]);
  });

  it('runs DM discovery in the background so slow DM probes never block live channel events', async () => {
    let finishDmScan = () => {};
    const dmScanBlocked = new Promise<void>((resolve) => { finishDmScan = resolve; });
    const api: SlackCalls = {
      call: async (method) => {
        if (method === 'users.info') return { user: { profile: { display_name: '同事甲' } } };
        return { messages: [] };
      },
      async *paginate(method) {
        if (method === 'users.conversations') {
          await dmScanBlocked;
          yield { id: 'D0TESTSLOW', user: 'U0TESTA', is_im: true };
        }
      },
      download: async () => ({ mimeType: 'image/png', data: '' }),
      upload: async () => {},
    };
    const controller = new AbortController();
    const channel = new SlackChannel({
      api,
      socket: {
        async *signals() {
          yield { kind: 'connected' };
          yield { kind: 'event', payload: { event: { type: 'message', channel: 'C0TEST1', user: 'U0TESTA', text: '实时消息', ts: '1700000500.000100' } } };
        },
      },
      watched: () => ['C0TEST1'],
      dms: { enabled: () => true, discover: () => true },
      cursors: cursors().store,
      now: () => 1_700_000_600_000,
    });
    const iter = channel.events(controller.signal)[Symbol.asyncIterator]();
    const first = await Promise.race([
      iter.next(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('live event blocked by DM scan')), 200)),
    ]);
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ type: 'message', message: { conversationId: 'C0TEST1', text: '实时消息' } });
    finishDmScan();
    controller.abort();
    await iter.return?.();
  });

  it('leaves DMs alone when they are not all watched (the config may say so later)', async () => {
    const { api, calls } = fakeApi({ 'users.info': userInfo });
    const controller = new AbortController();
    const channel = new SlackChannel({
      api,
      socket: { async *signals() { yield { kind: 'connected' }; yield { kind: 'event', payload: { event: { type: 'message', channel: 'D0TESTQUIET', channel_type: 'im', user: 'U0TESTB', text: '在吗', ts: '1.0' } } }; controller.abort(); } },
      watched: () => [],
      dms: { enabled: () => false, discover: () => true },
      cursors: cursors().store,
      now: () => 0,
    });
    const seen: unknown[] = [];
    for await (const event of channel.events(controller.signal)) seen.push(event);
    expect(seen).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('catches up from where it left off, never further back than a day', async () => {
    const { api, calls } = fakeApi({ 'users.info': userInfo, 'conversations.history': () => ({ messages: [] }) });
    const c = cursors();
    c.saved.set('slack.cursor.C0TEST1', '1700000050.000000');
    const once = (controller: AbortController) => ({ async *signals() { yield { kind: 'connected' as const }; controller.abort(); } });
    const first = new AbortController();
    const channel = new SlackChannel({ api, socket: once(first), watched: () => watched, cursors: c.store, now: () => 1_700_000_200_000 });
    for await (const event of channel.events(first.signal)) void event;
    expect(calls.find((call) => call.method === 'conversations.history')?.params.oldest).toBe('1700000050.000000');

    const fresh = cursors();
    const second = fakeApi({ 'users.info': userInfo, 'conversations.history': () => ({ messages: [] }) });
    const stop = new AbortController();
    const channel2 = new SlackChannel({ api: second.api, socket: once(stop), watched: () => watched, cursors: fresh.store, now: () => 1_700_086_400_000 });
    for await (const event of channel2.events(stop.signal)) void event;
    expect(second.calls.find((call) => call.method === 'conversations.history')?.params.oldest).toBe('1700000000.000000');
  });

  it('reads history in time order with the replies of its threads', async () => {
    const { api } = fakeApi({
      'users.info': userInfo,
      'conversations.history': () => ({ messages: [
        { type: 'message', user: 'U0TESTB', text: '后一条', ts: '1700000200.000000' },
        { type: 'message', user: 'U0TESTA', text: '有回复的', ts: '1700000100.000000', thread_ts: '1700000100.000000', reply_count: 1 },
      ] }),
      'conversations.replies': () => ({ messages: [
        { type: 'message', user: 'U0TESTA', text: '有回复的', ts: '1700000100.000000', thread_ts: '1700000100.000000' },
        { type: 'message', user: 'U0TESTB', text: '回复', ts: '1700000150.000000', thread_ts: '1700000100.000000' },
      ] }),
    });
    const channel = new SlackChannel({ api, socket: { async *signals() {} }, watched: () => watched, cursors: cursors().store, now: () => 1_700_000_300_000 });
    const history = await channel.history({ conversationId: 'C0TEST1', sinceMs: 1_700_000_000_000, signal: new AbortController().signal });
    expect(history.map((message) => message.text)).toEqual(['有回复的', '回复', '后一条']);
    expect(history[1]?.threadId).toBe('1700000100.000000');
  });

  it('finds the owner\'s channels by name', async () => {
    const { api } = fakeApi({
      'users.conversations': () => ({ channels: [{ id: 'C0TEST1', name: 'eng-quality-voice' }, { id: 'C0TEST2', name: 'dev-multi-agent' }] }),
    });
    const channel = new SlackChannel({ api, socket: { async *signals() {} }, watched: () => watched, cursors: cursors().store, now: () => 0 });
    expect(await channel.searchGroups({ query: 'multi', signal: new AbortController().signal })).toEqual([{ id: 'C0TEST2', name: 'dev-multi-agent' }]);
  });
});

describe('SlackChannel replies', () => {
  const signal = new AbortController().signal;
  const mark = "_— Gentle's Agent 代发_";
  const posting = (respond: (params: Record<string, unknown>) => Page = (params) => ({ channel: params.channel, ts: '1700000300.000400' })) => {
    const { api, calls } = fakeApi({ 'chat.postMessage': respond, 'reactions.add': () => ({}), 'reactions.remove': () => ({}) });
    const threads = new Map([['C0TEST1/1700000150.000000', '1700000100.000000']]);
    const channel = new SlackChannel({ api, socket: { async *signals() {} }, watched: () => watched, cursors: cursors().store, now: () => 0, replyMark: mark, threadOf: (id) => threads.get(id) ?? null });
    return { channel, calls };
  };

  it('answers in a channel inside the thread of the message, with the people @ed, in Slack markup, marked', async () => {
    const { channel, calls } = posting();
    const sent = await channel.reply({ conversationId: 'C0TEST1', text: '**好的**，我看下', replyToMessageId: 'C0TEST1/1700000200.000000', mentions: ['U0TESTB'], idempotencyKey: 'k1', signal });
    expect(sent).toEqual({ messageId: 'C0TEST1/1700000300.000400' });
    expect(calls[0]).toEqual({ method: 'chat.postMessage', params: { channel: 'C0TEST1', text: `<@U0TESTB> *好的*，我看下\n\n${mark}`, thread_ts: '1700000200.000000', unfurl_links: false, unfurl_media: false } });
  });

  it('stays in the thread a reply is already in, and keeps private chats on the main timeline', async () => {
    const { channel, calls } = posting();
    await channel.reply({ conversationId: 'C0TEST1', text: '收到', replyToMessageId: 'C0TEST1/1700000150.000000', idempotencyKey: 'k2', signal });
    expect(calls[0]?.params.thread_ts).toBe('1700000100.000000');
    await channel.reply({ conversationId: 'D0TESTDM', text: '收到', replyToMessageId: 'D0TESTDM/1700000200.000000', idempotencyKey: 'k3', signal });
    expect(calls[1]?.params.thread_ts).toBeUndefined();
    await channel.reply({ conversationId: 'C0TEST1', text: '大家好', idempotencyKey: 'k4', signal });
    expect(calls[2]?.params.thread_ts).toBeUndefined();
  });

  it('calls a refusal by Slack not delivered, and a server error or lost connection uncertain (no retry, R6)', async () => {
    const refused = posting(() => { throw new SlackApiError('chat.postMessage', 'not_in_channel'); });
    await expect(refused.channel.reply({ conversationId: 'C0TEST1', text: 'x', idempotencyKey: 'k', signal })).rejects.toBeInstanceOf(DeliveryRejectedError);
    const broken = posting(() => { throw new SlackApiError('chat.postMessage', 'http_502'); });
    const error = await broken.channel.reply({ conversationId: 'C0TEST1', text: 'x', idempotencyKey: 'k', signal }).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(DeliveryRejectedError);
    const lost = posting(() => { throw new TypeError('fetch failed'); });
    await expect(lost.channel.reply({ conversationId: 'C0TEST1', text: 'x', idempotencyKey: 'k', signal })).rejects.not.toBeInstanceOf(DeliveryRejectedError);
  });

  it('uploads a file into the thread the reply went into, or a new one under it', async () => {
    const { api, calls } = fakeApi({
      'chat.postMessage': (params) => ({ channel: params.channel, ts: '1700000300.000400' }),
      'files.getUploadURLExternal': () => ({ upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F0TEST1' }),
      'files.completeUploadExternal': () => ({ files: [{ id: 'F0TEST1' }] }),
    });
    const channel = new SlackChannel({ api, socket: { async *signals() {} }, watched: () => watched, cursors: cursors().store, now: () => 0, replyMark: mark });
    const sent = await channel.reply({ conversationId: 'C0TEST1', text: '表在附件里', replyToMessageId: 'C0TEST1/1700000200.000000', idempotencyKey: 'k1', signal });
    await channel.sendFile({ conversationId: 'C0TEST1', afterMessageId: sent.messageId, inThread: true, name: '埋点.csv', data: Buffer.from('a,b'), idempotencyKey: 'k1-f1', signal });
    expect(calls.slice(1)).toEqual([
      { method: 'files.getUploadURLExternal', params: { filename: '埋点.csv', length: 3 } },
      { method: 'upload', params: { url: 'https://files.slack.com/upload/v1/abc', data: 'a,b' } },
      { method: 'files.completeUploadExternal', params: { files: JSON.stringify([{ id: 'F0TEST1', title: '埋点.csv' }]), channel_id: 'C0TEST1', thread_ts: '1700000200.000000' } },
    ]);
    // A private-chat reply on the main timeline: the file starts a thread under it.
    await channel.sendFile({ conversationId: 'D0TESTDM', afterMessageId: 'D0TESTDM/1700000400.000100', inThread: false, name: 'a.csv', data: Buffer.from('a'), idempotencyKey: 'k2-f1', signal });
    expect(calls.at(-1)?.params.thread_ts).toBe('1700000400.000100');
  });

  it('calls a refused upload not delivered', async () => {
    const { api } = fakeApi({ 'files.getUploadURLExternal': () => { throw new SlackApiError('files.getUploadURLExternal', 'missing_scope'); } });
    const channel = new SlackChannel({ api, socket: { async *signals() {} }, watched: () => watched, cursors: cursors().store, now: () => 0 });
    await expect(channel.sendFile({ conversationId: 'C0TEST1', afterMessageId: 'C0TEST1/1700000300.000400', inThread: true, name: 'a.csv', data: Buffer.from('a'), idempotencyKey: 'k', signal }))
      .rejects.toBeInstanceOf(DeliveryRejectedError);
  });

  it('adds and removes reactions under Slack\'s names', async () => {
    const { channel, calls } = posting();
    const { reactionId } = await channel.addReaction({ messageId: 'C0TEST1/1700000200.000000', emoji: 'Get', signal });
    await channel.removeReaction({ messageId: 'C0TEST1/1700000200.000000', reactionId, signal });
    expect(calls.map((call) => [call.method, call.params])).toEqual([
      ['reactions.add', { channel: 'C0TEST1', timestamp: '1700000200.000000', name: 'eyes' }],
      ['reactions.remove', { channel: 'C0TEST1', timestamp: '1700000200.000000', name: 'eyes' }],
    ]);
  });
});
