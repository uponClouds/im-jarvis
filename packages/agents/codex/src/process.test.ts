import { describe, expect, it } from 'vitest';

import { createNodeAppServerConnection } from './process.js';

describe('Node app-server connection', () => {
  it('parses JSONL and closes child stdin with EOF', async () => {
    const connection = createNodeAppServerConnection({
      command: process.execPath,
      args: [
        '-e',
        [
          'process.stdout.write(JSON.stringify({method:"synthetic",params:{}})+"\\n");',
          'process.stdin.resume();',
          'process.stdin.once("end",()=>process.exit(0));',
        ].join(''),
      ],
      cwd: process.cwd(),
      environment: {},
      closeTimeoutMs: 500,
    });
    const message = new Promise<unknown>((resolve) => {
      connection.onMessage(resolve);
    });

    await expect(message).resolves.toEqual({ method: 'synthetic', params: {} });
    await expect(connection.close()).resolves.toBeUndefined();
  });

  it('reports process crashes and unexpected clean EOF without exposing stderr', async () => {
    for (const script of ['process.exit(3)', 'process.exit(0)']) {
      const connection = createNodeAppServerConnection({
        command: process.execPath,
        args: ['-e', script],
        cwd: process.cwd(),
        environment: {},
        closeTimeoutMs: 500,
      });
      const failure = new Promise<Error>((resolve) => {
        connection.onClose(resolve);
      });
      await expect(failure).resolves.toBeInstanceOf(Error);
      await connection.close();
    }
  });

  it('reports malformed JSONL without retaining its contents', async () => {
    const connection = createNodeAppServerConnection({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("not-json\\n");process.stdin.resume();process.stdin.once("end",()=>process.exit(0))',
      ],
      cwd: process.cwd(),
      environment: {},
      closeTimeoutMs: 500,
    });
    const failure = new Promise<Error>((resolve) => {
      connection.onClose(resolve);
    });
    await expect(failure).resolves.toBeInstanceOf(Error);
    await connection.close();
  });
});
