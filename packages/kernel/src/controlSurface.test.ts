import { describe, expect, it } from 'vitest';
import { RoutedChannel } from './channels.ts';
import { Engine } from './engine.ts';
import type { EngineConfig } from './engine.ts';
import { Store } from './store.ts';
import { FakeChannel, emptyHub, makeMessage } from './testing.ts';
import { OwnerCardExpiredError } from './types.ts';
import type { Brain, ChannelEvent, OwnerCard, OwnerDecision } from './types.ts';

const owner = 'ou_test_owner';
const ownerOnSlack = 'U0TESTOWNER';
const dm = 'oc_test_dm';
const larkChat = 'oc_test_owner_bot';
const slackChat = 'D0TESTBOT';
const signal = new AbortController().signal;
const card: OwnerCard = { title: 't', tone: 'info', sections: [], buttons: [] };

function scripted(events: ChannelEvent[]): FakeChannel {
  const channel = new FakeChannel();
  channel.events = async function* replay() {
    for (const event of events) yield event;
  };
  return channel;
}

const slackIds = {
  platformOf: (conversationId: string) => (/^[CDG]0/u.test(conversationId) ? 'slack' as const : 'lark' as const),
  platformOfMessage: (messageId: string) => (messageId.includes('/') ? 'slack' as const : 'lark' as const),
  ownerAliases: new Map([[ownerOnSlack, owner]]),
};

describe('RoutedChannel with the owner\'s controls on Slack', () => {
  it('sends everything owner-facing to Slack and nothing to Lark', async () => {
    const lark = new FakeChannel();
    const slack = new FakeChannel();
    const routed = new RoutedChannel({ lark, others: { slack }, control: 'slack', ...slackIds });
    await routed.sendOwnerCard({ card, idempotencyKey: 'c1', signal });
    await routed.updateOwnerCard({ messageId: `${slackChat}/1.0`, card, signal });
    await routed.replyToOwner({ text: '在', replyToMessageId: `${slackChat}/1.0`, idempotencyKey: 'o1', signal });
    await routed.sendOwnerFile({ name: 'a.csv', data: Buffer.from('a'), idempotencyKey: 'f1', signal });
    await routed.addReaction({ messageId: `${slackChat}/1.0`, emoji: 'eyes', asBot: true, signal });
    expect([slack.cards.length, slack.updates.length, slack.ownerReplies.length, slack.ownerFiles.length, slack.reactions.length]).toEqual([1, 1, 1, 1, 1]);
    expect([lark.cards.length, lark.updates.length, lark.ownerReplies.length, lark.ownerFiles.length, lark.reactions.length]).toEqual([0, 0, 0, 0, 0]);
  });

  it('takes owner messages and card clicks from Slack only, with the operator known by the one owner ID (R2)', async () => {
    const click = (eventId: string, operatorId: string): ChannelEvent => ({ type: 'card_action', action: { eventId, operatorId, cardMessageId: 'x', value: {}, formValue: {} } });
    const lark = scripted([
      { type: 'message', message: makeMessage({ id: 'om_1', conversationId: dm }) },
      { type: 'owner_message', message: makeMessage({ id: 'om_o1', conversationId: larkChat, senderId: owner }) },
      click('lark', owner),
    ]);
    const slack = scripted([
      { type: 'owner_message', message: makeMessage({ id: `${slackChat}/1.0`, conversationId: slackChat, senderId: ownerOnSlack }) },
      click('slack', ownerOnSlack),
      click('stranger', 'U0TESTOTHER'),
    ]);
    const routed = new RoutedChannel({ lark, others: { slack }, control: 'slack', ...slackIds });
    const seen: ChannelEvent[] = [];
    for await (const event of routed.events(signal)) seen.push(event);
    // Lark's colleague messages still come through; its owner messages and clicks no longer count.
    expect(seen.filter((event) => event.type === 'message')).toHaveLength(1);
    expect(seen.filter((event) => event.type === 'owner_message')).toMatchObject([{ message: { conversationId: slackChat, senderId: owner } }]);
    expect(seen.flatMap((event) => (event.type === 'card_action' ? [[event.action.eventId, event.action.operatorId]] : []))).toEqual([
      ['slack', owner],
      ['stranger', 'U0TESTOTHER'],
    ]);
  });

  it('runs without Lark at all, and outlives a failing Lark stream', async () => {
    const message: ChannelEvent = { type: 'message', message: makeMessage({ id: 'C0TEST1/1.0', conversationId: 'C0TEST1' }) };
    const alone = new RoutedChannel({ others: { slack: scripted([message]) }, control: 'slack', ...slackIds });
    const seen: ChannelEvent[] = [];
    for await (const event of alone.events(signal)) seen.push(event);
    expect(seen).toHaveLength(1);
    expect(alone.userLogin).toBeUndefined();
    await expect(alone.reply({ conversationId: dm, text: '好', idempotencyKey: 'k', signal })).rejects.toThrow(/lark is not set up/u);

    const broken = new FakeChannel();
    broken.events = async function* fail() { throw new Error('lark is gone'); };
    const errors: string[] = [];
    const both = new RoutedChannel({ lark: broken, others: { slack: scripted([message]) }, control: 'slack', ...slackIds, onError: (platform) => { errors.push(platform); } });
    const after: ChannelEvent[] = [];
    for await (const event of both.events(signal)) after.push(event);
    expect(after).toHaveLength(1);
    expect(errors).toEqual(['lark']);
  });
});

