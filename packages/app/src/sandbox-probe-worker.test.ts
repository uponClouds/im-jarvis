import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { runSandboxProbeWorker } from './sandbox-probe-worker.js';

describe('sandbox probe worker entrypoint', () => {
  it('passes a bounded JSON request to the probe executor and writes only its result', async () => {
    const root = mkdtempSync(join(tmpdir(), 'im-steward-probe-worker-'));
    const requestPath = join(root, 'request.json');
    const resultPath = join(root, 'result.json');
    const request = { schemaVersion: 1, runId: 'synthetic-run', plan: {} };
    writeFileSync(requestPath, JSON.stringify(request), 'utf8');
    const execute = vi.fn(async () => ({
      schemaVersion: 1,
      runId: 'synthetic-run',
      synthetic: true,
    })) as never;

    await runSandboxProbeWorker(requestPath, resultPath, execute);

    expect(execute).toHaveBeenCalledWith(request);
    expect(JSON.parse(readFileSync(resultPath, 'utf8'))).toEqual({
      schemaVersion: 1,
      runId: 'synthetic-run',
      synthetic: true,
    });
    rmSync(root, { recursive: true, force: true });
  });
});
