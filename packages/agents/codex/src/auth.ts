import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export interface CodexTaskLogin {
  authPath: string;
  codexHome: string;
  userHome: string;
}

async function atomicCopy(source: string, destination: string): Promise<void> {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await copyFile(source, temporary);
    await chmod(temporary, 0o600);
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function normalizedAbsolute(path: string, label: string): string {
  if (!isAbsolute(path) || resolve(path) !== path) {
    throw new Error(`${label} must be an absolute normalized path`);
  }
  return path;
}

function isWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function temporaryRoots(): string[] {
  const root = resolve(tmpdir());
  return root.startsWith('/var/') ? [root, `/private${root}`] : [root];
}

export class CodexLoginManager {
  private queue: Promise<void> = Promise.resolve();
  private readonly masterAuthPath: string;

  constructor(masterAuthPath: string) {
    this.masterAuthPath = normalizedAbsolute(masterAuthPath, 'master auth path');
  }

  async withTaskLogin<T>(
    rawTaskRoot: string,
    run: (login: CodexTaskLogin) => T | Promise<T>,
  ): Promise<T> {
    const taskRoot = normalizedAbsolute(rawTaskRoot, 'task root');
    if (!temporaryRoots().some((root) => taskRoot.startsWith(`${root}/`))) {
      throw new Error('task root must be below the temporary directory');
    }
    if (isWithin(taskRoot, this.masterAuthPath)) {
      throw new Error('task root must not contain the master auth file');
    }
    let release: (() => void) | undefined;
    const turn = new Promise<void>((resolveTurn) => {
      release = resolveTurn;
    });
    const previous = this.queue;
    this.queue = previous.then(() => turn);
    await previous;
    try {
      return await this.runExclusive(taskRoot, run);
    } finally {
      release?.();
    }
  }

  private async runExclusive<T>(
    taskRoot: string,
    run: (login: CodexTaskLogin) => T | Promise<T>,
  ): Promise<T> {
    const codexHome = join(taskRoot, 'codex-home');
    const userHome = join(taskRoot, 'user-home');
    const authPath = join(codexHome, 'auth.json');
    let runResult: T | undefined;
    let runError: unknown;
    let runFailed = false;
    try {
      await mkdir(taskRoot, { mode: 0o700, recursive: true });
      await mkdir(codexHome, { mode: 0o700 });
      await mkdir(userHome, { mode: 0o700 });
      await atomicCopy(this.masterAuthPath, authPath);
      try {
        runResult = await run({ authPath, codexHome, userHome });
      } catch (error) {
        runFailed = true;
        runError = error;
      }
      await atomicCopy(authPath, this.masterAuthPath);
      if (runFailed) throw runError;
      return runResult as T;
    } finally {
      await rm(taskRoot, { force: true, recursive: true });
    }
  }
}
