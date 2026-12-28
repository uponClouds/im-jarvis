import { OwnerCardExpiredError } from '@im-jarvis/kernel';
import type { ChannelEvent, OwnerCard } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { SlackApiError } from './api.ts';
import { SlackChannel } from './channel.ts';
import type { SlackCalls } from './channel.ts';
import { SlackOwnerChat } from './owner.ts';
import type { SocketSignal } from './socket.ts';

type Params = Record<string, unknown>;
const signal = new AbortController().signal;
const chat = 'D0TESTBOT';
const owner = 'U0TESTOWNER';
const card: OwnerCard = {
  title: '回复审批',
  tone: 'info',
  sections: [{ text: '看下' }],
  input: { name: 'revise_note', placeholder: '意见' },
  buttons: [
    { label: '同意发送', style: 'primary', value: { verb: 'approve', nonce: 'n1' } },
    { label: '按意见重拟', style: 'default', value: { verb: 'revise', nonce: 'n1' }, submit: true },
  ],
};

function fakeApi(pages: Record<string, (params: Params) => Params> = {}) {
  const calls: { method: string; params: Params }[] = [];
  let posted = 0;
  const all: Record<string, (params: Params) => Params> = {
    'conversations.open': () => ({ channel: { id: chat } }),
    'chat.postMessage': (params) => ({ channel: params.channel, ts: `1700000900.00000${(posted += 1)}` }),
    'chat.postEphemeral': () => ({}),
    'chat.update': () => ({}),
    'conversations.history': () => ({ messages: [] }),
    'users.info': () => ({ user: { profile: { display_name: '主人' } } }),
    'reactions.add': () => ({}),
    'reactions.remove': () => ({}),
    'files.getUploadURLExternal': () => ({ upload_url: 'https://files.slack.com/upload/x', file_id: 'F0TEST' }),
    'files.completeUploadExternal': () => ({}),
    ...pages,
  };
  const run = (method: string, params: Params) => {
    calls.push({ method, params });
    const page = all[method];
    if (page === undefined) throw new Error(`unexpected ${method}`);
    return page(params);
  };
  const api: SlackCalls = {
    call: async (method, params) => ({ ok: true, ...run(method, params) }),
    async *paginate(method, params, key) {
      const items = run(method, params)[key];
      if (Array.isArray(items)) yield* items;
    },
    download: async () => ({ mimeType: 'image/png', data: '' }),
    upload: async (url, data) => { calls.push({ method: 'upload', params: { url, data: data.toString() } }); },
  };
  return { api, calls };
}

function state() {
  const saved = new Map<string, string>();
  return { saved, get: (key: string) => saved.get(key) ?? null, set: (key: string, value: string) => { saved.set(key, value); } };
}

function surface(pages: Record<string, (params: Params) => Params> = {}, given = state()) {
  const bot = fakeApi(pages);
  const warned: [string, unknown][] = [];
  const ownerChat = new SlackOwnerChat({ api: bot.api, ownerId: owner, state: given, warn: (event, data) => { warned.push([event, data]); } });
  return { ...bot, ownerChat, warned, state: given };
}

