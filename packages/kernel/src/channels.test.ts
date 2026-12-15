import { describe, expect, it } from 'vitest';
import { RoutedChannel } from './channels.ts';
import { FakeChannel, makeMessage } from './testing.ts';
import { DeliveryRejectedError } from './types.ts';
import type { ChannelEvent, OwnerCard } from './types.ts';

const owner = 'ou_test_owner';
const ownerOnSlack = 'U0TESTOWNER';
const card: OwnerCard = { title: 't', tone: 'info', sections: [], buttons: [] };

function scripted(events: ChannelEvent[]): FakeChannel {
  const channel = new FakeChannel();
  channel.events = async function* replay() {
    for (const event of events) yield event;
  };
  return channel;
}

function setup(larkEvents: ChannelEvent[] = [], slackEvents: ChannelEvent[] = []) {
  const lark = scripted(larkEvents);
  const slack = scripted(slackEvents);
  const routed = new RoutedChannel({
    lark,
    others: { slack },
    platformOf: (conversationId) => (conversationId.startsWith('C0') || conversationId.startsWith('D0') ? 'slack' : 'lark'),
    platformOfMessage: (messageId) => (messageId.includes('/') ? 'slack' : 'lark'),
    ownerAliases: new Map([[ownerOnSlack, owner]]),
  });
  return { lark, slack, routed };
}

const signal = new AbortController().signal;

describe('RoutedChannel', () => {
  it('sends replies, reactions and reads to the platform the conversation or message is on', async () => {
    const { lark, slack, routed } = setup();
    await routed.reply({ conversationId: 'C0TEST1', text: '好', idempotencyKey: 'k1', signal });
    await routed.reply({ conversationId: 'oc_test_dm', text: '好', idempotencyKey: 'k2', signal });
    expect(slack.replies.map((r) => r.conversationId)).toEqual(['C0TEST1']);
    expect(lark.replies.map((r) => r.conversationId)).toEqual(['oc_test_dm']);

    await routed.addReaction({ messageId: 'C0TEST1/1700000000.000100', emoji: 'eyes', signal });
    await routed.removeReaction({ messageId: 'om_test_1', reactionId: 'r1', signal });
    expect(slack.reactions.map((r) => r.op)).toEqual(['add']);
    expect(lark.reactions.map((r) => r.op)).toEqual(['remove']);

    slack.historyMessages = [makeMessage({ id: 'C0TEST1/1', conversationId: 'C0TEST1', senderId: ownerOnSlack, mentions: [{ id: ownerOnSlack }] })];
    const history = await routed.history({ conversationId: 'C0TEST1', sinceMs: 0, signal });
    // The owner's Slack ID becomes the one ID the kernel knows the owner by.
    expect(history[0]).toMatchObject({ senderId: owner, mentions: [{ id: owner }] });
  });

  it('sends files to the conversation\'s platform and the owner\'s files to Lark; refuses where a platform cannot', async () => {
    const { lark, slack, routed } = setup();
    const data = Buffer.from('a,b');
    await routed.sendFile?.({ conversationId: 'C0TEST1', afterMessageId: 'C0TEST1/1', inThread: true, name: 'a.csv', data, idempotencyKey: 'f1', signal });
    await routed.sendOwnerFile?.({ name: 'a.csv', data, idempotencyKey: 'f2', signal });
    expect(slack.files.map((f) => f.conversationId)).toEqual(['C0TEST1']);
    expect(lark.ownerFiles.map((f) => f.name)).toEqual(['a.csv']);
    (slack as { sendFile?: unknown }).sendFile = undefined;
    await expect(routed.sendFile?.({ conversationId: 'C0TEST1', afterMessageId: 'C0TEST1/1', inThread: true, name: 'a.csv', data, idempotencyKey: 'f3', signal }))
      .rejects.toBeInstanceOf(DeliveryRejectedError);
  });

  it('keeps everything owner-facing on Lark: cards, owner replies, login', async () => {
    const { lark, slack, routed } = setup();
    await routed.sendOwnerCard({ card, idempotencyKey: 'c1', signal });
    await routed.updateOwnerCard({ messageId: 'om_card', card, signal });
    await routed.replyToOwner({ text: '在', replyToMessageId: 'om_o1', idempotencyKey: 'o1', signal });
    expect(lark.cards).toHaveLength(1);
    expect(lark.updates).toHaveLength(1);
    expect(lark.ownerReplies).toHaveLength(1);
    expect([slack.cards, slack.updates, slack.ownerReplies]).toEqual([[], [], []]);
    expect(routed.userLogin).toBe(lark.userLogin);
  });

  it('merges both platforms\' messages, maps the owner\'s Slack ID, and takes owner events from Lark only (R2)', async () => {
    const fromLark: ChannelEvent[] = [
      { type: 'message', message: makeMessage({ id: 'om_1', conversationId: 'oc_test_dm' }) },
      { type: 'owner_message', message: makeMessage({ id: 'om_o1', conversationId: 'oc_test_owner_bot', senderId: owner }) },
    ];
    const fromSlack: ChannelEvent[] = [
      { type: 'message', message: makeMessage({ id: 'C0TEST1/1', conversationId: 'C0TEST1', senderId: ownerOnSlack, text: '我来看' }) },
      // Anything owner-facing coming from Slack is not an instruction source: dropped.
      { type: 'owner_message', message: makeMessage({ id: 'C0TEST1/2', conversationId: 'C0TEST1', senderId: ownerOnSlack }) },
      { type: 'card_action', action: { eventId: 'e1', operatorId: ownerOnSlack, cardMessageId: 'x', value: {}, formValue: {} } },
    ];
    const { routed } = setup(fromLark, fromSlack);
    const seen: ChannelEvent[] = [];
    for await (const event of routed.events(signal)) seen.push(event);
    expect(seen.map((event) => event.type).sort()).toEqual(['message', 'message', 'owner_message']);
    const slackMessage = seen.find((event) => event.type === 'message' && event.message.conversationId === 'C0TEST1');
    expect(slackMessage).toMatchObject({ message: { senderId: owner } });
    expect(seen.find((event) => event.type === 'owner_message')).toMatchObject({ message: { id: 'om_o1' } });
  });

  it('searches groups on every platform that can', async () => {
    const { lark, slack, routed } = setup();
    lark.searchGroups = async () => [{ id: 'oc_test_g', name: '测试群' }];
    slack.searchGroups = async () => [{ id: 'C0TESTG', name: 'test-channel' }];
    expect(await routed.searchGroups?.({ query: 'test', signal })).toEqual([
      { id: 'oc_test_g', name: '测试群', platform: 'lark' },
      { id: 'C0TESTG', name: 'test-channel', platform: 'slack' },
    ]);
  });
});
