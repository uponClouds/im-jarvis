import { describe, expect, it } from 'vitest';

import {
  buildCard,
  buildSendCases,
  evaluateP03,
  parseSendResult,
  type SendObservation,
} from './run.js';

describe('P03 Lark send rendering probe', () => {
  it('builds a Card 2.0 payload with a right-aligned grey Agent Reply footer', () => {
    const card = buildCard();
    expect(card.schema).toBe('2.0');
    expect(card.config.width_mode).toBe('default');
    expect(card.header.template).toBe('blue');
    const serialized = JSON.stringify(card);
    expect(serialized).toContain('Agent Reply');
    expect(serialized).toContain('grey');
    expect(serialized).toContain('"text_align":"right"');
    expect(serialized).not.toContain('behaviors');
  });

  it('builds three user-identity sends with distinct idempotency keys', () => {
    const cases = buildSendCases(
      'oc_synthetic_test_chat',
      'synthetic-run',
      'synthetic-profile',
    );
    expect(cases.map((item) => item.kind)).toEqual([
      'plain_text',
      'rich_text',
      'interactive_card',
    ]);
    for (const item of cases) {
      expect(item.args).toContain('--as');
      expect(item.args).toContain('user');
      expect(item.args).toContain('--idempotency-key');
      expect(item.args).toContain('oc_synthetic_test_chat');
      expect(item.args.at(-2)).toBe('--profile');
      expect(item.args.at(-1)).toBe('synthetic-profile');
    }
    const keys = cases.map(
      (item) => item.args[item.args.indexOf('--idempotency-key') + 1],
    );
    expect(new Set(keys).size).toBe(3);
  });

  it('parses success without returning message or chat IDs', () => {
    const parsed = parseSendResult(
      '{"ok":true,"data":{"message_id":"om_synthetic","chat_id":"oc_synthetic"}}',
    );
    expect(parsed).toEqual({ sent: true });
    expect(JSON.stringify(parsed)).not.toMatch(/o[mc]_synthetic/u);
    expect(() =>
      parseSendResult('{"ok":false,"error":{"message":"sensitive"}}'),
    ).toThrow('lark-cli send request failed');
  });

  it('requires all three sends while leaving visual confirmation to OWNER', () => {
    const passed: SendObservation[] = [
      { kind: 'plain_text', sent: true, elapsedMs: 10 },
      { kind: 'rich_text', sent: true, elapsedMs: 11 },
      { kind: 'interactive_card', sent: true, elapsedMs: 12 },
    ];
    expect(evaluateP03(passed)).toEqual({
      automatedPassed: true,
      ownerDisplayConfirmationRequired: true,
      failures: [],
    });
    expect(
      evaluateP03([{ ...passed[0]!, sent: false }, ...passed.slice(1)])
        .automatedPassed,
    ).toBe(false);
  });
});
