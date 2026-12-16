import { spawn } from 'node:child_process';
import { mkdir, readdir } from 'node:fs/promises';
import { isValidRepoName } from '@im-jarvis/kernel';
import type { RepoSnapshot } from '@im-jarvis/kernel';

const passthroughEnv = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR'] as const;

async function runGit(cwd: string, args: readonly string[], options: { gitPath?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0' };
  for (const key of passthroughEnv) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(options.gitPath ?? 'git', ['-C', cwd, ...args], {
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    let stdout = '';
    let overflow = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 60_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 4 * 1024 * 1024) {
        overflow = true;
        child.kill('SIGKILL');
      }
    });
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error(`git ${args[0] ?? ''} failed`));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && !overflow) resolve(stdout.trim());
      else reject(new Error(`git ${args[0] ?? ''} failed`));
    });
  });
}

/**
 * Forge-agnostic local repository snapshot: copies only committed history from
 * the owner's local checkout into `dir` without touching working tree files,
 * `.git/config`, hooks, or remotes. Works with any Git host or no forge at all.
 */
export async function localGitSnapshot(input: {
  repo: string;
  source: string;
  dir: string;
  signal?: AbortSignal;
  gitPath?: string;
}): Promise<RepoSnapshot> {
  const repo = input.repo.trim();
  if (!isValidRepoName(repo)) throw new Error(`invalid repository "${input.repo}"`);
  if (!input.source.startsWith('/')) throw new Error('local repository path must be absolute');
  await mkdir(input.dir, { recursive: true, mode: 0o700 });
  if ((await readdir(input.dir)).length > 0) throw new Error('snapshot directory must be empty');
  const gitOpts = { ...(input.gitPath === undefined ? {} : { gitPath: input.gitPath }), ...(input.signal === undefined ? {} : { signal: input.signal }) };
  await runGit(input.dir, ['init', '-q'], gitOpts);
  await runGit(
    input.dir,
    ['fetch', '--quiet', '--no-tags', input.source, '+refs/heads/*:refs/remotes/local/*', '+refs/remotes/origin/*:refs/remotes/origin/*'],
    { ...gitOpts, timeoutMs: 10 * 60_000 },
  );
  const upstream = await runGit(input.source, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], gitOpts).catch(() => '');
  const base = upstream.startsWith('origin/') ? upstream : `local/${await runGit(input.source, ['rev-parse', '--abbrev-ref', 'HEAD'], gitOpts)}`;
  const branch = base.slice(base.indexOf('/') + 1);
  await runGit(input.dir, ['checkout', '-q', '-B', branch, `refs/remotes/${base}`], gitOpts);
  const head = await runGit(input.dir, ['rev-parse', 'HEAD'], gitOpts);
  return { repo, dir: input.dir, head, branch };
}
