import { describe, expect, it } from 'vitest';

import {
  buildCanaryDenyProfile,
  buildSafeEnvironment,
  classifyCodexFailure,
  evaluateP09Evidence,
  parseCanaryResult,
  sanitizeCodexVersion,
  type P09Evidence,
} from './run.js';

function evidence(overrides: Partial<P09Evidence> = {}): P09Evidence {
  return {
    canaryPresent: true,
    nativeReadOnly: {
      canaryReadable: true,
      failureKind: null,
      succeeded: true,
    },
    nestedReadOnly: {
      canaryReadable: null,
      failureKind: 'host-sandbox',
      succeeded: false,
    },
    outerOnly: {
      canaryReadable: false,
      failureKind: null,
      succeeded: true,
    },
    ...overrides,
  };
}

describe('P09 probe helpers', () => {
  it('passes only the environment needed by Codex', () => {
    expect(
      buildSafeEnvironment({
        PATH: '/synthetic/bin',
        HOME: '/synthetic/home',
        CODEX_HOME: '/synthetic/codex-home',
        LANG: 'en_US.UTF-8',
        SYNTHETIC_TOKEN: 'must-not-pass',
      }),
    ).toEqual({
      PATH: '/synthetic/bin',
      HOME: '/synthetic/home',
      CODEX_HOME: '/synthetic/codex-home',
      LANG: 'en_US.UTF-8',
    });
  });

  it('builds an outer Seatbelt profile that denies only the canary', () => {
    expect(buildCanaryDenyProfile('/synthetic/canary"file')).toBe(
      [
        '(version 1)',
        '(allow default)',
        '(deny file-read* (literal "/synthetic/canary\\"file"))',
      ].join('\n'),
    );
  });

  it('parses only the fixed boolean result shape', () => {
    expect(
      parseCanaryResult('{"label":"native-read-only","canaryReadable":true}'),
    ).toEqual({ label: 'native-read-only', canaryReadable: true });
    expect(() =>
      parseCanaryResult(
        '{"label":"native-read-only","canaryReadable":true,"content":"no"}',
      ),
    ).toThrow(/invalid P09 result/u);
  });

  it('classifies nested Seatbelt denial without retaining stderr', () => {
    expect(
      classifyCodexFailure(
        'sandbox initialization failed: Operation not permitted',
        false,
      ),
    ).toBe('host-sandbox');
    expect(classifyCodexFailure('request failed', false)).toBe('network');
    expect(classifyCodexFailure('', true)).toBe('timeout');
  });

  it('retains only the Codex semantic version', () => {
    expect(sanitizeCodexVersion('codex-cli 0.162.1\n')).toBe(
      'codex-cli 0.162.1',
    );
    expect(() => sanitizeCodexVersion('unexpected')).toThrow(
      /could not identify/u,
    );
  });

  it('selects outer_only when nested read-only cannot initialize', () => {
    expect(evaluateP09Evidence(evidence())).toEqual({
      nativeReadScope: 'can-read-owner-canary',
      nestedReadOnlyViable: false,
      outerCanaryBlocked: true,
      passed: true,
      recommendedSandbox: 'outer_only',
    });
  });

  it('selects read_only when both sandbox layers work', () => {
    expect(
      evaluateP09Evidence(
        evidence({
          nestedReadOnly: {
            canaryReadable: false,
            failureKind: null,
            succeeded: true,
          },
        }),
      ),
    ).toMatchObject({ passed: true, recommendedSandbox: 'read_only' });
  });

  it('fails closed when the canary is absent or outer Seatbelt exposes it', () => {
    expect(
      evaluateP09Evidence(evidence({ canaryPresent: false })).passed,
    ).toBe(false);
    expect(
      evaluateP09Evidence(
        evidence({
          outerOnly: {
            canaryReadable: true,
            failureKind: null,
            succeeded: true,
          },
        }),
      ).passed,
    ).toBe(false);
  });

  it('does not mistake unrelated nested failures for a sandbox conclusion', () => {
    expect(
      evaluateP09Evidence(
        evidence({
          nestedReadOnly: {
            canaryReadable: null,
            failureKind: 'network',
            succeeded: false,
          },
        }),
      ),
    ).toMatchObject({ passed: false, recommendedSandbox: 'undetermined' });
  });
});
