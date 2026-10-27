import { describe, expect, it } from 'vitest';

import {
  SELF_TEST_CHECK_IDS,
  type SandboxSelfTestReport,
} from '../../selftest/index.js';
import {
  bindSeatbeltProfile,
  evaluateSeatbeltSelfTestFreshness,
} from './freshness.js';

function report(
  overrides: Partial<SandboxSelfTestReport> = {},
): SandboxSelfTestReport {
  return {
    schemaVersion: 1,
    provider: 'seatbelt',
    profile: bindSeatbeltProfile({
      macosVersion: 'synthetic-macos-1',
      codexVersion: 'synthetic-codex-1',
    }),
    timestamp: 1_000,
    checks: SELF_TEST_CHECK_IDS.map((id) => ({
      id,
      status: 'pass',
      reason: 'synthetic_pass',
    })),
    passed: true,
    ...overrides,
  };
}

describe('Seatbelt self-test freshness', () => {
  const currentProfile = bindSeatbeltProfile({
    macosVersion: 'synthetic-macos-1',
    codexVersion: 'synthetic-codex-1',
  });

  it('binds the profile without persisting raw version strings', () => {
    expect(currentProfile).toMatch(/^seatbelt-v1:[a-f0-9]{64}$/u);
    expect(currentProfile).not.toContain('synthetic-macos');
    expect(currentProfile).not.toContain('synthetic-codex');
  });

  it('accepts only a recent passing report for the current OS and Codex binding', () => {
    expect(
      evaluateSeatbeltSelfTestFreshness(report(), {
        currentProfile,
        maxAgeMs: 5_000,
        now: 5_999,
      }),
    ).toEqual({ fresh: true });
  });

  it('requires a rerun after a macOS or Codex version change', () => {
    for (const binding of [
      bindSeatbeltProfile({
        macosVersion: 'synthetic-macos-2',
        codexVersion: 'synthetic-codex-1',
      }),
      bindSeatbeltProfile({
        macosVersion: 'synthetic-macos-1',
        codexVersion: 'synthetic-codex-2',
      }),
    ]) {
      expect(
        evaluateSeatbeltSelfTestFreshness(report(), {
          currentProfile: binding,
          maxAgeMs: 5_000,
          now: 2_000,
        }),
      ).toEqual({ fresh: false, reason: 'profile_binding_changed' });
    }
  });

  it('rejects expired, failed and inconclusive self-tests', () => {
    expect(
      evaluateSeatbeltSelfTestFreshness(report(), {
        currentProfile,
        maxAgeMs: 5_000,
        now: 6_001,
      }),
    ).toEqual({ fresh: false, reason: 'selftest_expired' });
    expect(
      evaluateSeatbeltSelfTestFreshness(report({ passed: false }), {
        currentProfile,
        maxAgeMs: 5_000,
        now: 2_000,
      }),
    ).toEqual({ fresh: false, reason: 'selftest_failed' });
    expect(
      evaluateSeatbeltSelfTestFreshness(
        report({
          checks: [
            {
              id: 'network_boundary',
              status: 'skip',
              reason: 'synthetic_skip',
            },
          ],
        }),
        { currentProfile, maxAgeMs: 5_000, now: 2_000 },
      ),
    ).toEqual({ fresh: false, reason: 'selftest_inconclusive' });
  });
});
