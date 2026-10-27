import { describe, expect, it } from 'vitest';

import {
  CallbackGate,
  buildApprovalCard,
  buildListenerArgs,
  buildSendArgs,
  evaluateP05,
  parseCallbackLine,
  type P05Evidence,
} from './run.js';

describe('P05 Lark card callback probe', () => {
  it('builds a Card 2.0 approval card with nonce-bound callbacks', () => {
    const card = buildApprovalCard('synthetic-nonce');
    expect(card.schema).toBe('2.0');
    const serialized = JSON.stringify(card);
    expect(serialized).toContain('同意');
    expect(serialized).toContain('拒绝');
    expect(serialized).toContain('synthetic-nonce');
    expect(serialized).toContain('"type":"callback"');
  });

  it('starts a bounded bot listener and sends as bot to an existing owner p2p chat', () => {
    expect(buildListenerArgs('synthetic-profile', '180s')).toEqual([
      'event',
      'consume',
      'card.action.trigger',
      '--as',
      'bot',
      '--timeout',
      '180s',
      '--jq',
      '{event_id,operator_id,message_id,action_tag,action_value}',
      '--profile',
      'synthetic-profile',
    ]);
    const send = buildSendArgs(
      'oc_synthetic_owner_p2p',
      'synthetic-run',
      'synthetic-nonce',
      'synthetic-profile',
    );
    expect(send).toContain('--as');
    expect(send).toContain('bot');
    expect(send).toContain('--chat-id');
    expect(send).toContain('oc_synthetic_owner_p2p');
    expect(send).not.toContain('--user-id');
    expect(send.at(-2)).toBe('--profile');
  });

  it('binds callbacks to owner, message, nonce and rejects reuse', () => {
    const gate = new CallbackGate(
      'ou_synthetic_owner',
      'om_synthetic_card',
      'synthetic-nonce',
    );
    const event = parseCallbackLine(
      JSON.stringify({
        event_id: 'synthetic-event-1',
        operator_id: 'ou_synthetic_owner',
        message_id: 'om_synthetic_card',
        action_tag: 'button',
        action_value: JSON.stringify({
          probe: 'P05',
          action: 'approve',
          nonce: 'synthetic-nonce',
        }),
      }),
    );
    expect(gate.consume(event)).toBe('accepted');
    expect(
      gate.consume({ ...event, eventId: 'synthetic-event-2' }),
    ).toBe('duplicate');
    expect(
      gate.consume({ ...event, operatorId: 'ou_other' }),
    ).toBe('rejected');
    expect(
      gate.consume({
        ...event,
        eventId: 'synthetic-event-3',
        value: { ...event.value, nonce: 'wrong' },
      }),
    ).toBe('rejected');
    expect(
      gate.consumeDetailed({
        ...event,
        eventId: 'synthetic-event-4',
        operatorId: 'ou_other',
        messageId: 'om_other',
        actionTag: 'select_static',
        value: { probe: 'other', action: 'other', nonce: 'wrong' },
      }),
    ).toEqual({
      result: 'rejected',
      rejectedBy: ['operator', 'message', 'action_tag', 'probe', 'action', 'nonce'],
    });
  });

  it('requires callback validation and duplicate rejection', () => {
    const evidence: P05Evidence = {
      cardSent: true,
      callbackArrived: true,
      ownerVerified: true,
      messageBound: true,
      nonceVerified: true,
      duplicateRejected: true,
      relevantEventCount: 2,
      rejectedEventCount: 0,
      elapsedMs: 2_000,
    };
    expect(evaluateP05(evidence)).toEqual({ passed: true });
    expect(
      evaluateP05({ ...evidence, duplicateRejected: false }).passed,
    ).toBe(false);
    expect(evaluateP05({ ...evidence, ownerVerified: false }).passed).toBe(false);
  });

  it('rejects malformed projected callbacks without echoing them', () => {
    expect(() => parseCallbackLine('{"action_value":"secret"}')).toThrow(
      'invalid projected callback',
    );
    expect(() => parseCallbackLine('not-json')).toThrow(
      'invalid projected callback',
    );
  });
});
