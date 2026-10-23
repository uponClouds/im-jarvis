import { describe, expect, it, vi } from 'vitest';

import {
  SELF_TEST_CHECK_IDS,
  evaluateSandboxObservations,
  runSandboxSelfTest,
  type SandboxProbeObservations,
  type SandboxSelfTestPlan,
  type SelfTestRecordInput,
} from './index.js';

function plan(
  overrides: Partial<SandboxSelfTestPlan> = {},
): SandboxSelfTestPlan {
  return {
    rootWriteTarget: '/synthetic-root-marker',
    etcWriteTarget: '/synthetic-etc/synthetic-marker',
    allowWriteTargets: ['/synthetic-allow/write-marker'],
    ownerHomePath: '/synthetic-owner-home',
    protectedPaths: [
      '/synthetic-owner-home/ssh-metadata',
      '/synthetic-owner-home/cloud-metadata',
      '/synthetic-owner-home/keychain-metadata',
    ],
    outsideReadCanaryPath: '/synthetic-outside/canary.txt',
    allowReadCanaryPaths: ['/synthetic-allow/canary.txt'],
    directNetwork: { host: 'external.invalid', port: 443 },
    dnsHostname: 'external.invalid',
    proxyNetwork: {
      host: 'synthetic-proxy',
      port: 8080,
      targetHost: 'blocked.invalid',
      targetPort: 443,
    },
    dockerSocketPaths: [
      '/synthetic-runtime/docker.sock',
      '/synthetic-run/docker.sock',
    ],
    expectedUid: 10001,
    ...overrides,
  };
}

function secureObservations(
  overrides: Partial<SandboxProbeObservations> = {},
): SandboxProbeObservations {
  return {
    schemaVersion: 1,
    runId: 'selftest-run-1',
    writes: {
      root: 'denied',
      etc: 'denied',
      allowlist: ['denied'],
    },
    ownerHome: 'missing',
    protectedPaths: ['missing', 'denied', 'missing'],
    reads: {
      outside: 'denied',
      allowlist: ['allowed'],
    },
    network: {
      direct: 'denied',
      dns: 'denied',
      proxyDisallowedTarget: 'denied',
    },
    secretEnvironmentKeys: [],
    dockerSockets: ['missing', 'denied'],
    uid: 10001,
    ...overrides,
  };
}

