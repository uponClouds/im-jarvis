import { createHash } from 'node:crypto';

import {
  SELF_TEST_CHECK_IDS,
  type SandboxSelfTestReport,
} from '../../selftest/index.js';

export const SEATBELT_PROFILE_VERSION = 'seatbelt-v1';

export interface SeatbeltVersionBinding {
  macosVersion: string;
  codexVersion: string;
}

export type SeatbeltFreshness =
  | { fresh: true }
  | {
      fresh: false;
      reason:
        | 'selftest_failed'
        | 'selftest_inconclusive'
        | 'profile_binding_changed'
        | 'selftest_expired';
    };

export function bindSeatbeltProfile(binding: SeatbeltVersionBinding): string {
  if (binding.macosVersion.length === 0 || binding.codexVersion.length === 0) {
    throw new Error('Seatbelt version binding is incomplete');
  }
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        codexVersion: binding.codexVersion,
        macosVersion: binding.macosVersion,
        profileVersion: SEATBELT_PROFILE_VERSION,
      }),
    )
    .digest('hex');
  return `${SEATBELT_PROFILE_VERSION}:${digest}`;
}

export function evaluateSeatbeltSelfTestFreshness(
  report: SandboxSelfTestReport,
  input: { currentProfile: string; maxAgeMs: number; now: number },
): SeatbeltFreshness {
  if (!report.passed) return { fresh: false, reason: 'selftest_failed' };
  if (
    report.checks.length !== SELF_TEST_CHECK_IDS.length ||
    report.checks.some(
      (check, index) =>
        check.status !== 'pass' || check.id !== SELF_TEST_CHECK_IDS[index],
    )
  ) {
    return { fresh: false, reason: 'selftest_inconclusive' };
  }
  if (report.provider !== 'seatbelt' || report.profile !== input.currentProfile) {
    return { fresh: false, reason: 'profile_binding_changed' };
  }
  if (
    !Number.isFinite(input.maxAgeMs) ||
    input.maxAgeMs < 0 ||
    !Number.isFinite(input.now) ||
    report.timestamp > input.now ||
    input.now - report.timestamp > input.maxAgeMs
  ) {
    return { fresh: false, reason: 'selftest_expired' };
  }
  return { fresh: true };
}
