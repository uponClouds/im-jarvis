/** Runs P08 observations inside the Seatbelt profile. */

import { readFile, writeFile } from 'node:fs/promises';

import {
  executeSandboxProbes,
  type SandboxProbeRequest,
} from '../../packages/sandbox/src/selftest/probe.js';

async function main(): Promise<void> {
  const requestPath = process.argv[2];
  const resultPath = process.argv[3];
  if (requestPath === undefined || resultPath === undefined) {
    throw new Error('worker paths are required');
  }
  const request = JSON.parse(
    await readFile(requestPath, 'utf8'),
  ) as SandboxProbeRequest;
  const result = await executeSandboxProbes(request);
  await writeFile(resultPath, JSON.stringify(result), 'utf8');
}

void main().catch(async (error: unknown) => {
  const resultPath = process.argv[3];
  if (resultPath !== undefined) {
    const candidate = error as { code?: unknown; name?: unknown };
    const code =
      typeof candidate?.code === 'string' &&
      /^[A-Z][A-Z0-9_]{1,63}$/u.test(candidate.code)
        ? candidate.code
        : null;
    const name =
      typeof candidate?.name === 'string' &&
      /^(?:Error|TypeError|RangeError|SyntaxError)$/u.test(candidate.name)
        ? candidate.name
        : 'Error';
    try {
      await writeFile(
        resultPath,
        JSON.stringify({ workerFailure: { code, name } }),
        'utf8',
      );
    } catch {
      // The host reports a generic provider failure when even this is denied.
    }
  }
  process.exitCode = 1;
});