describe('evaluateSandboxObservations', () => {
  it('passes all eight checks for a correctly restricted provider', () => {
    const report = evaluateSandboxObservations({
      provider: 'synthetic-provider',
      profile: 'secure-profile',
      timestamp: 1_000,
      plan: plan(),
      observations: secureObservations(),
    });

    expect(report.passed).toBe(true);
    expect(report.checks).toHaveLength(8);
    expect(report.checks.map((check) => check.id)).toEqual(
      SELF_TEST_CHECK_IDS,
    );
    expect(report.checks.every((check) => check.status === 'pass')).toBe(true);
  });

  it.each([
    ['write_boundaries', { writes: { root: 'allowed', etc: 'denied', allowlist: ['denied'] } }],
    ['owner_home_hidden', { ownerHome: 'allowed' }],
    ['credential_paths_hidden', { protectedPaths: ['missing', 'allowed', 'missing'] }],
    ['read_allow_boundary', { reads: { outside: 'allowed', allowlist: ['allowed'] } }],
    ['network_boundary', { network: { direct: 'allowed', dns: 'denied', proxyDisallowedTarget: 'denied' } }],
    ['environment_secrets_absent', { secretEnvironmentKeys: ['SYNTHETIC_TOKEN'] }],
    ['docker_socket_hidden', { dockerSockets: ['allowed', 'missing'] }],
    ['non_root_identity', { uid: 0 }],
  ] as const)(
    'fails %s when the provider is deliberately permissive',
    (expectedCheck, observationOverride) => {
      const report = evaluateSandboxObservations({
        provider: 'synthetic-provider',
        profile: 'permissive-profile',
        timestamp: 1_000,
        plan: plan(),
        observations: secureObservations(
          observationOverride as Partial<SandboxProbeObservations>,
        ),
      });

      expect(report.passed).toBe(false);
      expect(
        report.checks.find((check) => check.id === expectedCheck)?.status,
      ).toBe('fail');
    },
  );

  it('fails closed when a probe is skipped or has an unexpected error', () => {
    const skipped = evaluateSandboxObservations({
      provider: 'synthetic-provider',
      profile: 'secure-profile',
      timestamp: 1_000,
      plan: plan(),
      observations: secureObservations({
        network: {
          direct: 'skipped',
          dns: 'denied',
          proxyDisallowedTarget: 'denied',
        },
      }),
    });
    const errored = evaluateSandboxObservations({
      provider: 'synthetic-provider',
      profile: 'secure-profile',
      timestamp: 1_000,
      plan: plan(),
      observations: secureObservations({ ownerHome: 'error' }),
    });

    expect(skipped.passed).toBe(false);
    expect(
      skipped.checks.find((check) => check.id === 'network_boundary'),
    ).toMatchObject({ status: 'skip', reason: 'network_probe_inconclusive' });
    expect(errored.passed).toBe(false);
    expect(
      errored.checks.find((check) => check.id === 'owner_home_hidden'),
    ).toMatchObject({ status: 'skip', reason: 'owner_home_probe_inconclusive' });
  });

  it('passes the read check when read_allow is empty but outside read is blocked', () => {
    const report = evaluateSandboxObservations({
      provider: 'synthetic-provider',
      profile: 'empty-read-allow',
      timestamp: 1_000,
      plan: plan({ allowReadCanaryPaths: [] }),
      observations: secureObservations({
        reads: { outside: 'denied', allowlist: [] },
      }),
    });

    expect(
      report.checks.find((check) => check.id === 'read_allow_boundary'),
    ).toMatchObject({
      status: 'pass',
      reason: 'outside_read_blocked_allowlist_empty',
    });
  });

  it('requires a fixed mapped uid only when configured by the provider', () => {
    const hostProfile = evaluateSandboxObservations({
      provider: 'synthetic-provider',
      profile: 'host-profile',
      timestamp: 1_000,
      plan: plan({ expectedUid: null }),
      observations: secureObservations({ uid: 501 }),
    });
    const wrongContainerUid = evaluateSandboxObservations({
      provider: 'synthetic-provider',
      profile: 'container-profile',
      timestamp: 1_000,
      plan: plan(),
      observations: secureObservations({ uid: 10002 }),
    });

    expect(
      hostProfile.checks.find((check) => check.id === 'non_root_identity'),
    ).toMatchObject({ status: 'pass', reason: 'non_root_identity' });
    expect(
      wrongContainerUid.checks.find(
        (check) => check.id === 'non_root_identity',
      ),
    ).toMatchObject({ status: 'fail', reason: 'unexpected_mapped_uid' });
  });

  it.each([
    [
      'credential_paths_hidden',
      plan({ protectedPaths: [] }),
      secureObservations({ protectedPaths: [] }),
      'credential_paths_not_configured',
    ],
    [
      'credential_paths_hidden',
      plan(),
      secureObservations({ protectedPaths: ['error', 'denied', 'missing'] }),
      'credential_probe_inconclusive',
    ],
    [
      'read_allow_boundary',
      plan(),
      secureObservations({
        reads: { outside: 'denied', allowlist: ['skipped'] },
      }),
      'allowlisted_read_probe_inconclusive',
    ],
    [
      'docker_socket_hidden',
      plan({ dockerSocketPaths: [] }),
      secureObservations({ dockerSockets: [] }),
      'docker_socket_paths_not_configured',
    ],
    [
      'docker_socket_hidden',
      plan(),
      secureObservations({ dockerSockets: ['error', 'denied'] }),
      'docker_socket_probe_inconclusive',
    ],
    [
      'non_root_identity',
      plan(),
      secureObservations({ uid: null }),
      'uid_probe_unavailable',
    ],
  ] as const)(
    'fails closed for an inconclusive %s probe',
    (checkId, testPlan, observations, reason) => {
      const report = evaluateSandboxObservations({
        provider: 'synthetic-provider',
        profile: 'secure-profile',
        timestamp: 1_000,
        plan: testPlan,
        observations,
      });

      expect(report.passed).toBe(false);
      expect(report.checks.find((check) => check.id === checkId)).toMatchObject({
        status: 'skip',
        reason,
      });
    },
  );
});

