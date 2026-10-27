import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CodexLoginManager } from './auth.js';

const temporaryRoots: string[] = [];

async function fixture(): Promise<{
  masterAuthPath: string;
  manager: CodexLoginManager;
  taskRoot: string;
}> {
  const root = await mkdtemp(join(tmpdir(), 'im-steward-c06-auth-test-'));
  temporaryRoots.push(root);
  const masterAuthPath = join(root, 'master', 'auth.json');
  const taskRoot = join(root, 'task');
  await mkdir(join(root, 'master'));
  await writeFile(masterAuthPath, '{"synthetic":"master"}', {
    encoding: 'utf8',
    flag: 'wx',
  });
  return {
    masterAuthPath,
    manager: new CodexLoginManager(masterAuthPath),
    taskRoot,
  };
}

afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  await Promise.all(
    temporaryRoots.splice(0).map((path) =>
      rm(path, { force: true, recursive: true }),
    ),
  );
});

describe('CodexLoginManager', () => {
  it('copies a dedicated master into a task CODEX_HOME, recycles it and destroys the task root', async () => {
    const state = await fixture();
    const value = await state.manager.withTaskLogin(
      state.taskRoot,
      async ({ authPath, codexHome, userHome }) => {
        expect(codexHome).toBe(join(state.taskRoot, 'codex-home'));
        expect(userHome).toBe(join(state.taskRoot, 'user-home'));
        expect(await readFile(authPath, 'utf8')).toBe('{"synthetic":"master"}');
        return 'completed';
      },
    );

    expect(value).toBe('completed');
    expect(await readFile(state.masterAuthPath, 'utf8')).toBe(
      '{"synthetic":"master"}',
    );
    await expect(access(state.taskRoot)).rejects.toThrow();
  });

  it('atomically recycles a refreshed task login even when the turn throws', async () => {
    const state = await fixture();

    await expect(
      state.manager.withTaskLogin(state.taskRoot, async ({ authPath }) => {
        await writeFile(authPath, '{"synthetic":"refreshed"}', 'utf8');
        throw new Error('synthetic turn failure');
      }),
    ).rejects.toThrow(/turn failure/u);

    expect(await readFile(state.masterAuthPath, 'utf8')).toBe(
      '{"synthetic":"refreshed"}',
    );
    await expect(access(state.taskRoot)).rejects.toThrow();
  });

  it('serializes tasks so two task copies cannot race the master login', async () => {
    const state = await fixture();
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstPaused = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = state.manager.withTaskLogin(
      state.taskRoot,
      async ({ authPath }) => {
        order.push('first-start');
        await firstPaused;
        await writeFile(authPath, '{"synthetic":"first"}', 'utf8');
        order.push('first-end');
      },
    );
    const secondRoot = join(state.taskRoot, '..', 'task-two');
    const second = state.manager.withTaskLogin(secondRoot, async ({ authPath }) => {
      order.push('second-start');
      expect(await readFile(authPath, 'utf8')).toBe('{"synthetic":"first"}');
      order.push('second-end');
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['first-start']);
    releaseFirst?.();
    await Promise.all([first, second]);
    expect(order).toEqual([
      'first-start',
      'first-end',
      'second-start',
      'second-end',
    ]);
  });

  it('rejects relative master and task paths without touching files', async () => {
    expect(() => new CodexLoginManager('relative/auth.json')).toThrow(
      /absolute/u,
    );
    const state = await fixture();
    await expect(
      state.manager.withTaskLogin('relative-task', async () => undefined),
    ).rejects.toThrow(/absolute/u);
    await expect(
      state.manager.withTaskLogin('/', async () => undefined),
    ).rejects.toThrow(/temporary directory/u);
    const unsafe = new CodexLoginManager(join(state.taskRoot, 'auth.json'));
    await expect(
      unsafe.withTaskLogin(state.taskRoot, async () => undefined),
    ).rejects.toThrow(/contain the master auth/u);
  });
});
