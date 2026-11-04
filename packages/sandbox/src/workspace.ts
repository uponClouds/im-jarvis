import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, copyFile, cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { buildSeatbeltProfile, commandLineToolsBin } from './profile.ts';
import type { SeatbeltProfileInput } from './profile.ts';

export interface TaskSandbox {
  readonly root: string;
  /** Copied binaries and scripts (read-only inside the sandbox). */
  readonly runtimeRoot: string;
  /** Disposable, writable task directory. */
  readonly workspace: string;
  readonly profilePath: string;
  /** A host file outside the sandbox that the worker must not be able to read. */
  readonly canaryPath: string;
  stage(source: string, options?: { name?: string; executable?: boolean }): Promise<string>;
  /** Copies a whole directory (symlinks resolved) into the runtime. */
  stageDir(source: string, name: string): Promise<string>;
  /** Writes a small file (e.g. a launcher script) into the runtime. */
  writeRuntimeFile(name: string, content: string, executable: boolean): Promise<string>;
  writeProfile(input: Omit<SeatbeltProfileInput, 'runtimeRoot' | 'taskWorkspace'>): Promise<void>;
  destroy(): Promise<void>;
}

/** Creates the per-run directories under the OS temp dir; everything is removed on destroy. */
export async function createTaskSandbox(): Promise<TaskSandbox> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'jarvis-sandbox-')));
  const canaryRoot = await realpath(await mkdtemp(join(tmpdir(), 'jarvis-canary-')));
  const runtimeRoot = join(root, 'runtime');
  const workspace = join(root, 'workspace');
  await mkdir(runtimeRoot, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  const canaryPath = join(canaryRoot, 'canary');
  await writeFile(canaryPath, randomBytes(16).toString('hex'), { mode: 0o600 });
  // Scripts run with Node's type stripping and need an ES module scope.
  await writeFile(join(runtimeRoot, 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
  const profilePath = join(root, 'seatbelt.sb');
  let destroyed = false;
  return {
    root,
    runtimeRoot,
    workspace,
    profilePath,
    canaryPath,
    async stage(source, options = {}) {
      const target = join(runtimeRoot, options.name ?? basename(source));
      await copyFile(await realpath(source), target);
      await chmod(target, options.executable === true ? 0o755 : 0o644);
      return target;
    },
    async stageDir(source, name) {
      const target = join(runtimeRoot, name);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await cp(await realpath(source), target, { recursive: true, dereference: true });
      return target;
    },
    async writeRuntimeFile(name, content, executable) {
      const target = join(runtimeRoot, name);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, content, { mode: executable ? 0o755 : 0o644 });
      return target;
    },
    async writeProfile(input) {
      await writeFile(profilePath, buildSeatbeltProfile({ ...input, runtimeRoot, taskWorkspace: workspace }), { mode: 0o600 });
    },
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      await Promise.all([rm(root, { recursive: true, force: true }), rm(canaryRoot, { recursive: true, force: true })]);
    },
  };
}

export interface SandboxedResult {
  exitCode: number | null;
  timedOut: boolean;
}

export type SandboxRunner = (
  profilePath: string,
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<SandboxedResult>;

/** Runs a short command under `sandbox-exec`; output is discarded. */
export const runSandboxed: SandboxRunner = async (profilePath, command, args, options) =>
  await new Promise((resolve) => {
    const child = spawn('/usr/bin/sandbox-exec', ['-f', profilePath, command, ...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: 'ignore',
    });
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);
    child.once('error', () => finish(null));
    child.once('exit', (code) => finish(code));
  });

/** Environment for sandboxed processes: no inherited secrets, proxy for egress. */
export function sandboxEnvironment(input: {
  home: string;
  runtimeBin: string;
  proxyPort: number;
  /** Owner-trusted runs: bin directories of the extra tool paths. */
  toolBins?: readonly string[];
  extra?: Record<string, string>;
  source?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const proxy = `http://127.0.0.1:${input.proxyPort}`;
  const env: NodeJS.ProcessEnv = {
    HOME: input.home,
    TMPDIR: input.home,
    TMP: input.home,
    TEMP: input.home,
    PATH: [input.runtimeBin, commandLineToolsBin, ...(input.toolBins ?? []), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    all_proxy: proxy,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    ...input.extra,
  };
  for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE'] as const) {
    const value = (input.source ?? process.env)[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}
