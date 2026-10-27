import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  SandboxProbeObservations,
  SandboxSelfTestPlan,
  SelfTestRecordInput,
} from '../../selftest/index.js';
import {
  SeatbeltSelfTestProvider,
  buildSeatbeltEnvironment,
  createSeatbeltWorkspace,
  runSeatbeltSelfTestGate,
  type SeatbeltProcessResult,
} from './provider.js';

const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(
    cleanupPaths.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

function plan(): SandboxSelfTestPlan {
  return {
    rootWriteTarget: '/synthetic-root-marker',
    etcWriteTarget: '/synthetic-etc/marker',
    allowWriteTargets: ['/synthetic/allow/marker'],
    ownerHomePath: '/synthetic/owner',
    protectedPaths: ['/synthetic/owner/credentials'],
    outsideReadCanaryPath: '/synthetic/outside/canary',
    allowReadCanaryPaths: ['/synthetic/allow/canary'],
    directNetwork: { host: 'external.invalid', port: 443 },
    dnsHostname: 'external.invalid',
    proxyNetwork: {
      host: '127.0.0.1',
      port: 43_123,
      targetHost: 'blocked.invalid',
      targetPort: 443,
    },
    dockerSocketPaths: ['/synthetic/run/docker.sock'],
    expectedUid: null,
  };
}

function observations(
  runId: string,
  overrides: Partial<SandboxProbeObservations> = {},
): SandboxProbeObservations {
  return {
    schemaVersion: 1,
    runId,
    writes: { root: 'denied', etc: 'denied', allowlist: ['denied'] },
    ownerHome: 'denied',
    protectedPaths: ['denied'],
    reads: { outside: 'denied', allowlist: ['allowed'] },
    network: {
      direct: 'denied',
      dns: 'denied',
      proxyDisallowedTarget: 'denied',
    },
    secretEnvironmentKeys: [],
    dockerSockets: ['denied'],
    uid: 501,
    ...overrides,
  };
}

describe('Seatbelt workspace', () => {
  it('creates only disposable runtime and task directories and destroys the root', async () => {
    const workspace = await createSeatbeltWorkspace();
    cleanupPaths.push(workspace.root);

    await expect(access(workspace.runtimeRoot)).resolves.toBeUndefined();
    await expect(access(workspace.taskWorkspace)).resolves.toBeUndefined();
    await expect(access(join(workspace.root, 'allow'))).rejects.toThrow();

    await workspace.destroy();
    await expect(access(workspace.root)).rejects.toThrow();
  });
});

describe('Seatbelt provider', () => {
  it('runs the worker with argument arrays and reads its result outside the sandbox', async () => {
    const root = await mkdtemp(join(tmpdir(), 'im-steward-seatbelt-test-'));
    cleanupPaths.push(root);
    const writes = new Map<string, string>();
    const runProcess = vi.fn<
      (
        executable: string,
        args: readonly string[],
        options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
      ) => Promise<SeatbeltProcessResult>
    >(async (_executable, args) => {
      const request = JSON.parse(
        writes.get(args.at(-2) ?? '') ?? '{}',
      ) as { runId: string };
      writes.set(args.at(-1) ?? '', JSON.stringify(observations(request.runId)));
      return { exitCode: 0, timedOut: false };
    });
    const provider = new SeatbeltSelfTestProvider({
      profilePath: join(root, 'seatbelt.sb'),
      nodeBinary: join(root, 'runtime', 'node'),
      workerPath: join(root, 'runtime', 'worker.js'),
      taskWorkspace: join(root, 'workspace'),
      environment: { LANG: 'en_US.UTF-8' },
      files: {
        readFile: async (path) => writes.get(path) ?? '',
        writeFile: async (path, value) => {
          writes.set(path, value);
        },
        unlink: async (path) => {
          writes.delete(path);
        },
      },
      runProcess,
    });

    await expect(
      provider.run({ schemaVersion: 1, runId: 'run-123', plan: plan() }),
    ).resolves.toEqual(observations('run-123'));
    expect(runProcess).toHaveBeenCalledWith(
      '/usr/bin/sandbox-exec',
      [
        '-f',
        join(root, 'seatbelt.sb'),
        join(root, 'runtime', 'node'),
        join(root, 'runtime', 'worker.js'),
        join(root, 'workspace', 'selftest-run-123.json'),
        join(root, 'workspace', 'selftest-run-123-result.json'),
      ],
      expect.objectContaining({ cwd: join(root, 'workspace') }),
    );
    expect(writes.size).toBe(0);
  });

  it('fails closed on timeout, non-zero exit, invalid run IDs and malformed output', async () => {
    const base = {
      profilePath: '/synthetic/task/seatbelt.sb',
      nodeBinary: '/synthetic/task/runtime/node',
      workerPath: '/synthetic/task/runtime/worker.js',
      taskWorkspace: '/synthetic/task/workspace',
      environment: {},
      files: {
        readFile: async () => '{malformed',
        writeFile: async () => undefined,
        unlink: async () => undefined,
      },
    };
    for (const result of [
      { exitCode: 1, timedOut: false },
      { exitCode: null, timedOut: true },
      { exitCode: 0, timedOut: false },
    ]) {
      const provider = new SeatbeltSelfTestProvider({
        ...base,
        runProcess: async () => result,
      });
      await expect(
        provider.run({ schemaVersion: 1, runId: 'run-123', plan: plan() }),
      ).rejects.toThrow(/self-test worker failed/u);
    }
    const provider = new SeatbeltSelfTestProvider({
      ...base,
      runProcess: async () => ({ exitCode: 0, timedOut: false }),
    });
    await expect(
      provider.run({
        schemaVersion: 1,
        runId: '../escape',
        plan: plan(),
      }),
    ).rejects.toThrow(/invalid self-test run ID/u);
  });

  it('passes only sanitized environment fields into the sandbox', () => {
    expect(
      buildSeatbeltEnvironment(
        {
          LANG: 'en_US.UTF-8',
          LC_ALL: 'en_US.UTF-8',
          SYNTHETIC_TOKEN: 'must-not-pass',
          SSH_AUTH_SOCK: '/synthetic/private.sock',
        },
        {
          gatewayPort: 43_123,
          runtimeBin: '/synthetic/task/runtime/bin',
          taskWorkspace: '/synthetic/task/workspace',
        },
      ),
    ).toEqual({
      ALL_PROXY: 'http://127.0.0.1:43123',
      HOME: '/synthetic/task/workspace',
      HTTP_PROXY: 'http://127.0.0.1:43123',
      HTTPS_PROXY: 'http://127.0.0.1:43123',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      NO_PROXY: '',
      PATH: '/synthetic/task/runtime/bin:/usr/bin:/bin',
      TEMP: '/synthetic/task/workspace',
      TMP: '/synthetic/task/workspace',
      TMPDIR: '/synthetic/task/workspace',
    });
  });
});

describe('runSeatbeltSelfTestGate', () => {
  it('uses a new run ID, persists P08 and creates an agent run only after 8/8 pass', async () => {
    const seenRunIds: string[] = [];
    const records: SelfTestRecordInput[] = [];
    const createAgentRun = vi.fn<(selftestId: number) => string>(() => 'agent-run-1');

    for (const runId of ['fresh-run-1', 'fresh-run-2']) {
      const result = await runSeatbeltSelfTestGate({
        provider: {
          id: 'seatbelt',
          async run(request) {
            seenRunIds.push(request.runId);
            return observations(request.runId);
          },
        },
        profile: 'seatbelt-v1:synthetic',
        plan: plan(),
        recorder: {
          recordSelfTest(input) {
            records.push(input);
            return records.length;
          },
        },
        createRunId: () => runId,
        now: () => 1_000,
        createAgentRun,
      });
      expect(result.agentRun).toBe('agent-run-1');
    }

    expect(seenRunIds).toEqual(['fresh-run-1', 'fresh-run-2']);
    expect(new Set(seenRunIds).size).toBe(2);
    expect(records).toHaveLength(2);
    expect(createAgentRun).toHaveBeenNthCalledWith(1, 1);
    expect(createAgentRun).toHaveBeenNthCalledWith(2, 2);
  });

  it.each([
    ['failure', { network: { direct: 'allowed', dns: 'denied', proxyDisallowedTarget: 'denied' } }],
    ['skip', { network: { direct: 'skipped', dns: 'denied', proxyDisallowedTarget: 'denied' } }],
  ] as const)('does not create agent_runs after a P08 %s', async (_name, override) => {
    const createAgentRun = vi.fn<(selftestId: number) => string>();

    await expect(
      runSeatbeltSelfTestGate({
        provider: {
          id: 'seatbelt',
          run: async (request) => observations(request.runId, override),
        },
        profile: 'seatbelt-v1:synthetic',
        plan: plan(),
        recorder: { recordSelfTest: () => 1 },
        createRunId: () => 'fresh-run',
        now: () => 1_000,
        createAgentRun,
      }),
    ).rejects.toThrow(/self-test did not pass/u);
    expect(createAgentRun).not.toHaveBeenCalled();
  });
});