describe('SlackOwnerChat', () => {
  it('sends cards as the bot to the owner\'s chat, and updates them in place', async () => {
    const t = surface();
    const sent = await t.ownerChat.sendCard({ card, idempotencyKey: 'k1', signal });
    expect(sent.messageId).toBe(`${chat}/1700000900.000001`);
    expect(t.calls[0]).toEqual({ method: 'conversations.open', params: { users: owner } });
    expect(t.calls[1]).toMatchObject({ method: 'chat.postMessage', params: { channel: chat, unfurl_links: false } });
    expect(JSON.parse(String(t.calls[1]?.params.blocks))).toMatchObject([{ type: 'header' }, { type: 'section' }, { type: 'input' }, { type: 'actions' }]);
    await t.ownerChat.updateCard({ messageId: sent.messageId, card: { ...card, input: undefined, buttons: [] } as unknown as OwnerCard, signal });
    expect(t.calls[2]).toMatchObject({ method: 'chat.update', params: { channel: chat, ts: '1700000900.000001' } });
  });

  it('sends the same key once, also after a restart', async () => {
    const t = surface();
    const first = await t.ownerChat.sendCard({ card, idempotencyKey: 'k1', signal });
    const restarted = surface({}, t.state);
    expect(await restarted.ownerChat.sendCard({ card, idempotencyKey: 'k1', signal })).toEqual(first);
    expect(restarted.calls.filter((call) => call.method === 'chat.postMessage')).toEqual([]);
  });

  it('says a card is gone for good when Slack has none to edit, or it was a Lark card', async () => {
    const t = surface({ 'chat.update': () => { throw new SlackApiError('chat.update', 'message_not_found'); } });
    await expect(t.ownerChat.updateCard({ messageId: `${chat}/1.0`, card, signal })).rejects.toBeInstanceOf(OwnerCardExpiredError);
    await expect(t.ownerChat.updateCard({ messageId: 'om_card_1', card, signal })).rejects.toBeInstanceOf(OwnerCardExpiredError);
    const down = surface({ 'chat.update': () => { throw new SlackApiError('chat.update', 'http_503'); } });
    await expect(down.ownerChat.updateCard({ messageId: `${chat}/1.0`, card, signal })).rejects.toBeInstanceOf(SlackApiError);
  });

  it('answers in the thread the owner wrote in, else on the main timeline', async () => {
    const t = surface();
    const reply = async (replyToMessageId: string, threadTs: string | null) => {
      await t.ownerChat.reply({ text: '**在**', replyToMessageId, threadTs, idempotencyKey: replyToMessageId, signal });
      return t.calls.at(-1)?.params;
    };
    expect(await reply(`${chat}/1.0`, null)).not.toHaveProperty('thread_ts');
    expect(await reply(`${chat}/2.0`, '1.0')).toMatchObject({ thread_ts: '1.0' });
    expect(await reply('om_from_lark', null)).not.toHaveProperty('thread_ts');
    expect(JSON.parse(String(t.calls.at(-1)?.params.blocks))).toMatchObject([{ type: 'section', text: { text: '*在*' } }]);
  });

  it('sends files and reactions as the bot', async () => {
    const t = surface();
    await t.ownerChat.sendFile({ name: 'a.csv', data: Buffer.from('a,b'), idempotencyKey: 'f1', signal });
    expect(t.calls.map((call) => call.method)).toEqual(['conversations.open', 'files.getUploadURLExternal', 'upload', 'files.completeUploadExternal']);
    expect(t.calls.at(-1)?.params).toMatchObject({ channel_id: chat });
    const { reactionId } = await t.ownerChat.react({ messageId: `${chat}/1.0`, emoji: ':eyes:', signal });
    await t.ownerChat.unreact({ messageId: `${chat}/1.0`, reactionId, signal });
    expect(t.calls.slice(-2).map((call) => [call.method, call.params.name])).toEqual([['reactions.add', 'eyes'], ['reactions.remove', 'eyes']]);
  });
});

const typed = (over: Params = {}): Params => ({ type: 'message', channel: chat, channel_type: 'im', user: owner, text: '看下发版', ts: '1700000100.000100', client_msg_id: 'c-1', ...over });
const event = (payload: Params): SocketSignal => ({ kind: 'event', payload: { event: payload } });
const clicked = (over: Params = {}, button = 0): SocketSignal => ({
  kind: 'interactive',
  payload: {
    type: 'block_actions',
    user: { id: owner },
    container: { message_ts: '1700000050.000100', channel_id: chat },
    actions: [{ action_id: button === 0 ? 'jv_button_0' : 'jv_submit_1', value: JSON.stringify(card.buttons[button]?.value), action_ts: '1700000060.000100' }],
    state: { values: {} },
    ...over,
  },
});

async function run(signals: SocketSignal[], options: { bot?: Record<string, (params: Params) => Params>; dms?: boolean; watched?: string[]; saved?: ReturnType<typeof state> } = {}) {
  const t = surface(options.bot, options.saved);
  const user = fakeApi({ 'users.conversations': () => ({ channels: [{ id: chat, user: 'U0TESTBOT' }] }), 'conversations.info': () => ({ channel: { user: 'U0TESTBOT' } }) });
  const discovered: string[] = [];
  const controller = new AbortController();
  const channel = new SlackChannel({
    api: user.api,
    owner: t.ownerChat,
    socket: { async *signals() { yield* signals; await new Promise((resolve) => setTimeout(resolve, 5)); controller.abort(); } },
    watched: () => options.watched ?? [],
    cursors: t.state,
    now: () => 1_700_000_200_000,
    warn: (name, data) => { t.warned.push([name, data]); },
    ...(options.dms === true ? { dms: { enabled: () => true, discover: (id: string) => { discovered.push(id); return true; } } } : {}),
  });
  const seen: ChannelEvent[] = [];
  for await (const item of channel.events(controller.signal)) seen.push(item);
  return { ...t, seen, discovered, channel, user };
}

