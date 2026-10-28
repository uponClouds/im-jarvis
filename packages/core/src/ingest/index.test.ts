import { describe, expect, it } from 'vitest';

import {
  BoundedIngestBuffer,
  type IngestMessage,
} from './index.js';

function message(
  id: string,
  overrides: Partial<IngestMessage> = {},
): IngestMessage {
  return {
    platform: 'lark',
    messageId: id,
    conversationId: 'oc_synthetic_chat',
    conversationType: 'group',
    senderId: 'ou_synthetic_sender',
    senderIsBot: false,
    senderTenant: 'tenant_synthetic',
    messageType: 'text',
    text: `synthetic body ${id}`,
    mentions: [],
    timestamp: 1_000,
    ...overrides,
  };
}

describe('BoundedIngestBuffer', () => {
  function testBotBuffer(blacklistedConversationIds: string[] = []) {
    return new BoundedIngestBuffer({
      ownerId: 'ou_synthetic_owner',
      botIds: ['cli_synthetic_first'],
      testBotAllowlist: [{
        conversationId: 'oc_synthetic_test',
        botIds: ['cli_synthetic_first', 'cli_synthetic_second'],
      }, {
        conversationId: 'oc_synthetic_other',
        botIds: ['cli_synthetic_third'],
      }],
      blacklistedConversationIds,
      debounceMs: 0,
      maxMessagesPerBatch: 4,
      maxOpenBatches: 4,
    });
  }

  function testBotMessage(overrides: Partial<IngestMessage> = {}) {
    return message('om_synthetic_test', {
      conversationId: 'oc_synthetic_test',
      senderId: 'cli_synthetic_first',
      senderIsBot: true,
      mentions: [{ id: 'ou_synthetic_owner', key: '@_user_1' }],
      ...overrides,
    });
  }

  it.each(['cli_synthetic_first', 'cli_synthetic_second'])(
    'accepts an owner mention from allowed test Bot %s without losing Bot identity',
    (senderId) => {
      const result = testBotBuffer().push(testBotMessage({ senderId }), 1_000);
      expect(result.accepted).toBe(true);
      expect(result.ready[0]?.messages[0]).toMatchObject({ senderId, senderIsBot: true });
    },
  );

  it.each([
    { senderId: 'cli_synthetic_unlisted' },
    { conversationId: 'oc_synthetic_other' },
    { senderId: 'cli_synthetic_third' },
    { conversationType: 'p2p' as const },
    { platform: 'synthetic-other-platform' },
    { mentions: [] },
    { mentions: [], text: '@ou_synthetic_owner plain text is not a mention' },
    { mentions: [{ id: 'ou_synthetic_someone_else', key: '@_user_1' }] },
  ])('keeps a test Bot filtered outside its exact scope: %j', (overrides) => {
    expect(testBotBuffer().push(testBotMessage(overrides), 1_000)).toEqual({
      accepted: false, reason: 'bot', ready: [],
    });
  });

  it('does not let test Bot permission override a blocked conversation or owner exclusion', () => {
    expect(testBotBuffer(['oc_synthetic_test']).push(testBotMessage(), 1_000))
      .toEqual({ accepted: false, reason: 'blacklist', ready: [] });
    expect(testBotBuffer().push(testBotMessage({ senderId: 'ou_synthetic_owner' }), 1_000))
      .toEqual({ accepted: false, reason: 'owner', ready: [] });
  });

  it.each(['cli_synthetic_first', 'cli_synthetic_second'])(
    'retains configured Bot identity when the upstream type is missing: %s',
    (senderId) => {
      const buffer = testBotBuffer();
      const input = testBotMessage({ senderId, senderIsBot: false });
      expect(buffer.push(input, 1_000).ready[0]?.messages[0]?.senderIsBot).toBe(true);
      expect(input.senderIsBot).toBe(false);
      expect(buffer.push({ ...input, conversationId: 'oc_synthetic_other' }, 1_000))
        .toEqual({ accepted: false, reason: 'bot', ready: [] });
    },
  );

  it('excludes owner, bot and blacklisted conversation messages', () => {
    const buffer = new BoundedIngestBuffer({
      ownerId: 'ou_synthetic_owner',
      botIds: ['cli_synthetic_bot'],
      blacklistedConversationIds: ['oc_synthetic_blocked'],
      debounceMs: 1_000,
      maxMessagesPerBatch: 4,
      maxOpenBatches: 4,
    });

    expect(
      buffer.push(
        message('om_owner', { senderId: 'ou_synthetic_owner' }),
        1_000,
      ),
    ).toEqual({ accepted: false, reason: 'owner', ready: [] });
    expect(
      buffer.push(message('om_bot', { senderIsBot: true }), 1_000),
    ).toEqual({ accepted: false, reason: 'bot', ready: [] });
    expect(
      buffer.push(
        message('om_known_bot', { senderId: 'cli_synthetic_bot' }),
        1_000,
      ),
    ).toEqual({ accepted: false, reason: 'bot', ready: [] });
    expect(
      buffer.push(
        message('om_blocked', {
          conversationId: 'oc_synthetic_blocked',
        }),
        1_000,
      ),
    ).toEqual({ accepted: false, reason: 'blacklist', ready: [] });
    expect(buffer.size).toBe(0);
  });

  it('debounces only the same conversation and sender in a fixed window', () => {
    const buffer = new BoundedIngestBuffer({
      ownerId: 'ou_synthetic_owner',
      botIds: [],
      blacklistedConversationIds: [],
      debounceMs: 1_000,
      maxMessagesPerBatch: 4,
      maxOpenBatches: 4,
    });

    expect(buffer.push(message('om_a'), 1_000)).toMatchObject({
      accepted: true,
      ready: [],
    });
    expect(buffer.push(message('om_b'), 1_999)).toMatchObject({
      accepted: true,
      ready: [],
    });
    expect(
      buffer.push(
        message('om_other', { senderId: 'ou_synthetic_other' }),
        1_999,
      ),
    ).toMatchObject({ accepted: true, ready: [] });
    expect(buffer.flushDue(2_000)).toEqual([
      expect.objectContaining({
        key: '["lark","oc_synthetic_chat","ou_synthetic_sender"]',
        messages: [
          expect.objectContaining({ messageId: 'om_a' }),
          expect.objectContaining({ messageId: 'om_b' }),
        ],
      }),
    ]);
    expect(buffer.size).toBe(1);
  });

  it('flushes at message and open-batch bounds without dropping data', () => {
    const buffer = new BoundedIngestBuffer({
      ownerId: 'ou_synthetic_owner',
      botIds: [],
      blacklistedConversationIds: [],
      debounceMs: 10_000,
      maxMessagesPerBatch: 2,
      maxOpenBatches: 1,
    });

    buffer.push(message('om_a'), 1_000);
    expect(buffer.push(message('om_b'), 1_001).ready).toEqual([
      expect.objectContaining({
        messages: [
          expect.objectContaining({ messageId: 'om_a' }),
          expect.objectContaining({ messageId: 'om_b' }),
        ],
      }),
    ]);
    buffer.push(message('om_c'), 1_002);
    expect(
      buffer.push(
        message('om_d', { conversationId: 'oc_synthetic_second' }),
        1_003,
      ).ready,
    ).toEqual([
      expect.objectContaining({
        messages: [expect.objectContaining({ messageId: 'om_c' })],
      }),
    ]);
    expect(buffer.flushAll()).toEqual([
      expect.objectContaining({
        messages: [expect.objectContaining({ messageId: 'om_d' })],
      }),
    ]);
    expect(buffer.size).toBe(0);
  });
});
