import { randomUUID } from 'node:crypto';
import { hostname, platform } from 'node:os';
import { pathToFileURL } from 'node:url';

import { executeCli } from './cli.js';
import { createNodeActions } from './node-actions.js';

export async function main(argv: readonly string[]): Promise<number> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    const actions = createNodeActions({
      env: process.env,
      hostname: hostname(),
      instanceId: randomUUID(),
      now: Date.now,
      platform: platform(),
      signal: controller.signal,
    });
    return await executeCli(argv, actions, (line) => {
      process.stdout.write(`${line}\n`);
    });
  } catch {
    process.stdout.write('{"ok":false,"error":"startup_failed"}\n');
    return 1;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(entrypoint).href
) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
