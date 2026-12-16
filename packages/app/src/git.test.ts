import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localGitSnapshot } from './git.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('localGitSnapshot', () => {
  it('snapshots a local git checkout without requiring any GitHub config, supporting multi-segment repo names', async () => {
    const source = tempDir('jarvis-git-src-');
    execFileSync('git', ['-C', source, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', source, 'config', 'user.email', 'dev@example.com']);
    execFileSync('git', ['-C', source, 'config', 'user.name', 'Dev']);
    writeFileSync(join(source, 'README.md'), 'hello\n');
    execFileSync('git', ['-C', source, 'add', '.']);
    execFileSync('git', ['-C', source, 'commit', '-q', '-m', 'init']);

    const dest = join(tempDir('jarvis-git-dst-'), 'snap');
    const snap = await localGitSnapshot({
      repo: 'group/platform/api-service',
      source,
      dir: dest,
    });
    expect(snap.repo).toBe('group/platform/api-service');
    expect(snap.branch).toBe('main');
    expect(snap.head).toMatch(/^[0-9a-f]{40}$/u);
    const remotes = execFileSync('git', ['-C', dest, 'remote'], { encoding: 'utf8' }).trim();
    expect(remotes).toBe('');
  });

  it('rejects relative source paths and invalid repo names', async () => {
    const dest = join(tempDir('jarvis-git-dst-'), 'snap');
    await expect(localGitSnapshot({ repo: 'bad', source: '/tmp', dir: dest })).rejects.toThrow(/invalid repository/i);
    await expect(localGitSnapshot({ repo: 'org/app', source: 'relative/path', dir: dest })).rejects.toThrow(/absolute/i);
  });
});
