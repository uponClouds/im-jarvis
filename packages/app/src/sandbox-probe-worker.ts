import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import {
  executeSandboxProbes,
  type SandboxProbeRequest,
} from '../../sandbox/src/selftest/probe.js';

export async function runSandboxProbeWorker(
  requestPath: string,
  resultPath: string,
  execute: typeof executeSandboxProbes = executeSandboxProbes,
): Promise<void> {
  const request = JSON.parse(
    await readFile(requestPath, 'utf8'),
  ) as SandboxProbeRequest;
  const result = await execute(request);
  await writeFile(resultPath, JSON.stringify(result), {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
}

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(entrypoint).href
) {
  const requestPath = process.argv[2];
  const resultPath = process.argv[3];
  if (requestPath === undefined || resultPath === undefined) {
    process.exitCode = 1;
  } else {
    void runSandboxProbeWorker(requestPath, resultPath).catch(() => {
      process.exitCode = 1;
    });
  }
}
