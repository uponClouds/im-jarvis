import { execFile, spawn } from 'node:child_process';

export interface CommandOptions {
  env: NodeJS.ProcessEnv;
  maxBuffer: number;
  shell: false;
  signal: AbortSignal;
  timeout: number;
}

export interface LineSpawnOptions {
  env: NodeJS.ProcessEnv;
  maxBuffer: number;
  shell: false;
  signal: AbortSignal;
  onReady?: () => void;
}

export type CommandExecutor = (
  file: string,
  args: readonly string[],
  options: CommandOptions,
) => Promise<{ stdout: string }>;

export type LineSpawner = (
  file: string,
  args: readonly string[],
  options: LineSpawnOptions,
) => AsyncIterable<string>;

export interface LarkCliTransport {
  execute(args: readonly string[], signal: AbortSignal): Promise<string>;
  stream(
    args: readonly string[],
    signal: AbortSignal,
    onReady?: () => void,
  ): AsyncIterable<string>;
}

export interface LarkCliTransportOptions {
  env: NodeJS.ProcessEnv;
  execute?: CommandExecutor;
  stream?: LineSpawner;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export interface HistoryArgsInput {
  conversationId: string;
  startMs: number;
  endMs: number;
  pageToken?: string;
  profile: string;
  descending?: boolean;
}

const environmentKeys = Object.freeze([
  'HOME',
  'PATH',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'XDG_CONFIG_HOME',
] as const);

function boundedString(value: string, label: string): string {
  if (value.length === 0 || value.length > 1_024) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function timestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export function buildHistoryArgs(input: HistoryArgsInput): string[] {
  const startMs = timestamp(input.startMs, 'history start');
  const endMs = timestamp(input.endMs, 'history end');
  if (endMs < startMs) throw new TypeError('history range is invalid');
  const params: Record<string, string | number> = {
    container_id_type: 'chat',
    container_id: boundedString(input.conversationId, 'conversation ID'),
    start_time: `${Math.floor(startMs / 1_000)}`,
    end_time: `${Math.floor(endMs / 1_000)}`,
    sort_type: input.descending === true ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc',
    page_size: 50,
  };
  if (input.pageToken !== undefined) {
    params.page_token = boundedString(input.pageToken, 'page token');
  }
  return [
    'api',
    'GET',
    '/open-apis/im/v1/messages',
    '--as',
    'user',
    '--params',
    JSON.stringify(params),
    '--format',
    'json',
    '--profile',
    boundedString(input.profile, 'profile'),
  ];
}

export function buildEventArgs(profile: string): string[] {
  return [
    'event',
    'consume',
    'im.message.receive_v1',
    '--as',
    'bot',
    '--jq',
    '{chat_id,message_id,create_time}',
    '--profile',
    boundedString(profile, 'profile'),
  ];
}

function safeEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of environmentKeys) {
    const value = source[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export const nodeCommandExecutor: CommandExecutor = async (file, args, options) =>
  await new Promise<{ stdout: string }>((resolveCommand, rejectCommand) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        env: options.env,
        maxBuffer: options.maxBuffer,
        shell: options.shell,
        signal: options.signal,
        timeout: options.timeout,
      },
      (error, stdout) => {
        if (error !== null) {
          rejectCommand(error);
        } else {
          resolveCommand({ stdout });
        }
      },
    );
  });

export const nodeLineSpawner: LineSpawner = async function* (
  file,
  args,
  options,
) {
  const child = spawn(file, [...args], {
    env: options.env,
    shell: options.shell,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stderrBuffer = '';
  let readyReported = false;
  child.stderr.on('data', (chunk: string) => {
    stderrBuffer = `${stderrBuffer}${chunk}`.slice(-4_096);
    let newline = stderrBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = stderrBuffer.slice(0, newline).trim();
      stderrBuffer = stderrBuffer.slice(newline + 1);
      if (
        !readyReported &&
        /^\[event\] ready event_key=[A-Za-z0-9._-]+$/u.test(line)
      ) {
        readyReported = true;
        options.onReady?.();
      }
      newline = stderrBuffer.indexOf('\n');
    }
  });
  let processError = false;
  let closed = false;
  const close = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveClose) => {
      child.once('error', () => {
        processError = true;
      });
      child.once('close', (code, signal) => {
        closed = true;
        resolveClose({ code, signal });
      });
    },
  );
  const abort = (): void => {
    if (!closed) {
      child.stdin.end();
      child.kill('SIGTERM');
    }
  };
  options.signal.addEventListener('abort', abort, { once: true });
  if (options.signal.aborted) abort();
  let buffer = '';
  try {
    for await (const chunk of child.stdout) {
      buffer += String(chunk);
      if (buffer.length > options.maxBuffer) {
        child.kill('SIGTERM');
        throw new Error('lark-cli event output exceeded its bound');
      }
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) yield line;
        newline = buffer.indexOf('\n');
      }
    }
    const finalLine = buffer.trim();
    if (finalLine.length > 0) yield finalLine;
    const result = await close;
    if (
      !options.signal.aborted &&
      (processError || result.code !== 0 || result.signal !== null)
    ) {
      throw new Error('lark-cli event process failed');
    }
  } finally {
    options.signal.removeEventListener('abort', abort);
    if (!closed) {
      child.stdin.end();
      child.kill('SIGTERM');
    }
  }
};

export function createLarkCliTransport(
  options: LarkCliTransportOptions,
): LarkCliTransport {
  const executor = options.execute ?? nodeCommandExecutor;
  const spawner = options.stream ?? nodeLineSpawner;
  const env = safeEnvironment(options.env);
  const maxBuffer = options.maxBufferBytes ?? 8 * 1024 * 1024;
  const timeout = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 1_024) {
    throw new TypeError('lark-cli output bound is invalid');
  }
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new TypeError('lark-cli timeout is invalid');
  }
  return {
    async execute(args, signal) {
      try {
        const result = await executor('lark-cli', args, {
          env,
          maxBuffer,
          shell: false,
          signal,
          timeout,
        });
        return result.stdout;
      } catch {
        throw new Error('lark-cli command failed');
      }
    },
    stream(args, signal, onReady) {
      return async function* () {
        try {
          const source = spawner('lark-cli', args, {
            env,
            maxBuffer,
            shell: false,
            signal,
            ...(onReady === undefined ? {} : { onReady }),
          });
          yield* source;
        } catch {
          throw new Error('lark-cli event stream failed');
        }
      }();
    },
  };
}