describe('SlackChannel as the owner\'s control surface', () => {
  it('passes the owner\'s own typed messages on as owner messages, never as a colleague\'s chat', async () => {
    const t = await run([{ kind: 'connected' }, event(typed())], { dms: true, watched: [chat] });
    expect(t.seen).toMatchObject([{ type: 'owner_message', message: { id: `${chat}/1700000100.000100`, senderId: owner, senderIsBot: false, text: '看下发版' } }]);
    expect(t.discovered).toEqual([]);
  });

  it('refuses words sent in the owner\'s name by a program, edited afterwards, or by anyone else (R2)', async () => {
    const t = await run([
      { kind: 'connected' },
      event(typed({ ts: '1.1', bot_id: 'B0TEST' })),
      event(typed({ ts: '1.2', app_id: 'A0TEST' })),
      event(typed({ ts: '1.3', client_msg_id: undefined })),
      event(typed({ ts: '1.4', edited: { user: owner, ts: '2.0' } })),
      event(typed({ ts: '1.5', user: 'U0TESTOTHER' })),
      event({ type: 'message', subtype: 'message_changed', channel: chat, channel_type: 'im', message: typed({ ts: '1.6' }) }),
    ]);
    expect(t.seen).toEqual([]);
    expect(t.warned.filter(([name]) => name === 'slack.owner_message_unverified').length).toBeGreaterThanOrEqual(4);
    // What was refused is never logged in words.
    expect(JSON.stringify(t.warned)).not.toContain('看下发版');
  });

  it('keeps the bot\'s own messages as history, marked as the bot\'s', async () => {
    const t = await run([{ kind: 'connected' }, event(typed({ user: 'U0TESTBOT', bot_id: 'B0TEST', client_msg_id: undefined, text: '在的' }))]);
    expect(t.seen).toMatchObject([{ type: 'owner_message', message: { senderIsBot: true, text: '在的' } }]);
  });

  it('ties a thread reply under a card to that card', async () => {
    const t = await run([{ kind: 'connected' }, event(typed({ thread_ts: '1700000050.000100' }))]);
    expect(t.seen).toMatchObject([{ message: { parentId: `${chat}/1700000050.000100` } }]);
  });

  it('reads what the owner wrote while Jarvis was away, by the same rules, once', async () => {
    const saved = state();
    const history = () => ({ messages: [typed({ ts: '1700000150.000100' }), typed({ ts: '1700000140.000100', client_msg_id: undefined, bot_id: 'B0OTHER' })] });
    const first = await run([{ kind: 'connected' }], { bot: { 'conversations.history': history }, saved });
    expect(first.seen).toMatchObject([{ type: 'owner_message', message: { id: `${chat}/1700000150.000100` } }]);
    const again = await run([{ kind: 'connected' }], { bot: { 'conversations.history': history }, saved });
    expect(again.seen).toEqual([]);
  });

  it('hands over clicks on cards in the owner\'s chat, and only there', async () => {
    const t = await run([
      { kind: 'connected' },
      clicked(),
      clicked({ container: { message_ts: '1.0', channel_id: 'C0TEST1' } }),
    ]);
    expect(t.seen).toMatchObject([{ type: 'card_action', action: { operatorId: owner, cardMessageId: `${chat}/1700000050.000100`, value: { verb: 'approve', nonce: 'n1' }, formValue: {} } }]);
  });

  it('asks for the text when the submit button is pressed with an empty box', async () => {
    const t = await run([{ kind: 'connected' }, clicked({}, 1)]);
    expect(t.seen).toEqual([]);
    expect(t.calls.find((call) => call.method === 'chat.postEphemeral')?.params).toMatchObject({ channel: chat, user: owner });
  });

  it('takes up no DM at all while it does not know which one is the owner\'s', async () => {
    const failing = { 'conversations.open': () => { throw new SlackApiError('conversations.open', 'http_503'); } };
    const t = await run([{ kind: 'connected' }, event(typed())], { dms: true, bot: failing });
    expect(t.seen).toEqual([]);
    expect(t.discovered).toEqual([]);
    expect(t.warned.map(([name]) => name)).toContain('slack.owner_chat_failed');
  });

  it('without an owner chat stays a source of colleague messages only', async () => {
    const user = fakeApi();
    const channel = new SlackChannel({ api: user.api, socket: { async *signals() { yield clicked(); } }, watched: () => [], cursors: state(), now: () => 0 });
    await expect(channel.sendOwnerCard({ card, idempotencyKey: 'k', signal })).rejects.toThrow(/not an owner surface/u);
    await expect(channel.replyToOwner({ text: 'x', replyToMessageId: `${chat}/1.0`, idempotencyKey: 'k', signal })).rejects.toThrow(/not an owner surface/u);
    expect(channel.sendOwnerFile).toBeDefined();
    expect(await channel.ownerChat(signal)).toBeNull();
  });
});
