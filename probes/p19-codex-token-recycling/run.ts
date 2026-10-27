/**
 * 运行者：OWNER
 * 凭据：OWNER 显式提供独立登录 auth.json；不得使用日常 Codex 登录文件。
 */
import { spawn, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface AuthInspection {
  hashPrefix: string;
  expectedKeyPresent: boolean;
  jsonObject: boolean;
}

export interface IterationEvidence {
  iteration: number;
  beforeHashPrefix: string;
  afterHashPrefix: string;
  authChanged: boolean;
  expectedKeyPresentBefore: boolean;
  expectedKeyPresentAfter: boolean;
  runSucceeded: boolean;
}

export type P19Verdict =
  | { passed: true; refreshCount: number }
  | { passed: false; refreshCount: number; failures: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function inspectAuthFile(
  path: string,
  expectedKey: string,
): Promise<AuthInspection> {
  const contents = await readFile(path);
  const hashPrefix = createHash('sha256').update(contents).digest('hex').slice(0, 8);
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.toString('utf8')) as unknown;
  } catch {
    throw new Error('Codex auth file is not valid JSON');
  }
  const jsonObject = isRecord(parsed);
  return {
    hashPrefix,
    expectedKeyPresent:
      jsonObject && Object.prototype.hasOwnProperty.call(parsed, expectedKey),
    jsonObject,
  };
}

export function buildCodexArgs(): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-user-config',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    'Return exactly the text synthetic-ok. Do not use tools.',
  ];
}

export function buildCodexSpawnOptions(
  taskRoot: string,
  codexHome: string,
  userHome: string,
): SpawnOptions {
  return {
    cwd: taskRoot,
    env: {
      CODEX_HOME: codexHome,
      HOME: userHome,
      LANG: 'en_US.UTF-8',
      PATH: process.env.PATH,
    },
    shell: false,
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: 120_000,
  };
}

export function evaluateP19(iterations: IterationEvidence[]): P19Verdict {
  const failures: string[] = [];
  if (iterations.length !== 5) failures.push('expected exactly five iterations');
  for (const iteration of iterations) {
    if (!iteration.runSucceeded) {
      failures.push(`iteration ${iteration.iteration} failed`);
    }
    if (
      !iteration.expectedKeyPresentBefore ||
      !iteration.expectedKeyPresentAfter
    ) {
      failures.push(`iteration ${iteration.iteration} auth structure invalid`);
    }
  }
  const refreshCount = iterations.filter((iteration) => iteration.authChanged).length;
  return failures.length === 0
    ? { passed: true, refreshCount }
    : { passed: false, refreshCount, failures };
}

async function atomicCopy(source: string, destination: string): Promise<void> {
  const temporary = `${destination}.${process.pid}.tmp`;
  await copyFile(source, temporary);
  await chmod(temporary, 0o600);
  await rename(temporary, destination);
}

function requiredSourceAuthFile(): string {
  const configured = process.env.P19_CODEX_AUTH_FILE;
  if (configured === undefined || !isAbsolute(configured)) {
    throw new Error('P19_CODEX_AUTH_FILE must be an absolute path');
  }
  const source = resolve(configured);
  const dailyAuth = resolve(join(homedir(), '.codex', 'auth.json'));
  const repository = resolve(process.cwd());
  if (source === dailyAuth) {
    throw new Error('daily Codex auth file is forbidden');
  }
  if (source === repository || source.startsWith(`${repository}/`)) {
    throw new Error('credential files inside the repository are forbidden');
  }
  return source;
}

function expectedAuthKey(): string {
  const key = process.env.P19_EXPECTED_AUTH_KEY ?? 'tokens';
  if (!/^[A-Za-z0-9_.-]{1,64}$/u.test(key)) {
    throw new Error('P19_EXPECTED_AUTH_KEY is invalid');
  }
  return key;
}

async function runCodex(taskRoot: string, codexHome: string, userHome: string): Promise<boolean> {
  return await new Promise<boolean>((resolveChild) => {
    const child = spawn(
      'codex',
      buildCodexArgs(),
      buildCodexSpawnOptions(taskRoot, codexHome, userHome),
    );
    child.once('error', () => resolveChild(false));
    child.once('close', (code, signal) => {
      resolveChild(code === 0 && signal === null);
    });
  });
}

async function main(): Promise<void> {
  if (process.env.IM_STEWARD_OWNER_CONFIRMED !== 'P19') {
    throw new Error('OWNER confirmation missing');
  }
  const sourceAuth = requiredSourceAuthFile();
  const expectedKey = expectedAuthKey();
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'im-steward-p19-'));
  const masterHome = join(temporaryRoot, 'master-codex-home');
  const masterAuth = join(masterHome, 'auth.json');
  const iterations: IterationEvidence[] = [];
  try {
    await mkdir(masterHome, { recursive: true, mode: 0o700 });
    await copyFile(sourceAuth, masterAuth);
    await chmod(masterAuth, 0o600);
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const taskRoot = await mkdtemp(join(temporaryRoot, `task-${iteration}-`));
      const taskCodexHome = join(taskRoot, 'codex-home');
      const taskUserHome = join(taskRoot, 'user-home');
      const taskAuth = join(taskCodexHome, 'auth.json');
      try {
        await mkdir(taskCodexHome, { recursive: true, mode: 0o700 });
        await mkdir(taskUserHome, { recursive: true, mode: 0o700 });
        await copyFile(masterAuth, taskAuth);
        await chmod(taskAuth, 0o600);
        const before = await inspectAuthFile(taskAuth, expectedKey);
        const runSucceeded = await runCodex(
          taskRoot,
          taskCodexHome,
          taskUserHome,
        );
        const after = await inspectAuthFile(taskAuth, expectedKey);
        await atomicCopy(taskAuth, masterAuth);
        iterations.push({
          iteration,
          beforeHashPrefix: before.hashPrefix,
          afterHashPrefix: after.hashPrefix,
          authChanged: before.hashPrefix !== after.hashPrefix,
          expectedKeyPresentBefore: before.expectedKeyPresent,
          expectedKeyPresentAfter: after.expectedKeyPresent,
          runSucceeded,
        });
      } finally {
        await rm(taskRoot, { recursive: true, force: true });
      }
    }
    const verdict = evaluateP19(iterations);
    process.stdout.write(`${JSON.stringify({ iterations, verdict }, null, 2)}\n`);
    if (!verdict.passed) process.exitCode = 1;
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void main().catch(() => {
    process.stderr.write('{"error":"p19_probe_failed"}\n');
    process.exitCode = 1;
  });
}
