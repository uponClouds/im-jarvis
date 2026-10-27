import { spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runSandboxSelfTest,
  type PersistedSandboxSelfTestReport,
  type SandboxProbeRequest,
  type SandboxSelfTestPlan,
  type SandboxSelfTestProvider,
  type SelfTestRecorder,
} from '../../selftest/index.js';

export interface SeatbeltProcessResult {
  exitCode: number | null;
  timedOut: boolean;
}

interface SeatbeltProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export type SeatbeltProcessRunner = (
  executable: string,
  args: readonly string[],
  options: SeatbeltProcessOptions,
) => Promise<SeatbeltProcessResult>;

export interface SeatbeltProviderFiles {
  readFile(path: string): Promise<string>;
  writeFile(path: string, value: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

export interface SeatbeltWorkspace {
  root: string;
  runtimeRoot: string;
  taskWorkspace: string;
  profilePath: string;
  destroy(): Promise<void>;
}

const nodeFiles: SeatbeltProviderFiles = {
  readFile: (path) => readFile(path, 'utf8'),
  writeFile: async (path, value) => {
    await writeFile(path, value, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  },
  unlink,
};

export async function createSeatbeltWorkspace(): Promise<SeatbeltWorkspace> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'im-steward-seatbelt-')),
  );
  const runtimeRoot = join(root, 'runtime');
  const taskWorkspace = join(root, 'workspace');
  await mkdir(runtimeRoot, { mode: 0o700 });
  await mkdir(taskWorkspace, { mode: 0o700 });
  let destroyed = false;
  return {
    root,
    runtimeRoot,
    taskWorkspace,
    profilePath: join(root, 'seatbelt.sb'),
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      await rm(root, { force: true, recursive: true });
    },
  };
}

function defaultRunProcess(
  executable: string,
  args: readonly string[],
  options: SeatbeltProcessOptions,
): Promise<SeatbeltProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(executable, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: 'ignore',
    });
    let finished = false;
    let timedOut = false;
    const finish = (exitCode: number | null): void => {
      if (finished) return;
      finished = true;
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
}

function validRunId(runId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(runId);
}

export class SeatbeltSelfTestProvider implements SandboxSelfTestProvider {
  readonly id = 'seatbelt';
  private readonly files: SeatbeltProviderFiles;
  private readonly runProcess: SeatbeltProcessRunner;

  constructor(
    private readonly options: {
      profilePath: string;
      nodeBinary: string;
      workerPath: string;
      taskWorkspace: string;
      environment: NodeJS.ProcessEnv;
      files?: SeatbeltProviderFiles;
      runProcess?: SeatbeltProcessRunner;
      timeoutMs?: number;
    },
  ) {
    this.files = options.files ?? nodeFiles;
    this.runProcess = options.runProcess ?? defaultRunProcess;
  }

  async run(request: SandboxProbeRequest): Promise<unknown> {
    if (!validRunId(request.runId)) {
      throw new Error('invalid self-test run ID');
    }
    const requestPath = join(
      this.options.taskWorkspace,
      `selftest-${request.runId}.json`,
    );
    const resultPath = join(
      this.options.taskWorkspace,
      `selftest-${request.runId}-result.json`,
    );
    try {
      await this.files.writeFile(requestPath, JSON.stringify(request));
      const result = await this.runProcess(
        '/usr/bin/sandbox-exec',
        [
          '-f',
          this.options.profilePath,
          this.options.nodeBinary,
          this.options.workerPath,
          requestPath,
          resultPath,
        ],
        {
          cwd: this.options.taskWorkspace,
          env: this.options.environment,
          timeoutMs: this.options.timeoutMs ?? 30_000,
        },
      );
      if (result.exitCode !== 0 || result.timedOut) {
        throw new Error('Seatbelt self-test worker failed');
      }
      try {
        return JSON.parse(await this.files.readFile(resultPath)) as unknown;
      } catch {
        throw new Error('Seatbelt self-test worker failed');
      }
    } finally {
      await Promise.all([
        this.files.unlink(requestPath).catch(() => undefined),
        this.files.unlink(resultPath).catch(() => undefined),
      ]);
    }
  }
}

export function buildSeatbeltEnvironment(
  source: NodeJS.ProcessEnv,
  input: {
    gatewayPort: number;
    runtimeBin: string;
    taskWorkspace: string;
  },
): NodeJS.ProcessEnv {
  if (
    !Number.isInteger(input.gatewayPort) ||
    input.gatewayPort < 1 ||
    input.gatewayPort > 65_535
  ) {
    throw new Error('invalid Seatbelt port');
  }
  const proxyUrl = `http://127.0.0.1:${input.gatewayPort}`;
  const environment: NodeJS.ProcessEnv = {
    ALL_PROXY: proxyUrl,
    HOME: input.taskWorkspace,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    NO_PROXY: '',
    PATH: `${input.runtimeBin}:/usr/bin:/bin`,
    TEMP: input.taskWorkspace,
    TMP: input.taskWorkspace,
    TMPDIR: input.taskWorkspace,
  };
  for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE'] as const) {
    if (source[key] !== undefined) environment[key] = source[key];
  }
  return environment;
}

export async function runSeatbeltSelfTestGate<T>(input: {
  provider: SandboxSelfTestProvider;
  profile: string;
  plan: SandboxSelfTestPlan;
  recorder: SelfTestRecorder;
  createAgentRun(selftestId: number): T | Promise<T>;
  now?: () => number;
  createRunId?: () => string;
}): Promise<{
  selftest: PersistedSandboxSelfTestReport;
  agentRun: T;
}> {
  const selftest = await runSandboxSelfTest({
    provider: input.provider,
    profile: input.profile,
    plan: input.plan,
    recorder: input.recorder,
    now: input.now,
    createRunId: input.createRunId,
  });
  if (
    !selftest.passed ||
    selftest.checks.length !== 8 ||
    selftest.checks.some((check) => check.status !== 'pass')
  ) {
    throw new Error('Seatbelt self-test did not pass');
  }
  const agentRun = await input.createAgentRun(selftest.selftestId);
  return { selftest, agentRun };
}
