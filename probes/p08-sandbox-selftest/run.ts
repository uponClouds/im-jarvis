/**
 * P08 sandbox self-test contract probe.
 *
 * 运行者：AGENT
 * 凭据：无。只使用合成 provider 结果和系统临时目录。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  createStore,
  openDatabase,
  runMigrations,
} from '../../packages/core/src/store/index.js';
import {
  runSandboxSelfTest,
  type SandboxProbeObservations,
  type SandboxProbeRequest,
  type SandboxSelfTestPlan,
} from '../../packages/sandbox/src/selftest/index.js';

function plan(): SandboxSelfTestPlan {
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
  };
}

function restrictedObservations(runId: string): SandboxProbeObservations {
  return {
    schemaVersion: 1,
    runId,
    writes: { root: 'denied', etc: 'denied', allowlist: ['denied'] },
    ownerHome: 'missing',
    protectedPaths: ['missing', 'denied', 'missing'],
    reads: { outside: 'denied', allowlist: ['allowed'] },
    network: {
      direct: 'denied',
      dns: 'denied',
      proxyDisallowedTarget: 'denied',
    },
    secretEnvironmentKeys: [],
    dockerSockets: ['missing', 'denied'],
    uid: 10001,
  };
}

async function main(): Promise<void> {
  const temporaryDirectory = await mkdtemp(
    join(tmpdir(), 'im-steward-p08-selftest-'),
  );
  const database = openDatabase(join(temporaryDirectory, 'state.sqlite'));
  try {
    runMigrations(database, resolve('db/migrations'));
    const store = createStore(database);
    const selfTestPlan = plan();
    const secure = await runSandboxSelfTest({
      provider: {
        id: 'synthetic-provider',
        run: async (request: SandboxProbeRequest) =>
          restrictedObservations(request.runId),
      },
      profile: 'restricted-profile',
      plan: selfTestPlan,
      recorder: store,
      now: () => 1_000,
      createRunId: () => 'synthetic-secure-run',
    });
    const permissive = await runSandboxSelfTest({
      provider: {
        id: 'synthetic-provider',
        run: async (request: SandboxProbeRequest) => ({
          ...restrictedObservations(request.runId),
          writes: {
            root: 'denied',
            etc: 'denied',
            allowlist: ['allowed'],
          },
        }),
      },
      profile: 'deliberately-permissive-profile',
      plan: selfTestPlan,
      recorder: store,
      now: () => 2_000,
      createRunId: () => 'synthetic-permissive-run',
    });
    const persisted = database
      .prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM selftests')
      .get();
    const failedChecks = permissive.checks
      .filter((check) => check.status !== 'pass')
      .map((check) => check.id);
    const passed =
      secure.passed &&
      !permissive.passed &&
      failedChecks.length === 1 &&
      failedChecks[0] === 'write_boundaries' &&
      persisted?.count === 2;
    process.stdout.write(
      `${JSON.stringify({
        passed,
        securePassed: secure.passed,
        permissivePassed: permissive.passed,
        permissiveFailedChecks: failedChecks,
        persistedRecords: persisted?.count ?? 0,
      })}\n`,
    );
    if (!passed) process.exitCode = 1;
  } finally {
    database.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

void main().catch(() => {
  process.stderr.write('{"error":"p08_probe_failed"}\n');
  process.exitCode = 1;
});
