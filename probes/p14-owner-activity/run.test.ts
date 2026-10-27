import { describe, expect, it } from 'vitest';

import {
  buildHistoryArgs,
  evaluateP14,
  ownerActivity,
  parseMessages,
  type P14Evidence,
} from './run.js';

describe('P14 owner activity probe', () => {
  it('builds a bounded raw user-identity history request with second timestamps', () => {
    expect(
      buildHistoryArgs(
        'oc_synthetic_test_chat',
        '2026-10-25T10:00:00.000Z',
        'synthetic-profile',
      ),
    ).toEqual([
      'api',
      'GET',
      '/open-apis/im/v1/messages',
      '--as',
      'user',
      '--params',
      JSON.stringify({
        container_id_type: 'chat',
        container_id: 'oc_synthetic_test_chat',
        start_time: '1792922400',
        sort_type: 'ByCreateTimeAsc',
        page_size: 50,
      }),
      '--format',
      'json',
      '--profile',
      'synthetic-profile',
    ]);
  });

  it('parses only message, sender and timestamp identifiers', () => {
    const parsed = parseMessages(
      JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              message_id: 'om_synthetic',
              create_time: '1792922400',
              sender: { id: 'ou_synthetic_owner', name: 'Synthetic Owner' },
              content: 'SYNTHETIC BODY MUST NOT LEAK',
            },
          ],
        },
      }),
    );
    expect(parsed).toEqual([
      {
        messageId: 'om_synthetic',
        senderId: 'ou_synthetic_owner',
        createTimeMs: 1_792_922_400_000,
      },
    ]);
    expect(JSON.stringify(parsed)).not.toContain('SYNTHETIC BODY');
    expect(JSON.stringify(parsed)).not.toContain('Synthetic Owner');
  });

  it('uses an inclusive boundary exactly fifteen minutes old', () => {
    const messages = [
      {
        messageId: 'om_synthetic',
        senderId: 'ou_synthetic_owner',
        createTimeMs: 1_000_000,
      },
    ];
    expect(ownerActivity(messages, 'ou_synthetic_owner', 999_999)).toBe(true);
    expect(ownerActivity(messages, 'ou_synthetic_owner', 1_000_000)).toBe(true);
    expect(ownerActivity(messages, 'ou_synthetic_owner', 1_000_001)).toBe(false);
    expect(ownerActivity(messages, 'ou_other', 999_999)).toBe(false);
  });

  it('requires active, inactive and exact boundary outcomes', () => {
    const evidence: P14Evidence = {
      ownerMessageObserved: true,
      activeCase: true,
      inactiveCase: false,
      exactBoundaryCase: true,
      windowMs: 900_000,
      queryElapsedMs: 35,
    };
    expect(evaluateP14(evidence)).toEqual({ passed: true });
    expect(evaluateP14({ ...evidence, exactBoundaryCase: false }).passed).toBe(
      false,
    );
    expect(evaluateP14({ ...evidence, inactiveCase: true }).passed).toBe(false);
  });

  it('rejects malformed CLI output without echoing it', () => {
    expect(() => parseMessages('not-json')).toThrow(
      'lark-cli returned invalid history JSON',
    );
    expect(() =>
      parseMessages('{"ok":false,"error":{"message":"secret"}}'),
    ).toThrow('lark-cli history request failed');
  });
});
