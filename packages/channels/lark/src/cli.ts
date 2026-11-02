import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** The platform answered and refused the request. */
export class LarkApiError extends Error {
  override readonly name = 'LarkApiError';
}

/** The request may or may not have reached the platform. */
export class LarkTransportError extends Error {
  override readonly name = 'LarkTransportError';
}

export type Exec = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal: AbortSignal },
) => Promise<{ stdout: string; failed: boolean; reason: string }>;

export type Spawn = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal },
) => AsyncIterable<string>;

const passthroughEnv = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'] as const;

function safeEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of passthroughEnv) if (source[key] !== undefined) env[key] = source[key];
  return env;
}

export const nodeExec: Exec = async (file, args, options) =>
  await new Promise((resolve) => {
    execFile(file, [...args], { ...options, encoding: 'utf8', shell: false }, (error, stdout) => {
      resolve({ stdout: stdout ?? '', failed: error !== null, reason: error === null ? '' : error.message });
    });
  });

/**
 * Streams stdout lines of a long-running command. stdin stays open as a pipe:
 * `lark-cli event consume` exits as soon as its stdin reaches EOF.
 */
/** Last few stderr lines, single-spaced and capped: enough to say why a stream died. */
export function stderrSummary(tail: string): string {
  return tail.split('\n').map((line) => line.trim()).filter(Boolean).slice(-3).join(' | ').slice(-300);
}

export const nodeSpawn: Spawn = async function* (file, args, options) {
  const child = spawn(file, [...args], { env: options.env, signal: options.signal, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  // stderr is only kept as a short rolling tail, used when the stream fails.
  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderrTail = `${stderrTail}${chunk}`.slice(-2_048); });
  const closed = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
  const lines = createInterface({ input: child.stdout });
  let failure: Error | null = null;
  // Without a listener a failed spawn would crash the whole process.
  child.on('error', (error) => {
    if (!options.signal.aborted) failure = error;
    lines.close();
  });
  child.stdin.on('error', () => {});
  try {
    for await (const line of lines) yield line;
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && failure === null) child.kill();
  }
  if (failure !== null) throw failure;
  if (!options.signal.aborted) {
    const code = await closed;
    const reason = stderrSummary(stderrTail);
    throw new Error(`stream exited unexpectedly (code ${String(code)})${reason === '' ? '' : `: ${reason}`}`);
  }
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface LarkCliOptions {
  path: string;
  profile?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  exec?: Exec;
  spawn?: Spawn;
}

/** Thin wrapper over `lark-cli`; argument arrays only, never a shell. */
export class LarkCli {
  readonly #options: LarkCliOptions;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: LarkCliOptions) {
    this.#options = options;
    this.#env = safeEnv(options.env ?? process.env);
  }

  #withProfile(args: readonly string[]): string[] {
    return this.#options.profile === undefined ? [...args] : [...args, '--profile', this.#options.profile];
  }

  /** Runs a command and returns `data` from `{ ok: true, data }`. */
  async call(args: readonly string[], signal: AbortSignal): Promise<Record<string, unknown>> {
    const exec = this.#options.exec ?? nodeExec;
    const result = await exec(this.#options.path, this.#withProfile(args), {
      env: this.#env,
      timeout: this.#options.timeoutMs ?? 30_000,
      maxBuffer: 16 * 1024 * 1024,
      signal,
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout) as unknown;
    } catch {
      throw new LarkTransportError(result.failed ? `lark-cli failed: ${result.reason}` : 'lark-cli returned invalid JSON');
    }
    if (isRecord(parsed) && parsed.ok === true) return isRecord(parsed.data) ? parsed.data : {};
    if (isRecord(parsed) && parsed.ok === false) {
      const error = isRecord(parsed.error) ? parsed.error : {};
      const message = typeof error.message === 'string' ? error.message : typeof parsed.msg === 'string' ? parsed.msg : '';
      // Code and platform message only (e.g. why a card was rejected); never request content.
      throw new LarkApiError(`lark api error ${String(error.code ?? parsed.code ?? 'unknown')}${message === '' ? '' : `: ${message.slice(0, 200)}`}`);
    }
    throw new LarkTransportError('lark-cli response shape changed');
  }

  stream(args: readonly string[], signal: AbortSignal): AsyncIterable<string> {
    const run = this.#options.spawn ?? nodeSpawn;
    return run(this.#options.path, this.#withProfile(args), { env: this.#env, signal });
  }
}
