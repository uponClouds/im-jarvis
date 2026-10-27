import { describe, expect, it } from 'vitest';

import {
  buildEventArgs,
  buildPollArgs,
  evaluateP02,
  parseEventLine,
  parsePollMessages,
  type ScenarioObservation,
} from './run.js';

describe('P02 Lark event coverage probe', () => {
  it('projects the event stream to identifiers and time only', () => {
    expect(buildEventArgs('synthetic-profile', '90s')).toEqual([
      'event',
      'consume',
      'im.message.receive_v1',
      '--as',
      'bot',
      '--timeout',
      '90s',
      '--jq',
      '{chat_id,message_id,create_time}',
      '--profile',
      'synthetic-profile',
    ]);
  });

  it('builds bounded user polling without reactions or resource downloads', () => {
    expect(
      buildPollArgs(
        'oc_synthetic_chat',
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
      '{"container_id_type":"chat","container_id":"oc_synthetic_chat","start_time":"1792922400","sort_type":"ByCreateTimeAsc","page_size":50}',
      '--format',
      'json',
      '--profile',
      'synthetic-profile',
    ]);
  });

  it('parses only correlation identifiers and drops message content', () => {
    const event = parseEventLine(
      '{"chat_id":"oc_synthetic","message_id":"om_synthetic","create_time":"1000"}',
    );
    expect(event).toEqual({
      chatId: 'oc_synthetic',
      messageId: 'om_synthetic',
      createTimeMs: 1_000,
    });

    const messages = parsePollMessages(
      JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              chat_id: 'oc_synthetic',
              message_id: 'om_synthetic',
              create_time: '1793070000',
              content: 'SYNTHETIC BODY MUST NOT LEAK',
              sender: { id: 'ou_synthetic' },
            },
          ],
        },
      }),
    );
    expect(messages).toEqual([
      {
        messageId: 'om_synthetic',
        createTimeMs: 1_793_070_000_000,
      },
    ]);
    expect(JSON.stringify(messages)).not.toContain('SYNTHETIC BODY');
    expect(JSON.stringify(messages)).not.toContain('ou_synthetic');
  });

  it('produces an explicit event, poll, or mixed recommendation', () => {
    const observations: ScenarioObservation[] = [
      {
        scenario: 'owner_p2p',
        pollObserved: true,
        pollDelayMs: 800,
        eventObserved: false,
        eventDelayMs: null,
      },
      {
        scenario: 'group_with_bot',
        pollObserved: true,
        pollDelayMs: 700,
        eventObserved: true,
        eventDelayMs: 120,
      },
      {
        scenario: 'group_without_bot',
        pollObserved: true,
        pollDelayMs: 900,
        eventObserved: false,
        eventDelayMs: null,
      },
    ];

    expect(evaluateP02(observations)).toEqual({
      verdict: { passed: true },
      recommendation: 'mixed',
      ownerP2pRealtimeCovered: false,
    });
    expect(
      evaluateP02(
        observations.map((item) => ({ ...item, eventObserved: true })),
      ).recommendation,
    ).toBe('event');
    expect(
      evaluateP02(
        observations.map((item) => ({
          ...item,
          eventObserved: false,
          eventDelayMs: null,
        })),
      ).recommendation,
    ).toBe('poll');
    expect(
      evaluateP02([
        ...observations.slice(0, 2),
        { ...observations[2]!, pollObserved: false },
      ]).verdict.passed,
    ).toBe(false);
  });

  it('rejects malformed inputs without echoing them', () => {
    expect(() => parseEventLine('{"content":"secret"}')).toThrow(
      'invalid projected event',
    );
    expect(() => parsePollMessages('not-json')).toThrow(
      'lark-cli returned invalid poll JSON',
    );
  });
});
