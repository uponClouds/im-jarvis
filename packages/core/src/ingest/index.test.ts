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
