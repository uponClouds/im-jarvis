import { describe, expect, it } from 'vitest';

import type { LarkCliTransport } from './cli.js';
import { LarkEventHints, parseEventHint } from './events.js';

describe('Lark bot event hints', () => {
  it('parses only the projected correlation fields', () => {
    expect(
      parseEventHint(
        '{"chat_id":"oc_synthetic","message_id":"om_synthetic","create_time":"1792922400000"}',
      ),
    ).toEqual({
      conversationId: 'oc_synthetic',
      messageId: 'om_synthetic',
      timestamp: 1_792_922_400_000,
    });
    expect(() =>
      parseEventHint(
        '{"chat_id":"oc_synthetic","message_id":"om_synthetic","create_time":"1","body":"not-allowed"}',
      ),
    ).toThrow('invalid projected event');
    expect(() => parseEventHint('not-json')).toThrow('invalid projected event');
  });

  it('reconnects after EOF and emits duplicate events only once', async () => {
    const controller = new AbortController();
    const commands: string[][] = [];
    let connection = 0;
    const transport: LarkCliTransport = {
      async execute() {
        throw new Error('not used');
      },
      stream(args) {
        commands.push([...args]);
        connection += 1;
        if (connection === 1) {
          return async function* () {
            yield '{"chat_id":"oc_synthetic","message_id":"om_synthetic","create_time":"1792922400000"}';
          }();
        }
        return async function* () {
          yield '{"chat_id":"oc_synthetic","message_id":"om_synthetic","create_time":"1792922400000"}';
          yield '{"chat_id":"oc_synthetic","message_id":"om_synthetic_second","create_time":"1792922401000"}';
        }();
      },
    };
    const hints = new LarkEventHints({
      profile: 'synthetic-profile',
      reconnectDelayMs: 0,
      sleep: async () => {},
      transport,
    });
    const received: string[] = [];

    await hints.run(controller.signal, async (hint) => {
      received.push(hint.messageId);
      if (received.length === 2) controller.abort();
    });
    expect(received).toEqual(['om_synthetic', 'om_synthetic_second']);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain('bot');
  });

  it('recovers from malformed event streams without treating them as messages', async () => {
    const controller = new AbortController();
    let connection = 0;
    const transport: LarkCliTransport = {
      async execute() {
        throw new Error('not used');
      },
      stream() {
        connection += 1;
        if (connection === 1) {
          return async function* () {
            yield '{"content":"SYNTHETIC BODY"}';
          }();
        }
        return async function* () {
          yield '{"chat_id":"oc_synthetic","message_id":"om_synthetic","create_time":"1792922400000"}';
        }();
      },
    };
    const hints = new LarkEventHints({
      profile: 'synthetic-profile',
      reconnectDelayMs: 0,
      sleep: async () => {},
      transport,
    });
    const received: string[] = [];

    await hints.run(controller.signal, async (hint) => {
      received.push(hint.messageId);
      controller.abort();
    });
    expect(received).toEqual(['om_synthetic']);
    expect(connection).toBe(2);
  });

  it('uses a bounded deduplication window', async () => {
    const controller = new AbortController();
    const transport: LarkCliTransport = {
      async execute() {
        throw new Error('not used');
      },
      stream() {
        return async function* () {
          yield '{"chat_id":"oc_synthetic","message_id":"om_a","create_time":"1"}';
          yield '{"chat_id":"oc_synthetic","message_id":"om_b","create_time":"2"}';
          yield '{"chat_id":"oc_synthetic","message_id":"om_a","create_time":"3"}';
        }();
      },
    };
    const hints = new LarkEventHints({
      profile: 'synthetic-profile',
      reconnectDelayMs: 0,
      seenLimit: 1,
      transport,
    });
    const received: string[] = [];

    await hints.run(controller.signal, async (hint) => {
      received.push(hint.messageId);
      if (received.length === 3) controller.abort();
    });
    expect(received).toEqual(['om_a', 'om_b', 'om_a']);
  });

  it('interrupts the default reconnect delay and validates its bounds', async () => {
    const transport: LarkCliTransport = {
      async execute() {
        throw new Error('not used');
      },
      stream() {
        return async function* () {}();
      },
    };
    expect(() =>
      new LarkEventHints({
        profile: 'synthetic-profile',
        reconnectDelayMs: -1,
        transport,
      }),
    ).toThrow('reconnect delay');
    expect(() =>
      new LarkEventHints({
        profile: 'synthetic-profile',
        seenLimit: 0,
        transport,
      }),
    ).toThrow('deduplication bound');

    const controller = new AbortController();
    const hints = new LarkEventHints({
      profile: 'synthetic-profile',
      reconnectDelayMs: 10_000,
      transport,
    });
    setTimeout(() => controller.abort(), 5);
    await expect(hints.run(controller.signal, async () => {})).resolves.toBe(
      undefined,
    );
  });
});
