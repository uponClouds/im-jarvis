import { execFile } from 'node:child_process';

export type GhExec = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal?: AbortSignal; cwd?: string },
) => Promise<{ stdout: string; ok: boolean }>;

export const nodeGhExec: GhExec = async (file, args, options) =>
  await new Promise((resolve) => {
    execFile(file, [...args], { ...options, encoding: 'utf8', shell: false }, (error, stdout) => {
      resolve({ stdout: stdout ?? '', ok: error === null });
    });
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

  constructor(options: { path?: string; gitPath?: string; exec?: GhExec; env?: NodeJS.ProcessEnv } = {}) {
    this.#path = options.path ?? 'gh';
    this.#gitPath = options.gitPath ?? 'git';
    this.#exec = options.exec ?? nodeGhExec;
    const source = options.env ?? process.env;
    this.#env = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0' };
    for (const key of passthroughEnv) if (source[key] !== undefined) this.#env[key] = source[key];
  }

  async gh(args: readonly string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
    const result = await this.#exec(this.#path, args, {
      env: this.#env,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (!result.ok) throw new Error(`gh ${args[0] ?? ''} ${args[1] ?? ''} failed`);
    return result.stdout;
  }

  async git(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
    const result = await this.#exec(this.#gitPath, ['-C', cwd, ...args], {
      env: this.#env,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      ...(signal === undefined ? {} : { signal }),
    });
    if (!result.ok) throw new Error(`git ${args[0] ?? ''} failed`);
    return result.stdout;
  }

  /** True when gh has a usable login. Output (which may name the account) is discarded. */
  async authenticated(): Promise<boolean> {
    try {
      await this.gh(['auth', 'status', '--hostname', 'github.com'], { timeoutMs: 15_000 });
      return true;
    } catch {
      return false;
    }
  }
}
