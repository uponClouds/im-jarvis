import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  AllowlistError,
  checkRepository,
  fingerprintMatch,
  formatViolations,
  parseAllowlist,
  runCheck,
  scanText,
} from './check_private_data.js';

const temporaryDirectories: string[] = [];
const synthetic = (...parts: string[]): string => parts.join('');

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('scanText', () => {
  it('detects real-looking home directory paths', () => {
    const first = synthetic('/', 'Users', '/', 'alice', '/', 'Documents', '/notes.txt');
    const second = synthetic('/', 'home', '/', 'developer', '/', 'project', '/config.json');

    expect(scanText('notes.md', `${first}\n${second}`)).toMatchObject([
      { ruleId: 'home-path', line: 1 },
      { ruleId: 'home-path', line: 2 },
    ]);
  });

  it('allows documented home directory placeholders', () => {
    const first = synthetic('/', 'Users', '/', 'example', '/', 'project');
    const second = synthetic('/', 'home', '/', 'user', '/', 'project');

    expect(scanText('docs/example.md', `${first}\n${second}`)).toEqual([]);
  });

  it('detects Lark identifiers with long payloads', () => {
    const first = synthetic('ou_', 'A1b2C3d4E5f6G7h8');
    const second = synthetic('cli_', '1234567890abcdefABCDEF');

    expect(scanText('fixture.txt', `${first}\n${second}`)).toMatchObject([
      { ruleId: 'lark-id', line: 1 },
      { ruleId: 'lark-id', line: 2 },
    ]);
  });

  it('does not flag short or malformed Lark identifiers', () => {
    expect(scanText('fixture.txt', 'ou_short\nuser_1234567890abcdef')).toEqual([]);
  });

  it('detects supported secret and token shapes', () => {
    const apiKey = synthetic('sk', '-', 'syntheticvalue1234567890');
    const githubToken = synthetic('ghp', '_', 'SyntheticValue1234567890');
    const awsKey = synthetic('AK', 'IA', '1234567890ABCDEF');
    const privateKey = synthetic('-----BEGIN RSA ', 'PRIVATE', ' KEY-----');
    const bearer = synthetic('Bearer', ' ', 'synthetic-token-value-1234567890');

    const violations = scanText(
      'fixture.txt',
      [apiKey, githubToken, awsKey, privateKey, bearer].join('\n'),
    );

    expect(violations).toHaveLength(5);
    expect(violations.every(({ ruleId }) => ruleId === 'secret')).toBe(true);
  });

  it('does not flag bare or short secret prefixes', () => {
    const shortApiKey = synthetic('sk', '-', 'short');
    const shortBearer = synthetic('Bearer', ' ', 'short');

    expect(scanText('fixture.txt', `${shortApiKey}\n${shortBearer}`)).toEqual([]);
  });

  it('detects non-placeholder email addresses', () => {
    const first = synthetic('person', '@', 'corp.test');
    const second = synthetic('owner', '+alerts', '@', 'internal.invalid');

    expect(scanText('fixture.txt', `${first}\n${second}`)).toMatchObject([
      { ruleId: 'email', line: 1 },
      { ruleId: 'email', line: 2 },
    ]);
  });

  it('allows reserved example email domains', () => {
    const first = synthetic('person', '@', 'example.com');
    const second = synthetic('owner', '@', 'example.org');

    expect(scanText('fixture.txt', `${first}\n${second}`)).toEqual([]);
  });
});

describe('allowlist', () => {
  it('suppresses only the exact documented match', () => {
    const token = synthetic('sk', '-', 'syntheticvalue1234567890');
    const allowlist = parseAllowlist(
      `${JSON.stringify({
        rule: 'secret',
        path: 'docs/example.md',
        sha256: fingerprintMatch(token),
        reason: 'Synthetic token shown in security documentation.',
      })}\n`,
    );

    expect(scanText('docs/example.md', token, allowlist)).toEqual([]);
    expect(scanText('docs/other.md', token, allowlist)).toHaveLength(1);
  });

  it('rejects an allowlist entry without a reason', () => {
    const entry = JSON.stringify({
      rule: 'secret',
      path: 'docs/example.md',
      sha256: fingerprintMatch(synthetic('sk', '-', 'syntheticvalue1234567890')),
    });

    expect(() => parseAllowlist(entry)).toThrow(AllowlistError);
    expect(() => parseAllowlist(entry)).toThrow(/line 1.*reason/u);
  });
});

describe('repository scan', () => {
  it('scans only files tracked by git', async () => {
    const repository = await mkdtemp(join(tmpdir(), 'im-steward-private-data-'));
    temporaryDirectories.push(repository);
    execFileSync('git', ['init', '--quiet'], { cwd: repository });

    await writeFile(join(repository, 'safe.txt'), 'safe fixture\n', 'utf8');
    await writeFile(
      join(repository, 'untracked.txt'),
      synthetic('sk', '-', 'untrackedSynthetic1234567890'),
      'utf8',
    );
    execFileSync('git', ['add', 'safe.txt'], { cwd: repository });

    expect(await checkRepository(repository)).toEqual([]);

    await writeFile(
      join(repository, 'tracked.txt'),
      synthetic('sk', '-', 'trackedSynthetic1234567890'),
      'utf8',
    );
    execFileSync('git', ['add', 'tracked.txt'], { cwd: repository });

    expect(await checkRepository(repository)).toMatchObject([
      { filePath: 'tracked.txt', ruleId: 'secret', line: 1 },
    ]);
  });

  it('formats violations without echoing the sensitive match', () => {
    const token = synthetic('sk', '-', 'syntheticvalue1234567890');
    const [violation] = scanText('fixture.txt', token);

    expect(violation).toBeDefined();
    const output = formatViolations([violation!]);
    expect(output).not.toContain(token);
    expect(output).toContain('fixture.txt:1:1');
    expect(output).toContain('secret');
    expect(output).toContain(fingerprintMatch(token));
  });

  it('returns a failing exit code for a tracked fake token', async () => {
    const repository = await mkdtemp(join(tmpdir(), 'im-steward-private-data-'));
    temporaryDirectories.push(repository);
    execFileSync('git', ['init', '--quiet'], { cwd: repository });
    const token = synthetic('sk', '-', 'trackedSynthetic1234567890');
    await writeFile(join(repository, 'tracked.txt'), token, 'utf8');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: repository });
    const output: string[] = [];

    const exitCode = await runCheck(repository, {
      log: (message) => output.push(message),
      error: (message) => output.push(message),
    });

    expect(exitCode).toBe(1);
    expect(output.join('\n')).not.toContain(token);
  });
});