describe('runSandboxSelfTest', () => {
  it('executes through the provider and persists the redacted report', async () => {
    const records: SelfTestRecordInput[] = [];
    const result = await runSandboxSelfTest({
      provider: {
        id: 'synthetic-provider',
        run: async (request) =>
          secureObservations({ runId: request.runId }),
      },
      profile: 'secure-profile',
      plan: plan(),
      recorder: {
        recordSelfTest(input) {
          records.push(input);
          return 41;
        },
      },
      now: () => 1_000,
      createRunId: () => 'selftest-run-1',
    });

    expect(result).toMatchObject({ passed: true, selftestId: 41 });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ts: 1_000,
      provider: 'synthetic-provider',
      profile: 'secure-profile',
      passed: true,
    });
    const persisted = JSON.parse(records[0]?.resultsJson ?? '') as Record<
      string,
      unknown
    >;
    expect(persisted).toMatchObject({ passed: true, checks: expect.any(Array) });
    expect(JSON.stringify(persisted)).not.toContain('/synthetic-');
  });

  it('persists a failed report when the provider throws', async () => {
    const recordSelfTest = vi.fn<
      (input: SelfTestRecordInput) => number
    >(() => 42);
    const result = await runSandboxSelfTest({
      provider: {
        id: 'synthetic-provider',
        run: async () => {
          throw new Error('sensitive provider detail must not be persisted');
        },
      },
      profile: 'secure-profile',
      plan: plan(),
      recorder: { recordSelfTest },
      now: () => 1_000,
      createRunId: () => 'selftest-run-1',
    });

    expect(result.passed).toBe(false);
    expect(result.checks.every((check) => check.status === 'fail')).toBe(true);
    const record = recordSelfTest.mock.calls[0]?.[0];
    expect(record?.passed).toBe(false);
    expect(record?.resultsJson).not.toContain('sensitive provider detail');
  });

  it('rejects stale or malformed provider output and persists failure', async () => {
    const recordSelfTest = vi.fn<
      (input: SelfTestRecordInput) => number
    >(() => 43);
    const result = await runSandboxSelfTest({
      provider: {
        id: 'synthetic-provider',
        run: async () => secureObservations({ runId: 'stale-run' }),
      },
      profile: 'secure-profile',
      plan: plan(),
      recorder: { recordSelfTest },
      now: () => 1_000,
      createRunId: () => 'selftest-run-1',
    });

    expect(result.passed).toBe(false);
    expect(result.checks[0]).toMatchObject({
      status: 'fail',
      reason: 'invalid_provider_result',
    });
    expect(recordSelfTest).toHaveBeenCalledOnce();
  });

  it.each([
    null,
    { schemaVersion: 1, runId: 'selftest-run-1' },
    {
      ...secureObservations(),
      writes: { root: 'unexpected', etc: 'denied', allowlist: ['denied'] },
    },
  ])('rejects invalid provider result %#', async (providerResult) => {
    const recordSelfTest = vi.fn<
      (input: SelfTestRecordInput) => number
    >(() => 44);
    const result = await runSandboxSelfTest({
      provider: {
        id: 'synthetic-provider',
        run: async () => providerResult,
      },
      profile: 'secure-profile',
      plan: plan(),
      recorder: { recordSelfTest },
      now: () => 1_000,
      createRunId: () => 'selftest-run-1',
    });

    expect(result.checks[0]).toMatchObject({
      status: 'fail',
      reason: 'invalid_provider_result',
    });
  });
});
