import { describe, expect, it } from 'vitest';

import { conversationPromptData } from './context.js';
import type { IngestMessage } from './index.js';

function message(id: string, timestamp: number, text = id): IngestMessage {
  return { platform: 'lark', messageId: id, conversationId: 'oc_synthetic_group', conversationType: 'group',
    senderId: 'ou_synthetic_requester', senderIsBot: false, senderTenant: 'synthetic',
    messageType: 'text', text, mentions: [], timestamp };
}

describe('conversation prompt boundary', () => {
  it('orders current and historical messages and expresses references using local labels', () => {
    const data = conversationPromptData({ key: 'synthetic', openedAt: 100, dueAt: 100,
      messages: [message('om_synthetic_last', 100), { ...message('om_synthetic_first', 90), parentId: 'om_synthetic_quoted' }],
      context: { incomplete: false, messages: [message('om_synthetic_quoted', 80)] },
    }, 'ou_synthetic_owner');
    expect(data.currentRequest.map((item) => item.timestamp)).toEqual([
      new Date(90).toISOString(), new Date(100).toISOString(),
    ]);
    expect(data.currentRequest[0]?.inReplyTo).toBe('message_1');
  });

  it('prioritizes a quoted older message over busy recent history under the text budget', () => {
    const current = { ...message('om_synthetic_current', 1_000, 'Synthetic current request'), parentId: 'om_synthetic_quote' };
    const history = Array.from({ length: 80 }, (_, index) => message(`om_synthetic_${index}`, 100 + index, 'x'.repeat(3_000)));
    history.push(message('om_synthetic_quote', 1, 'Synthetic older quoted requirement'));
    const data = conversationPromptData({ key: 'synthetic', openedAt: 1_000, dueAt: 1_000,
      messages: [current], context: { incomplete: false, messages: history } }, 'ou_synthetic_owner');
    expect(data.conversationHistory[0]?.text).toBe('Synthetic older quoted requirement');
    expect(data.currentRequest[0]?.text).toBe('Synthetic current request');
    expect(data.incomplete).toBe(true);
    expect([...data.conversationHistory, ...data.currentRequest].reduce((sum, item) => sum + (item.text?.length ?? 0), 0))
      .toBeLessThanOrEqual(24_000);
  });

  it('does not include foreign, future or duplicate trigger records and signals missing references', () => {
    const current = { ...message('om_synthetic_current', 100), parentId: 'om_synthetic_missing' };
    const data = conversationPromptData({ key: 'synthetic', openedAt: 100, dueAt: 100,
      messages: [current], context: { incomplete: false, messages: [current,
        { ...message('om_synthetic_foreign', 50), conversationId: 'oc_synthetic_other' },
        message('om_synthetic_future', 101),
      ] } }, 'ou_synthetic_owner');
    expect(data.conversationHistory).toEqual([]);
    expect(data.incomplete).toBe(true);
    expect(data.currentRequest[0]?.inReplyTo).toBeNull();
  });
});