class Script implements Brain {
  run = async () => ({ kind: 'reply' as const, draft: '周五发', confidence: 0.9, riskHint: 0 as const, summary: '问发版时间' });
  runOwnerTask = async (): Promise<OwnerDecision> => ({ kind: 'respond', text: '在的', summary: 's' });
}

/** Slack as the engine sees it: knows its own cards only, and where the owner's chat is. */
class SlackSide extends FakeChannel {
  chatError: Error | null = null;
  cardError: Error | null = null;
  #sent = 0;

  ownerChat = async (): Promise<string> => {
    if (this.chatError !== null) throw this.chatError;
    return slackChat;
  };

  override async sendOwnerCard(input: { card: OwnerCard; idempotencyKey: string }) {
    if (this.cardError !== null) throw this.cardError;
    this.#sent += 1;
    const messageId = `${slackChat}/${this.#sent}.0`;
    this.cards.push({ messageId, card: input.card });
    return { messageId };
  }

  override async updateOwnerCard(input: { messageId: string; card: OwnerCard }) {
    if (!input.messageId.startsWith(slackChat)) throw new OwnerCardExpiredError('not a Slack message');
    await super.updateOwnerCard(input);
  }
}

function harness() {
  const store = Store.open(':memory:');
  const config: EngineConfig = {
    owner: { id: owner, name: '主人', aliases: [] },
    mode: 'ask',
    conversations: new Map([[dm, { kind: 'p2p' as const, name: '与同事甲的私聊' }]]),
    reportAllDecisions: false,
    approvalTtlMs: 60_000,
    autoConfidenceThreshold: 0.8,
    ownerActiveWindowMs: 0,
    historyWindowMs: 86_400_000,
    retentionMs: 7 * 86_400_000,
    maxClarifyRounds: 3,
    replyMark: 'Agent Reply',
    brainGrant: [],
    ackEmoji: 'Get',
    slackAckEmoji: 'eyes',
    concurrency: 2,
    loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
    repos: [],
    maxDelegations: 2,
    workerTimeoutMs: 60_000,
  };
  let ids = 0;
  const start = (channel: FakeChannel, controlPlatform: 'lark' | 'slack') => new Engine({
    store, channel, brain: new Script(), hub: emptyHub, workers: [], now: () => 10_000, newId: () => `id${(ids += 1)}`,
    log: { info() {}, warn() {}, error() {} }, config: { ...config, controlPlatform },
  });
  return { store, start };
}

async function onLark() {
  const h = harness();
  const lark = new FakeChannel();
  const engine = h.start(lark, 'lark');
  await engine.syncControlCard();
  await engine.handle({ type: 'message', message: makeMessage({ id: 'om_1', conversationId: dm, createdAt: 9_000 }) });
  await engine.idle();
  await engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_o1', conversationId: larkChat, senderId: owner, createdAt: 9_500, text: '在吗' }) });
  await engine.idle();
  const pending = h.store.pendingApprovals();
  expect(pending).toHaveLength(1);
  return { ...h, lark, pending: pending[0]! };
}

