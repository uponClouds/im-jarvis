import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildManifest, collectChange, reviewFlagsFor, safeRelativePath } from './change.ts';

let root: string;
let outside: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jarvis-change-'));
  outside = mkdtempSync(join(tmpdir(), 'jarvis-outside-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, 'src', 'login.ts'), 'old');
  writeFileSync(join(root, 'src', 'keep.ts'), 'same');
  writeFileSync(join(root, 'README.md'), 'readme');
  writeFileSync(join(root, '.git', 'config'), '[core]');
  writeFileSync(join(outside, 'host-secret'), 'HOST CONTENT');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const base = { repo: 'example/app', baseBranch: 'main', baseSha: 'abc', branch: 'fix/login', title: 'Fix login', body: 'b' };

describe('collectChange', () => {
  it('returns modified, added and deleted files compared with the manifest', async () => {
    const manifest = await buildManifest(root);
    expect([...manifest.keys()].sort()).toEqual(['README.md', 'src/keep.ts', 'src/login.ts']);
    writeFileSync(join(root, 'src', 'login.ts'), 'new');
    writeFileSync(join(root, 'src', 'added.ts'), 'added');
    unlinkSync(join(root, 'README.md'));
    writeFileSync(join(root, '.git', 'config'), '[core]\nfsmonitor = evil');
    const result = await collectChange({ ...base, root, manifest, reported: ['src/login.ts', 'src/added.ts', 'README.md', 'src/keep.ts'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.change.files.map((f) => [f.path, f.content === null ? null : Buffer.from(f.content, 'base64').toString()])).toEqual([
      ['README.md', null],
      ['src/added.ts', 'added'],
      ['src/login.ts', 'new'],
    ]);
    expect(result.change.flags).toEqual([]);
  });

  it('includes unreported edits to tracked files, flagged', async () => {
    const manifest = await buildManifest(root);
    writeFileSync(join(root, 'src', 'keep.ts'), 'changed quietly');
    const result = await collectChange({ ...base, root, manifest, reported: [] });
    expect(result.ok && result.change.files.map((f) => f.path)).toEqual(['src/keep.ts']);
    expect(result.ok && result.change.flags).toEqual(['unreported_files']);
  });

  it('never follows symlinks or hard links out of the repository', async () => {
    const manifest = await buildManifest(root);
    symlinkSync(join(outside, 'host-secret'), join(root, 'src', 'leak.ts'));
    linkSync(join(outside, 'host-secret'), join(root, 'src', 'hard.ts'));
    rmSync(join(root, 'src', 'keep.ts'));
    symlinkSync(outside, join(root, 'lib'));
    writeFileSync(join(root, 'src', 'login.ts'), 'new');
    const result = await collectChange({ ...base, root, manifest, reported: ['src/leak.ts', 'src/hard.ts', 'lib/host-secret', '../outside', '/etc/passwd', 'src/login.ts'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const contents = result.change.files.map((f) => (f.content === null ? '' : Buffer.from(f.content, 'base64').toString()));
    expect(contents.join('')).not.toContain('HOST CONTENT');
    expect(result.change.files.map((f) => f.path)).toEqual(['src/keep.ts', 'src/login.ts']);
    expect(result.change.flags).toContain('skipped_files');
  });

  it('flags secrets, CI, lockfiles and manifests, and keeps the executable bit', async () => {
    const manifest = await buildManifest(root);
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'on: push');
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lock');
    writeFileSync(join(root, 'src', 'login.ts'), `const key = '${['sk', 'abcdefghijklmnopqrstuvwx'].join('-')}';`);
    writeFileSync(join(root, 'run.sh'), '#!/bin/sh');
    chmodSync(join(root, 'run.sh'), 0o755);
    const result = await collectChange({ ...base, root, manifest, reported: ['.github/workflows/ci.yml', 'pnpm-lock.yaml', 'src/login.ts', 'run.sh'] });
    expect(result.ok && result.change.flags).toEqual(['ci_config', 'lockfile', 'secret']);
    expect(result.ok && result.change.files.find((f) => f.path === 'run.sh')?.mode).toBe('100755');
  });

  it('refuses empty or oversized changes', async () => {
    const manifest = await buildManifest(root);
    expect(await collectChange({ ...base, root, manifest, reported: ['src/keep.ts'] })).toEqual({ ok: false, reason: '没有实际改动' });
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
    expect(await collectChange({ ...base, root, manifest, reported: ['big.bin'] })).toMatchObject({ ok: false });
  });
});

describe('path and flag helpers', () => {
  it('accepts only safe relative paths', () => {
    expect(safeRelativePath('src/a.ts')).toBe('src/a.ts');
    expect(safeRelativePath('./src/a.ts')).toBe('src/a.ts');
    for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', '.git/hooks/pre-commit', '.git', 'a\\b']) expect(safeRelativePath(bad)).toBeNull();
  });

  it('classifies review-relevant paths', () => {
    expect(reviewFlagsFor('.github/workflows/ci.yml')).toEqual(['ci_config']);
    expect(reviewFlagsFor('web/package.json')).toEqual(['dependency_manifest']);
    expect(reviewFlagsFor('src/a.ts')).toEqual([]);
  });
});
