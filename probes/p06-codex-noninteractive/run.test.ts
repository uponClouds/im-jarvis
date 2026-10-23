import { describe, expect, it } from 'vitest';

import {
  buildSafeEnvironment,
  classifyProcessOutcome,
  extractAppServerOutput,
  parseJsonLines,
  runProcess,
  summarizeEventTypes,
  validateProbeOutput,
} from './run.js';

describe('P06 probe helpers', () => {
  it('passes only the minimal environment needed by Codex', () => {
    expect(
      buildSafeEnvironment({
        PATH: '/synthetic/bin',
        HOME: '/synthetic/home',
        CODEX_HOME: '/synthetic/codex-home',
        LANG: 'en_US.UTF-8',
        LARK_TOKEN: 'must-not-pass',
        OPENAI_API_KEY: 'must-not-pass',
      }),
    ).toEqual({
      PATH: '/synthetic/bin',
      HOME: '/synthetic/home',
      CODEX_HOME: '/synthetic/codex-home',
      LANG: 'en_US.UTF-8',
    });
  });

  it('validates only the expected structured output', () => {
    expect(validateProbeOutput({ label: 'synthetic', count: 3 })).toBe(true);
    expect(validateProbeOutput({ label: 'synthetic', count: 3, extra: true })).toBe(
      false,
    );
    expect(validateProbeOutput({ label: 'synthetic', count: '3' })).toBe(false);
    expect(validateProbeOutput(null)).toBe(false);
  });

  it('parses JSONL and rejects malformed event lines', () => {
    expect(parseJsonLines('{"type":"thread.started"}\n{"type":"turn.completed"}\n')).toEqual(
      [{ type: 'thread.started' }, { type: 'turn.completed' }],
    );
    expect(() => parseJsonLines('{"type":"ok"}\nnot-json\n')).toThrow(
      /invalid JSONL/u,
    );
  });

  it('summarizes only event names and counts, never event payloads', () => {
    expect(
      summarizeEventTypes([
        { type: 'item.completed', payload: 'must not be copied' },
        { type: 'item.completed', payload: 'also omitted' },
        { method: 'turn/completed', params: { private: 'omitted' } },
      ]),
    ).toEqual({
      'item.completed': 2,
      'turn/completed': 1,
    });
  });

  it('extracts and validates the final app-server agent message', () => {
    expect(
      extractAppServerOutput([
        {
          method: 'turn/completed',
          params: {
            turn: {
              status: 'completed',
              items: [
                {
                  type: 'agentMessage',
                  text: '{"label":"synthetic","count":3}',
                },
              ],
            },
          },
        },
      ]),
    ).toEqual({ label: 'synthetic', count: 3 });
    expect(() =>
      extractAppServerOutput([
        {
          method: 'turn/completed',
          params: { turn: { status: 'failed', items: [] } },
        },
      ]),
    ).toThrow(/did not complete/u);
  });

  it.each([
    [0, null, false, 'success'],
    [1, null, false, 'failed'],
    [null, 'SIGTERM', false, 'cancelled'],
    [null, 'SIGTERM', true, 'timeout'],
  ] as const)(
    'classifies exit code %s, signal %s, timedOut %s as %s',
    (exitCode, signal, timedOut, expected) => {
      expect(classifyProcessOutcome(exitCode, signal, timedOut)).toBe(expected);
    },
  );

  it('terminates a child process after the configured timeout', async () => {
    const result = await runProcess(
      process.execPath,
      ['-e', 'setInterval(() => undefined, 1_000)'],
      { timeoutMs: 50, killGraceMs: 50 },
    );

    expect(result.timedOut).toBe(true);
    expect(result.outcome).toBe('timeout');
    expect(result.durationMs).toBeLessThan(2_000);
  });
});