describe('moving the owner\'s controls to another platform', () => {
  it('sends what still waits for the owner again on Slack, and only the new card decides (R2, R4)', async () => {
    const t = await onLark();
    const slack = new SlackSide();
    const engine = t.start(slack, 'slack');
    await engine.syncControlSurface();
    await engine.syncControlCard();
    expect(slack.cards.map((sent) => sent.card.title)).toEqual(['回复审批 · 与同事甲的私聊', 'Jarvis 控制面板']);
    const moved = t.store.getApproval(t.pending.id);
    expect(moved).toMatchObject({ status: 'pending', hash: t.pending.hash, cardMessageId: slack.cards[0]?.messageId });

    const approve = async (eventId: string, cardMessageId: string) => {
      await engine.handle({ type: 'card_action', action: { eventId, operatorId: owner, cardMessageId, value: slack.cards[0]?.card.buttons[0]?.value ?? {}, formValue: {} } });
      await engine.idle();
    };
    await approve('old', t.pending.cardMessageId ?? '');
    expect(slack.replies).toEqual([]);
    await approve('new', slack.cards[0]?.messageId ?? '');
    expect(slack.replies).toMatchObject([{ conversationId: dm, text: '周五发' }]);
  });

  it('does it once: a second start on the same platform sends nothing again', async () => {
    const t = await onLark();
    const slack = new SlackSide();
    const engine = t.start(slack, 'slack');
    await engine.syncControlSurface();
    const count = slack.cards.length;
    await engine.syncControlSurface();
    await t.start(slack, 'slack').syncControlSurface();
    expect(slack.cards).toHaveLength(count);
  });

  it('moves the owner\'s chat with its history, so owner tasks carry on there', async () => {
    const t = await onLark();
    const slack = new SlackSide();
    const engine = t.start(slack, 'slack');
    await engine.syncControlSurface();
    expect(t.store.getSetting('jarvis.owner_chat')).toBe(slackChat);
    expect(t.store.getMessage('om_o1')?.conversationId).toBe(slackChat);
    await engine.handle({ type: 'owner_message', message: makeMessage({ id: `${slackChat}/9.0`, conversationId: slackChat, senderId: owner, createdAt: 10_000, text: '还在吗' }) });
    await engine.idle();
    expect(slack.ownerReplies).toMatchObject([{ text: '在的', replyToMessageId: `${slackChat}/9.0` }]);
    // The bot's «got it» uses Slack's own emoji there.
    expect(slack.reactions.find((reaction) => reaction.op === 'add')).toMatchObject({ asBot: true, emoji: 'eyes' });
  });

  it('tries again on the next tick when Slack could not be reached, losing no approval', async () => {
    const t = await onLark();
    const slack = new SlackSide();
    slack.chatError = new Error('offline');
    const engine = t.start(slack, 'slack');
    await engine.syncControlSurface();
    expect(t.store.getSetting('jarvis.owner_chat')).toBe(larkChat);
    slack.chatError = null;
    slack.cardError = new Error('offline');
    await engine.syncControlSurface();
    expect(t.store.getApproval(t.pending.id)?.status).toBe('pending');
    expect(slack.cards).toEqual([]);
    slack.cardError = null;
    await engine.tick();
    await engine.idle();
    expect(slack.cards.filter((sent) => sent.card.title.startsWith('回复审批'))).toHaveLength(1);
  });

  it('stops trying to update a decided card the new platform does not have', async () => {
    const t = await onLark();
    t.store.resolveApproval(t.pending.id, 'rejected', 10_000);
    expect(t.store.unsyncedApprovals()).toHaveLength(1);
    const engine = t.start(new SlackSide(), 'slack');
    await engine.tick();
    expect(t.store.unsyncedApprovals()).toEqual([]);
  });

  it('sends open confirmations and due reminders again too', async () => {
    const t = await onLark();
    const watch = { nonce: 'n1', card: { ...card, title: '开始监听群聊？', buttons: [{ label: '要', style: 'primary', value: { verb: 'approve', nonce: 'n1' } }] } };
    t.store.setSetting('watch.card.om_card_9', JSON.stringify(watch));
    t.store.setSetting('topic.proposal.last', '123');
    const slack = new SlackSide();
    await t.start(slack, 'slack').syncControlSurface();
    const resent = slack.cards.find((sent) => sent.card.title === '开始监听群聊？');
    expect(resent).toBeDefined();
    expect(t.store.getSetting('watch.card.om_card_9')).toBe('');
    expect(JSON.parse(t.store.getSetting(`watch.card.${resent?.messageId}`) ?? 'null')).toEqual(watch);
    expect(t.store.getSetting('topic.proposal.last')).toBe('123');
  });

  it('takes only the newest topic proposal along, not every one that was never answered', async () => {
    const t = await onLark();
    const proposal = (n: number) => JSON.stringify({ nonce: `n${n}`, name: `主题 ${n}`, conversations: [], repos: [], card: { ...card, title: `建议新建主题 · 主题 ${n}` } });
    for (const n of [1, 2, 3]) t.store.setSetting(`topic.proposal.om_card_${n}`, proposal(n));
    const slack = new SlackSide();
    await t.start(slack, 'slack').syncControlSurface();
    const resent = slack.cards.filter((sent) => sent.card.title.startsWith('建议新建主题'));
    expect(resent.map((sent) => sent.card.title)).toEqual(['建议新建主题 · 主题 3']);
    const waiting = t.store.settingsWithPrefix('topic.proposal.').filter((saved) => saved.value.startsWith('{'));
    expect(waiting.map((saved) => saved.key)).toEqual([`topic.proposal.${resent[0]?.messageId}`]);
  });
});
