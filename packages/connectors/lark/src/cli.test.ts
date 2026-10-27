import { describe, expect, it, vi } from 'vitest';

import {
  buildEventArgs,
  buildHistoryArgs,
  createLarkCliTransport,
  nodeCommandExecutor,
  nodeLineSpawner,
  type CommandExecutor,
  type LineSpawner,
} from './cli.js';

describe('Lark CLI transport', () => {
  it('builds bounded user history and bot event commands', () => {
    expect(
      buildHistoryArgs({
        conversationId: 'oc_synthetic_chat',
        startMs: 1_792_922_400_999,
        endMs: 1_792_922_700_999,
        pageToken: 'synthetic-next-page',
        profile: 'synthetic-profile',
      }),
    ).toEqual([
      'api',
      'GET',
      '/open-apis/im/v1/messages',
      '--as',
      'user',
      '--params',
      JSON.stringify({
        container_id_type: 'chat',
        container_id: 'oc_synthetic_chat',
        start_time: '1792922400',
        end_time: '1792922700',
        sort_type: 'ByCreateTimeAsc',
        page_size: 50,
        page_token: 'synthetic-next-page',
      }),
      '--format',
      'json',
      '--profile',
      'synthetic-profile',
    ]);
    expect(buildEventArgs('synthetic-profile')).toEqual([
      'event',
      'consume',
      'im.message.receive_v1',
      '--as',
      'bot',
      '--jq',
      '{chat_id,message_id,create_time}',
      '--profile',
      'synthetic-profile',
    ]);
  });

  it('uses argument arrays, bounded output and a credential-free environment', async () => {
    const calls: Array<{
      file: string;
      args: readonly string[];
      options: Parameters<CommandExecutor>[2];
    }> = [];
    const execute: CommandExecutor = async (file, args, options) => {
      calls.push({ file, args, options });
      return { stdout: '{"ok":true,"data":{"items":[]}}' };
    };
    const stream: LineSpawner = async function* () {};
    const transport = createLarkCliTransport({
      env: {
        HOME: '/synthetic/home',
        PATH: '/synthetic/bin',
        LANG: 'en_US.UTF-8',
        BUSINESS_ACCESS_VALUE: 'must-not-propagate',
      },
      execute,
      stream,
      timeoutMs: 2_000,
    });
    const controller = new AbortController();

    await expect(
      transport.execute(['im', 'synthetic'], controller.signal),
    ).resolves.toContain('"ok":true');
    expect(calls).toEqual([
      {
        file: 'lark-cli',
        args: ['im', 'synthetic'],
        options: {
          env: {
            HOME: '/synthetic/home',
            PATH: '/synthetic/bin',
            LANG: 'en_US.UTF-8',
          },
          maxBuffer: 8 * 1024 * 1024,
          shell: false,
          signal: controller.signal,
          timeout: 2_000,
        },
      },
    ]);
  });

  it.each(['nonzero', 'timeout', 'cancel'])('redacts %s command failures', async () => {
    const execute: CommandExecutor = async () => {
      throw new Error('synthetic command detail must not escape');
    };
    const transport = createLarkCliTransport({
      env: { HOME: '/synthetic/home' },
      execute,
      stream: async function* () {},
    });

    await expect(
      transport.execute(['im', 'synthetic'], new AbortController().signal),
    ).rejects.toThrow('lark-cli command failed');
  });

  it('executes a local process without a shell and enforces timeout/cancellation', async () => {
    const base = {
      env: { PATH: process.env.PATH },
      maxBuffer: 8_192,
      shell: false as const,
      signal: new AbortController().signal,
      timeout: 2_000,
    };
    await expect(
      nodeCommandExecutor(
        process.execPath,
        ['-e', 'process.stdout.write("synthetic-ok")'],
        base,
      ),
    ).resolves.toEqual({ stdout: 'synthetic-ok' });
    await expect(
      nodeCommandExecutor(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 1000)'],
        { ...base, timeout: 10 },
      ),
    ).rejects.toBeInstanceOf(Error);
    await expect(
      nodeCommandExecutor(process.execPath, ['-e', 'process.exit(7)'], base),
    ).rejects.toBeInstanceOf(Error);

    const controller = new AbortController();
    const cancelled = nodeCommandExecutor(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 1000)'],
      { ...base, signal: controller.signal },
    );
    controller.abort();
    await expect(cancelled).rejects.toBeInstanceOf(Error);
  });

  it('streams bounded lines and stops its child process on cancellation', async () => {
    const controller = new AbortController();
    const lines: string[] = [];
    for await (const line of nodeLineSpawner(
      process.execPath,
      [
        '-e',
        'process.stdout.write("first\\nsecond\\n"); setInterval(() => {}, 1000)',
      ],
      {
        env: { PATH: process.env.PATH },
        maxBuffer: 8_192,
        shell: false,
        signal: controller.signal,
      },
    )) {
      lines.push(line);
      if (lines.length === 2) controller.abort();
    }
    expect(lines).toEqual(['first', 'second']);

    await expect(async () => {
      for await (const line of nodeLineSpawner(
        process.execPath,
        ['-e', 'process.stdout.write("x".repeat(2048))'],
        {
          env: { PATH: process.env.PATH },
          maxBuffer: 1_024,
          shell: false,
          signal: new AbortController().signal,
        },
      )) {
        // No complete line is expected before the output bound rejects it.
        void line;
      }
    }).rejects.toThrow('output exceeded its bound');
  });

  it('keeps stdin open for unbounded lark event consumers', async () => {
    const lines: string[] = [];
    for await (const line of nodeLineSpawner(
      process.execPath,
      [
        '-e',
        'process.stdin.resume(); setTimeout(() => { process.stdout.write(process.stdin.readableEnded ? "ended\\n" : "open\\n"); process.exit(0); }, 20)',
      ],
      {
        env: { PATH: process.env.PATH },
        maxBuffer: 8_192,
        shell: false,
        signal: new AbortController().signal,
      },
    )) {
      lines.push(line);
    }
    expect(lines).toEqual(['open']);
  });

  it('reports the fixed event ready marker before consuming callbacks', async () => {
    const ready = vi.fn();
    const lines: string[] = [];
    for await (const line of nodeLineSpawner(
      process.execPath,
      [
        '-e',
        'process.stderr.write("[event] ready event_key=card.action.trigger\\n"); process.stdout.write("{}\\n")',
      ],
      {
        env: { PATH: process.env.PATH },
        maxBuffer: 8_192,
        shell: false,
        signal: new AbortController().signal,
        onReady: ready,
      },
    )) {
      lines.push(line);
    }
    expect(ready).toHaveBeenCalledOnce();
    expect(lines).toEqual(['{}']);
  });

  it('redacts injected stream failures and rejects invalid resource bounds', async () => {
    const transport = createLarkCliTransport({
      env: { HOME: '/synthetic/home' },
      execute: async () => ({ stdout: '' }),
      stream() {
        throw new Error('sensitive stream detail');
      },
    });
    await expect(async () => {
      for await (const line of transport.stream(
        ['event'],
        new AbortController().signal,
      )) {
        // The injected source fails before producing a line.
        void line;
      }
    }).rejects.toThrow('lark-cli event stream failed');
    expect(() =>
      createLarkCliTransport({ env: {}, maxBufferBytes: 1 }),
    ).toThrow('output bound');
    expect(() => createLarkCliTransport({ env: {}, timeoutMs: 0 })).toThrow(
      'timeout',
    );
  });
});
