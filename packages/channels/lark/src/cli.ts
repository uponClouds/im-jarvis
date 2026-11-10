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
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal: AbortSignal; cwd?: string },
) => Promise<{ stdout: string; stderr?: string; failed: boolean; reason: string }>;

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
    execFile(file, [...args], { ...options, encoding: 'utf8', shell: false }, (error, stdout, stderr) => {
      // `reason` is only the exit status: the error message would echo the full command line.
      const code = error === null ? null : (error as { code?: unknown }).code;
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '', failed: error !== null, reason: error === null ? '' : `exit ${String(code ?? 'unknown')}` });
    });
  });

export interface LarkCliError {
  type: string | null;
  code: string | number | null;
  message: string;
}

/** Finds lark-cli's `{ "ok": false, "error": {...} }` in output that may hold other text. */
export function parseLarkError(text: string): LarkCliError | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.ok !== false) return null;
  const error = isRecord(parsed.error) ? parsed.error : {};
  const code = typeof error.code === 'number' || typeof error.code === 'string' ? error.code : typeof parsed.code === 'number' ? parsed.code : null;
  const message = typeof error.message === 'string' ? error.message : typeof parsed.msg === 'string' ? parsed.msg : '';
  return { type: typeof error.type === 'string' ? error.type : null, code, message };
}

/** `type code: message`, with URLs (which carry IDs and query strings) removed. */
export function summarizeLarkError(error: LarkCliError): string {
  const message = error.message.replace(/"?https?:\/\/[^\s"]+"?/gu, '<url>').replace(/\s+/gu, ' ').trim();
  return `${error.type ?? 'error'}${error.code === null ? '' : ` ${String(error.code)}`}${message === '' ? '' : `: ${message}`}`.slice(0, 200);
}

/**
 * A refusal means the platform answered and did not act. Network-level
 * failures never qualify: a send may still have arrived (R6).
 */
export function larkErrorFor(error: LarkCliError): LarkApiError | LarkTransportError {
  const summary = `lark ${summarizeLarkError(error)}`;
  const network = error.type === 'network' || error.type === 'timeout';
  return !network && error.code !== null ? new LarkApiError(summary) : new LarkTransportError(summary);
}

/** Why a stream died: lark-cli's JSON error if present, else the last stderr lines. */
export function stderrSummary(tail: string): string {
  const parsed = parseLarkError(tail);
  if (parsed !== null) return summarizeLarkError(parsed);
  return tail.split('\n').map((line) => line.trim()).filter(Boolean).slice(-3).join(' | ').slice(-300);
}

/**
 * Streams stdout lines of a long-running command. stdin stays open as a pipe:
 * `lark-cli event consume` exits as soon as its stdin reaches EOF.
 */
export const nodeSpawn: Spawn = async function* (file, args, options) {
  const child = spawn(file, [...args], { env: options.env, signal: options.signal, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  // stderr is only kept as a short rolling tail, used when the stream fails.
  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderrTail = `${stderrTail}${chunk}`.slice(-8_192); });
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
  async call(args: readonly string[], signal: AbortSignal, options: { cwd?: string } = {}): Promise<Record<string, unknown>> {
    const exec = this.#options.exec ?? nodeExec;
    const result = await exec(this.#options.path, this.#withProfile(args), {
      env: this.#env,
      timeout: this.#options.timeoutMs ?? 30_000,
      maxBuffer: 16 * 1024 * 1024,
      signal,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout) as unknown;
    } catch {
      // lark-cli may print its JSON error to stderr; never echo the command line.
      const error = parseLarkError(`${result.stdout}\n${result.stderr ?? ''}`);
      if (error !== null) throw larkErrorFor(error);
      throw new LarkTransportError(result.failed ? `lark-cli failed (${result.reason})` : 'lark-cli returned invalid JSON');
    }
    if (isRecord(parsed) && parsed.ok === true) return isRecord(parsed.data) ? parsed.data : {};
    const error = parseLarkError(result.stdout);
    if (error !== null) throw larkErrorFor(error);
    throw new LarkTransportError('lark-cli response shape changed');
  }

  /**
   * A command whose output is plain JSON rather than the `{ok, data}` envelope
   * (`auth status`, `auth login`). The text is for matching only; callers must
   * never log it (it may carry a device code).
   */
  async raw(args: readonly string[], signal: AbortSignal, timeoutMs?: number): Promise<{ json: unknown; failed: boolean; text: string }> {
    const exec = this.#options.exec ?? nodeExec;
    const result = await exec(this.#options.path, this.#withProfile(args), {
      env: this.#env,
      timeout: timeoutMs ?? this.#options.timeoutMs ?? 30_000,
      maxBuffer: 1024 * 1024,
      signal,
    });
    let json: unknown = null;
    try {
      json = JSON.parse(result.stdout) as unknown;
    } catch { /* not JSON */ }
    return { json, failed: result.failed, text: `${result.stdout}\n${result.stderr ?? ''}` };
  }

  stream(args: readonly string[], signal: AbortSignal): AsyncIterable<string> {
    const run = this.#options.spawn ?? nodeSpawn;
    return run(this.#options.path, this.#withProfile(args), { env: this.#env, signal });
  }
}
