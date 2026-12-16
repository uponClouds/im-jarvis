import { spawn } from 'node:child_process';

export type GhExec = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal?: AbortSignal; cwd?: string; input?: string },
) => Promise<{ stdout: string; ok: boolean }>;

/** Runs a command with an optional stdin payload (JSON bodies for `gh api --input -`). */
export const nodeGhExec: GhExec = async (file, args, options) =>
  await new Promise((resolve) => {
    const child = spawn(file, [...args], { env: options.env, shell: false, stdio: ['pipe', 'pipe', 'ignore'], ...(options.signal === undefined ? {} : { signal: options.signal }) });
    let stdout = '';
    let overflow = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > options.maxBuffer) {
        overflow = true;
        child.kill('SIGKILL');
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
    child.once('error', () => { clearTimeout(timer); resolve({ stdout: '', ok: false }); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ stdout, ok: code === 0 && !overflow }); });
  });

const passthroughEnv = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSH_AUTH_SOCK'] as const;

/**
 * Thin wrapper over `gh` (and `git` for snapshots). Credentials stay in gh's
 * own store; Jarvis never reads or passes a token.
 */
export class GhCli {
  readonly #path: string;
  readonly #gitPath: string;
  readonly #exec: GhExec;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: { path?: string; gitPath?: string; host?: string; exec?: GhExec; env?: NodeJS.ProcessEnv } = {}) {
    this.#path = options.path ?? 'gh';
    this.#gitPath = options.gitPath ?? 'git';
    this.#exec = options.exec ?? nodeGhExec;
    const source = options.env ?? process.env;
    this.#env = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0' };
    for (const key of passthroughEnv) if (source[key] !== undefined) this.#env[key] = source[key];
    if (options.host !== undefined && options.host !== 'github.com') this.#env.GH_HOST = options.host;
  }

  async gh(args: readonly string[], options: { signal?: AbortSignal; timeoutMs?: number; input?: string } = {}): Promise<string> {
    const result = await this.#exec(this.#path, args, {
      env: this.#env,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.input === undefined ? {} : { input: options.input }),
    });
    if (!result.ok) throw new Error(`gh ${args[0] ?? ''} ${args[1] ?? ''} failed`);
    return result.stdout;
  }

  async git(cwd: string, args: readonly string[], signal?: AbortSignal, timeoutMs = 60_000): Promise<string> {
    const result = await this.#exec(this.#gitPath, ['-C', cwd, ...args], {
      env: this.#env,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      ...(signal === undefined ? {} : { signal }),
    });
    if (!result.ok) throw new Error(`git ${args[0] ?? ''} failed`);
    return result.stdout;
  }

  /** `gh api` with a JSON body on stdin; returns the parsed response. */
  async api(method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, body?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const stdout = await this.gh(
      ['api', '-X', method, path, ...(body === undefined ? [] : ['--input', '-'])],
      { ...(signal === undefined ? {} : { signal }), ...(body === undefined ? {} : { input: JSON.stringify(body) }) },
    );
    const parsed = JSON.parse(stdout) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('unexpected gh api output');
    return parsed as Record<string, unknown>;
  }

  /** True when gh has a usable login. Output (which may name the account) is discarded. */
  async authenticated(host = 'github.com'): Promise<boolean> {
    try {
      await this.gh(['auth', 'status', '--hostname', host], { timeoutMs: 15_000 });
      return true;
    } catch {
      return false;
    }
  }
}
