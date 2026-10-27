import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../../core/src/store/index.js';
import { runOnce, startRuntime } from './runtime.js';

import {
  createPollingShadowRuntimeWorker,
  createShadowRuntimeWorker,
} from './shadow-worker.js';

describe('shadow runtime worker', () => {
  it('runs exactly one orchestrator cycle and exposes no responder component', async () => {
    const runOnce = vi.fn(async () => ({ remoteWriteCount: 0 }));
    const controller = new AbortController();
    const worker = createShadowRuntimeWorker({ runOnce }, controller.signal);

    expect(worker.components).toEqual([]);
    await worker.runOnce({} as never);
    expect(runOnce).toHaveBeenCalledWith(controller.signal);
  });

  it('fails closed if a cycle ever reports a remote write', async () => {
    const worker = createShadowRuntimeWorker(
      { runOnce: async () => ({ remoteWriteCount: 1 }) },
      new AbortController().signal,
    );

    await expect(worker.runOnce({} as never)).rejects.toThrow(
      'shadow cycle attempted a remote write',
    );
  });

  it('runs continuous cycles serially until the runtime component stops', async () => {
    let concurrent = 0;
    let maximumConcurrent = 0;
    const runCycle = vi.fn(async () => {
      concurrent += 1;
      maximumConcurrent = Math.max(maximumConcurrent, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 2));
      concurrent -= 1;
      return { remoteWriteCount: 0 };
    });
    const worker = createPollingShadowRuntimeWorker(
      () => ({ runOnce: runCycle }),
      new AbortController().signal,
      1,
    );
    const context = {} as never;

    await worker.components[0]!.start(context);
    await vi.waitFor(() => expect(runCycle.mock.calls.length).toBeGreaterThan(1));
    await worker.components[0]!.stop(context);

    expect(maximumConcurrent).toBe(1);
    const stoppedAt = runCycle.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(runCycle).toHaveBeenCalledTimes(stoppedAt);
  });

  it('lets only the lease holder run the shadow cycle', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'im-steward-shadow-'));
    const databaseFile = join(directory, 'state.sqlite');
    const migrationsDirectory = new URL('../../../db/migrations/', import.meta.url);
    const configText = 'version: 4\nactive_profile: mac-local\n';
    const base = {
      configText,
      configOptions: {
        env: { IM_STEWARD_PLATFORM: 'darwin' },
        hostname: 'synthetic-host',
        realpath: () => null,
      },
      migrationsDirectory,
      leaseTtlMs: 30_000,
      now: () => 1_000,
      components: [],
    } as const;
    const primary = await startRuntime({
      ...base,
      database: openDatabase(databaseFile),
      identity: {
        holder: 'primary-instance',
        host: 'synthetic-host',
        profile: 'mac-local',
      },
    });
    const cycle = vi.fn(async () => undefined);
    try {
      const secondary = await runOnce(
        {
          ...base,
          database: openDatabase(databaseFile),
          identity: {
            holder: 'secondary-instance',
            host: 'synthetic-host',
            profile: 'mac-local',
          },
        },
        cycle,
      );
      expect(primary.active).toBe(true);
      expect(secondary).toEqual({ active: false, cycleCompleted: false });
      expect(cycle).not.toHaveBeenCalled();
    } finally {
      await primary.stop();
      rmSync(directory, { recursive: true });
    }
  });
});
