import { describe, expect, it } from 'vitest';

import {
  buildHistoryArgs,
  parseHistoryPage,
  summarizeP01,
  type PullObservation,
} from './run.js';

const firstPage = {
  ok: true,
  data: {
    messages: [
      {
        message_id: 'om_synthetic_first',
        msg_type: 'text',
        create_time: '1000',
        sender: { id: 'ou_synthetic_sender', name: 'Synthetic Sender' },
        content: 'SYNTHETIC BODY MUST NOT LEAK',
        mentions: [
          { id: 'ou_synthetic_mention', key: '@_user_1', name: 'Synthetic' },
        ],
        reply_to: 'om_synthetic_parent',
        root_id: 'om_synthetic_root',
        thread_id: 'omt_synthetic_thread',
      },
      {
        message_id: 'om_synthetic_image',
        msg_type: 'image',
        create_time: '1001',
        sender: { id: 'ou_synthetic_sender' },
        content: '![Image](img_synthetic)',
      },
    ],
    has_more: true,
    page_token: 'synthetic-next-page',
  },
};

function observation(
  label: 'p2p' | 'group',
  run: 1 | 2,
  ids: string[],
): PullObservation {
  return {
    label,
    run,
    elapsedMs: 12,
    pageCount: 1,
    messages: ids.map((messageId, index) => ({
      messageId,
      messageType: index === 0 ? 'text' : 'image',
      createTimeType: 'string',
      senderType: 'object',
      mentionsType: index === 0 ? 'array' : 'absent',
      parentType: index === 0 ? 'string' : 'absent',
      rootType: index === 0 ? 'string' : 'absent',
      threadType: index === 0 ? 'string' : 'absent',
    })),
  };
}

describe('P01 Lark history probe', () => {
  it('builds a user-identity, bounded, no-resource history request', () => {
    expect(
      buildHistoryArgs({
        chatId: 'oc_synthetic_chat',
        start: '2026-10-25T10:00:00.000Z',
        end: '2026-10-25T10:05:00.000Z',
        pageToken: 'synthetic-next-page',
        profile: 'synthetic-profile',
      }),
    ).toEqual([
      'im',
      '+chat-messages-list',
      '--as',
      'user',
      '--chat-id',
      'oc_synthetic_chat',
      '--start',
      '2026-10-25T10:00:00.000Z',
      '--end',
      '2026-10-25T10:05:00.000Z',
      '--order',
      'asc',
      '--page-size',
      '50',
      '--no-reactions',
      '--format',
      'json',
      '--page-token',
      'synthetic-next-page',
      '--profile',
      'synthetic-profile',
    ]);
  });

  it('extracts only metadata and pagination state', () => {
    const parsed = parseHistoryPage(JSON.stringify(firstPage));
    expect(parsed).toEqual({
      hasMore: true,
      nextPageToken: 'synthetic-next-page',
      messages: [
        {
          messageId: 'om_synthetic_first',
          messageType: 'text',
          createTimeType: 'string',
          senderType: 'object',
          mentionsType: 'array',
          parentType: 'string',
          rootType: 'string',
          threadType: 'string',
        },
        {
          messageId: 'om_synthetic_image',
          messageType: 'image',
          createTimeType: 'string',
          senderType: 'object',
          mentionsType: 'absent',
          parentType: 'absent',
          rootType: 'absent',
          threadType: 'absent',
        },
      ],
    });
    expect(JSON.stringify(parsed)).not.toContain('SYNTHETIC BODY');
    expect(JSON.stringify(parsed)).not.toContain('ou_synthetic');
    expect(JSON.stringify(parsed)).not.toContain('img_synthetic');
  });

  it('reports duplicates, required fields, message types and latency without IDs', () => {
    const result = summarizeP01([
      observation('p2p', 1, ['om_a', 'om_b']),
      observation('p2p', 2, ['om_c']),
      observation('group', 1, ['om_d']),
      observation('group', 2, ['om_d', 'om_e']),
    ]);

    expect(result.verdict.passed).toBe(false);
    expect(result.totals).toEqual({
      messageCount: 6,
      uniqueMessageCount: 5,
      duplicateCount: 1,
      missingRequiredFieldCount: 0,
      p2pCount: 3,
      groupCount: 3,
      textCount: 4,
      imageCount: 2,
      mentionCount: 4,
      parentReferenceCount: 4,
      threadReferenceCount: 4,
      maxSinglePullMs: 12,
    });
    expect(JSON.stringify(result)).not.toMatch(/om_[a-e]/u);
  });

  it('rejects malformed or unsuccessful CLI output without echoing it', () => {
    expect(() => parseHistoryPage('{"ok":false,"error":{"message":"secret"}}'))
      .toThrow('lark-cli history request failed');
    expect(() => parseHistoryPage('not-json')).toThrow(
      'lark-cli returned invalid JSON',
    );
  });
});
