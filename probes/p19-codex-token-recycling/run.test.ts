import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildCodexArgs,
  buildCodexSpawnOptions,
  evaluateP19,
  inspectAuthFile,
  type IterationEvidence,
} from './run.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('P19 Codex token recycling probe', () => {
  it('hashes a synthetic auth file and reports key presence without values', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'p19-auth-test-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'auth.json');
    await writeFile(
      path,
      JSON.stringify({ tokens: { access_token: 'SYNTHETIC-NOT-A-SECRET' } }),
      { encoding: 'utf8', mode: 0o600 },
    );
    const result = await inspectAuthFile(path, 'tokens');
    expect(result.hashPrefix).toMatch(/^[a-f0-9]{8}$/u);
    expect(result.expectedKeyPresent).toBe(true);
    expect(result.jsonObject).toBe(true);
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC-NOT-A-SECRET');
    expect(JSON.stringify(result)).not.toContain('access_token');
  });

  it('builds a non-interactive, ephemeral, read-only synthetic Codex run', () => {
    expect(buildCodexArgs()).toEqual([
      'exec',
      '--json',
      '--ephemeral',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      'Return exactly the text synthetic-ok. Do not use tools.',
    ]);
  });

  it('closes stdin and bounds every Codex run', () => {
    expect(buildCodexSpawnOptions('/synthetic/task', '/synthetic/codex', '/synthetic/home')).toMatchObject({
      cwd: '/synthetic/task',
      shell: false,
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 120_000,
      env: {
        CODEX_HOME: '/synthetic/codex',
        HOME: '/synthetic/home',
      },
    });
  });

  it('requires five successful iterations with valid auth structure', () => {
    const iterations: IterationEvidence[] = Array.from(
      { length: 5 },
      (_, index) => ({
        iteration: index + 1,
        beforeHashPrefix: '12345678',
        afterHashPrefix: index === 2 ? 'abcdef01' : '12345678',
        authChanged: index === 2,
        expectedKeyPresentBefore: true,
        expectedKeyPresentAfter: true,
        runSucceeded: true,
      }),
    );
    expect(evaluateP19(iterations)).toEqual({
      passed: true,
      refreshCount: 1,
    });
    expect(
      evaluateP19([{ ...iterations[0]!, runSucceeded: false }, ...iterations.slice(1)])
        .passed,
    ).toBe(false);
    expect(evaluateP19(iterations.slice(0, 4)).passed).toBe(false);
  });

  it('rejects malformed JSON with a generic error', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'p19-auth-test-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'auth.json');
    await writeFile(path, 'SYNTHETIC INVALID AUTH', 'utf8');
    await expect(inspectAuthFile(path, 'tokens')).rejects.toThrow(
      'Codex auth file is not valid JSON',
    );
  });
});
