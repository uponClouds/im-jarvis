import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import type { AppServerConnection, JsonObject } from './protocol.js';

export function createNodeAppServerConnection(input: {
  command: string;
  args: readonly string[];
  cwd: string;
  environment: NodeJS.ProcessEnv;
  closeTimeoutMs?: number;
}): AppServerConnection {
  const child = spawn(input.command, [...input.args], {
    cwd: input.cwd,
    env: input.environment,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const reader = createInterface({ input: child.stdout });
  let messageListener: ((message: unknown) => void) | undefined;
  let closeListener: ((error: Error) => void) | undefined;
  let terminalError: Error | undefined;
  let exited = false;
  let closing = false;
  const exitWaiters = new Set<() => void>();

  const fail = (error: Error): void => {
    if (terminalError !== undefined) return;
    terminalError = error;
    closeListener?.(error);
  };
  reader.on('line', (line) => {
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch {
      fail(new Error('app-server emitted invalid JSONL'));
      return;
    }
    messageListener?.(message);
  });
  child.stderr.resume();
  child.once('error', () => fail(new Error('app-server process failed')));
  child.once('close', (code, signal) => {
    exited = true;
    reader.close();
    if (!closing || code !== 0 || signal !== null) {
      fail(new Error('app-server process exited unexpectedly'));
    }
    for (const resolve of exitWaiters) resolve();
    exitWaiters.clear();
  });

  return {
    send(message: JsonObject) {
      if (terminalError !== undefined || exited || !child.stdin.writable) {
        throw new Error('cannot write to closed app-server stdin');
      }
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    onMessage(listener) {
      messageListener = listener;
    },
    onClose(listener) {
      closeListener = listener;
      if (terminalError !== undefined) queueMicrotask(() => listener(terminalError!));
    },
    async close() {
      if (exited) return;
      closing = true;
      const closed = new Promise<void>((resolve) => exitWaiters.add(resolve));
      child.stdin.end();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, input.closeTimeoutMs ?? 1_000);
      });
      await Promise.race([closed, timedOut]);
      if (timer !== undefined) clearTimeout(timer);
      if (!exited) {
        child.kill('SIGKILL');
        let forceTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          closed,
          new Promise<void>((resolve) => {
            forceTimer = setTimeout(resolve, input.closeTimeoutMs ?? 1_000);
          }),
        ]);
        if (forceTimer !== undefined) clearTimeout(forceTimer);
        if (!exited) throw new Error('app-server close timed out');
      }
    },
  };
}
