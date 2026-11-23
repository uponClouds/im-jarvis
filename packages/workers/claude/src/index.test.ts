import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CapabilitySession, WorkerApprovalRequest } from '@im-jarvis/kernel';
import { ClaudeWorker, nodeExec, permissionFor, projectFolder } from './index.ts';

const sessionId = '11111111-2222-4333-8444-555555555555';

describe('permissionFor', () => {
  const cwd = '/work/app';
  it('lets reads inside the working directory and Jarvis\'s own tools through', () => {
    expect(permissionFor('Read', { file_path: '/work/app/src/a.ts' }, cwd, 'investigate')).toBe('allow');
    expect(permissionFor('Grep', { pattern: 'x', path: '/work/app/src' }, cwd, 'investigate')).toBe('allow');
    expect(permissionFor('Glob', { pattern: '**/*.ts' }, cwd, 'investigate')).toBe('allow');
    expect(permissionFor('mcp__hub__github_issue_read', {}, cwd, 'investigate')).toBe('allow');
  });

  it('turns commands, outside reads, outside writes and anything else into an approval request', () => {
    expect(permissionFor('Bash', { command: 'git log -5', description: '看提交' }, cwd, 'investigate')).toEqual({ kind: 'command', command: 'git log -5', cwd, reason: '看提交', detail: null });
    expect(permissionFor('Read', { file_path: '/Users/example/.ssh/id_ed25519' }, cwd, 'investigate')).toMatchObject({ kind: 'command', command: 'Read /Users/example/.ssh/id_ed25519' });
    expect(permissionFor('Read', { file_path: '/work/app/.env' }, cwd, 'investigate')).toMatchObject({ kind: 'command', command: 'Read /work/app/.env' });
    expect(permissionFor('Edit', { file_path: '/etc/hosts' }, cwd, 'fix')).toMatchObject({ kind: 'file', detail: '/etc/hosts' });
    expect(permissionFor('WebFetch', { url: 'https://example.com' }, cwd, 'investigate')).toMatchObject({ kind: 'permissions' });
    expect(permissionFor('SomethingNew', {}, cwd, 'investigate')).toMatchObject({ kind: 'permissions' });
  });

  it('asks before any edit while acting, even inside the directory', () => {
    expect(permissionFor('Edit', { file_path: '/work/app/package.json' }, cwd, 'act')).toMatchObject({ kind: 'file', detail: '/work/app/package.json' });
    expect(permissionFor('Read', { file_path: '/work/app/package.json' }, cwd, 'act')).toBe('allow');
  });

  it('allows edits inside the worktree only when fixing', () => {
    expect(permissionFor('Edit', { file_path: '/work/app/src/a.ts' }, cwd, 'fix')).toBe('allow');
    expect(permissionFor('Write', { file_path: '/work/app/src/a.ts' }, cwd, 'investigate')).toBe('deny');
    expect(permissionFor('Edit', { file_path: '/work/app/../other/a.ts' }, cwd, 'fix')).toMatchObject({ kind: 'file' });
  });
});

describe('ClaudeWorker', () => {
  let root: string;
  let projects: string;
  let ownerCwd: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'jarvis-claude-worker-')));
    projects = join(root, 'projects');
    ownerCwd = join(root, 'owner-repo');
    mkdirSync(ownerCwd, { recursive: true });
    mkdirSync(join(projects, projectFolder(ownerCwd)), { recursive: true });
    writeFileSync(join(projects, projectFolder(ownerCwd), `${sessionId}.jsonl`), '{"type":"user"}\n');
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function worker(reply: Record<string, unknown> = { is_error: false, result: '断连是网关空闲超时，已加心跳。' }, extra: Partial<Omit<ConstructorParameters<typeof ClaudeWorker>[0], 'model'>> & { model?: string | null } = {}) {
    const runs: { args: string[]; cwd: string; env: NodeJS.ProcessEnv; transcriptThere: boolean; timeoutMs: number }[] = [];
    const registered: CapabilitySession[] = [];
    const instance = new ClaudeWorker({
      claudeBinary: '/bin/claude',
      nodeBinary: '/bin/node',
      bridgeScript: '/r/mcp-bridge.ts',
      projectsDir: projects,
      workdirRoot: join(root, 'workdirs'),
      timeoutMs: 60_000,
      ...(extra.model === null ? {} : { model: extra.model ?? 'test-model' }),
      environment: { HOME: '/Users/example', USER: 'example', LOGNAME: 'example', PATH: '/usr/bin', LANG: 'zh_CN.UTF-8', DEEPSEEK_API_KEY: 'synthetic', GITHUB_TOKEN: 'synthetic' },
      hub: { port: 4001, register: (session) => { registered.push(session); return { key: 'k1', revoke() {} }; } },
      exec: async (_file, args, options) => {
        const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] ?? '' : '';
        runs.push({ args: [...args], cwd: options.cwd, env: options.env, timeoutMs: options.timeoutMs, transcriptThere: existsSync(join(projects, projectFolder(options.cwd), `${resumed}.jsonl`)) });
        // A saved run leaves its session (a new fork, or the resumed one) where Claude Code keeps it.
        const id = args.includes('--fork-session') ? `aaaaaaaa-0000-4000-8000-00000000000${runs.length}` : resumed === '' ? `bbbbbbbb-0000-4000-8000-00000000000${runs.length}` : resumed;
        if (!args.includes('--no-session-persistence')) {
          mkdirSync(join(projects, projectFolder(options.cwd)), { recursive: true });
          writeFileSync(join(projects, projectFolder(options.cwd), `${id}.jsonl`), `{"run":${runs.length}}\n`);
        }
        return { stdout: JSON.stringify({ session_id: id, ...reply }), failed: false };
      },
      addWorktree: async (_repo, dir) => { mkdirSync(dir, { recursive: true }); },
      repoRoot: async (dir) => dir,
      ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'model')),
    });
    return { instance, runs, registered };
  }

  const capabilities: CapabilitySession = { capabilities: [], invoke: async () => ({ status: 'denied', reason: 'x' }) };
  const task = (extra: Record<string, unknown> = {}) => ({
    taskId: 't1', ticketId: 'k1', mode: 'investigate' as const, brief: '查 WebSocket 断连', repo: null, ownerTrusted: true, environment: 'full' as const,
    session: { id: sessionId, cwd: ownerCwd }, capabilities, signal: new AbortController().signal, ...extra,
  });

  it('forks the owner\'s session in its own directory, gated by Jarvis, with none of the owner\'s settings or secrets', async () => {
    const t = worker();
    // Without a work item to keep it under, the fork is never saved.
    expect(await t.instance.run(task({ ticketId: null }))).toEqual({ report: '断连是网关空闲超时，已加心跳。' });
    const run = t.runs[0];
    expect(run?.cwd).toBe(ownerCwd);
    expect(run?.args).toEqual(expect.arrayContaining(['-p', '--resume', sessionId, '--fork-session', '--no-session-persistence', '--strict-mcp-config', '--model', 'test-model']));
    const flag = (name: string) => run?.args[(run.args.indexOf(name)) + 1];
    expect(flag('--setting-sources')).toBe('');
    expect(flag('--permission-mode')).toBe('manual');
    expect(flag('--permission-prompts')).toBe('host');
    expect(flag('--permission-prompt-tool')).toBe('mcp__hub__jarvis_permission');
    expect(JSON.parse(flag('--mcp-config') ?? '{}')).toEqual({ mcpServers: { hub: { command: '/bin/node', args: ['/r/mcp-bridge.ts'], env: { JARVIS_HUB_PORT: '4001', JARVIS_HUB_SESSION: 'k1' } } } });
    expect(Object.keys(run?.env ?? {}).sort()).toEqual(['CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'HOME', 'LANG', 'LOGNAME', 'PATH', 'USER']);
  });

  it('keeps every command in the foreground, so the run ends on its conclusion rather than a background task\'s aftermath', async () => {
    const t = worker(undefined, { environment: { HOME: '/home/o', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0' } });
    await t.instance.run(task({ approve: async () => true }));
    expect(t.runs[0]?.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1');
    const brief = t.runs[0]?.args[(t.runs[0].args.indexOf('-p')) + 1] ?? '';
    expect(brief).toContain('不要放到后台');
    const gate = t.registered[0];
    // Should a background launch still be asked for, it is allowed only as a foreground run.
    expect(await gate?.invoke('jarvis.permission', { tool_name: 'Bash', input: { command: 'find / -name x', run_in_background: true } }))
      .toEqual({ status: 'ok', data: { behavior: 'allow', updatedInput: { command: 'find / -name x' } } });
    expect(await gate?.invoke('jarvis.permission', { tool_name: 'Agent', input: { prompt: 'look', run_in_background: true } }))
      .toEqual({ status: 'ok', data: { behavior: 'allow', updatedInput: { prompt: 'look' } } });
  });

  it('passes the effort, and follows the owner\'s Claude Code model when Jarvis sets none', async () => {
    const t = worker(undefined, { reasoningEffort: 'high' });
    await t.instance.run(task());
    expect(t.runs[0]?.args.slice(t.runs[0].args.indexOf('--effort'), t.runs[0].args.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    const local = worker(undefined, { model: null, localModel: () => 'local-model' });
    await local.instance.run(task());
    expect(local.runs[0]?.args.slice(local.runs[0].args.indexOf('--model'), local.runs[0].args.indexOf('--model') + 2)).toEqual(['--model', 'local-model']);
    const none = worker(undefined, { model: null, localModel: () => 'bad model' });
    await none.instance.run(task());
    expect(none.runs[0]?.args).not.toContain('--model');
  });

  it('answers permission prompts through the task\'s approval, denying without one', async () => {
    const asked: WorkerApprovalRequest[] = [];
    const t = worker();
    await t.instance.run(task({ approve: async (request: WorkerApprovalRequest) => { asked.push(request); return request.command !== 'rm -rf build'; } }));
    const gate = t.registered[0];
    expect(gate?.capabilities.map((capability) => capability.name)).toContain('jarvis.permission');
    const ask = async (tool_name: string, input: Record<string, unknown>) => (await gate?.invoke('jarvis.permission', { tool_name, input, tool_use_id: 'u' }));
    expect(await ask('Bash', { command: 'git status' })).toEqual({ status: 'ok', data: { behavior: 'allow', updatedInput: { command: 'git status' } } });
    expect(await ask('Bash', { command: 'rm -rf build' })).toMatchObject({ status: 'ok', data: { behavior: 'deny' } });
    expect(await ask('Read', { file_path: join(ownerCwd, 'a.ts') })).toMatchObject({ data: { behavior: 'allow' } });
    expect(asked.map((request) => request.command)).toEqual(['git status', 'rm -rf build']);

    const none = worker();
    await none.instance.run(task());
    expect(await none.registered[0]?.invoke('jarvis.permission', { tool_name: 'Bash', input: { command: 'ls' } })).toMatchObject({ data: { behavior: 'deny' } });
  });

  it('fixes in a worktree with a copy of the transcript next to it, removed afterwards', async () => {
    const t = worker();
    await t.instance.run(task({ mode: 'fix' }));
    const run = t.runs[0];
    expect(run?.cwd).toBe(join(root, 'workdirs', 'k1', 'worktree'));
    expect(run?.transcriptThere).toBe(true);
    expect(existsSync(join(projects, projectFolder(run?.cwd ?? '')))).toBe(false);
    expect(readdirSync(join(projects, projectFolder(ownerCwd)))).toEqual([`${sessionId}.jsonl`]);
  });

  it('keeps its fork per work item outside the owner\'s Claude history, and carries on in it next time', async () => {
    const t = worker();
    await t.instance.run(task({ ticketId: 'k7' }));
    const first = t.runs[0];
    expect(first?.args).toEqual(expect.arrayContaining(['--resume', sessionId, '--fork-session']));
    expect(first?.args).not.toContain('--no-session-persistence');
    const fork = 'aaaaaaaa-0000-4000-8000-000000000001';
    expect(existsSync(join(projects, projectFolder(ownerCwd), `${fork}.jsonl`))).toBe(false);
    expect(existsSync(join(root, 'workdirs', 'k7', 'claude', `${fork}.jsonl`))).toBe(true);

    await t.instance.run(task({ ticketId: 'k7' }));
    const second = t.runs[1];
    expect(second?.args.slice(second.args.indexOf('--resume'), second.args.indexOf('--resume') + 2)).toEqual(['--resume', fork]);
    expect(second?.args).not.toContain('--fork-session');
    expect(second?.transcriptThere).toBe(true);
    expect(existsSync(join(projects, projectFolder(ownerCwd), `${fork}.jsonl`))).toBe(false);
    expect(readdirSync(join(projects, projectFolder(ownerCwd)))).toEqual([`${sessionId}.jsonl`]);
  });

  it('drops kept forks of items that are over', async () => {
    const t = worker();
    await t.instance.run(task({ ticketId: 'k5' }));
    await t.instance.run(task({ ticketId: 'k6' }));
    await t.instance.prune((id) => id === 'k6');
    expect(existsSync(join(root, 'workdirs', 'k5', 'claude'))).toBe(false);
    expect(existsSync(join(root, 'workdirs', 'k6', 'claude'))).toBe(true);
  });

  it('starts from the owner\'s session again when the item named another session', async () => {
    const t = worker();
    await t.instance.run(task({ ticketId: 'k8' }));
    const other = '22222222-2222-4333-8444-555555555555';
    writeFileSync(join(projects, projectFolder(ownerCwd), `${other}.jsonl`), '{}\n');
    await t.instance.run(task({ ticketId: 'k8', session: { id: other, cwd: ownerCwd } }));
    expect(t.runs[1]?.args).toEqual(expect.arrayContaining(['--resume', other, '--fork-session']));
  });

  it('refuses without an owner session, outside the full environment, or for an unknown session, and reports Claude\'s own errors', async () => {
    await expect(worker().instance.run(task({ environment: 'sandbox' }))).rejects.toThrow(/完整环境/u);
    await expect(worker().instance.run(task({ session: { id: 'not-a-uuid', cwd: ownerCwd } }))).rejects.toThrow();
    await expect(worker().instance.run(task({ session: { id: '99999999-2222-4333-8444-555555555555', cwd: ownerCwd } }))).rejects.toThrow(/找不到/u);
    await expect(worker({ is_error: true, result: 'Not logged in · Please run /login' }).instance.run(task())).rejects.toThrow(/Not logged in/u);
  });

  it('starts a fresh session when there is none to continue: in the local checkout, a clone, or a scratch directory', async () => {
    const local = join(root, 'local-app');
    mkdirSync(local, { recursive: true });
    const cloned: string[] = [];
    const t = worker(undefined, {
      localRepos: { 'example/app': local },
      snapshot: async (repo, dir) => { cloned.push(repo); mkdirSync(dir, { recursive: true }); },
    });
    await t.instance.run(task({ session: null, repo: 'example/app', ticketId: null }));
    expect(t.runs[0]?.cwd).toBe(local);
    expect(t.runs[0]?.args).not.toContain('--resume');
    expect(t.runs[0]?.args).toContain('--no-session-persistence');
    expect(t.runs[0]?.args[1]).not.toMatch(/接着这个会话/u);

    await t.instance.run(task({ session: null, repo: 'example/other', ticketId: 'k8' }));
    expect(cloned).toEqual(['example/other']);
    expect(t.runs[1]?.cwd).toBe(join(root, 'workdirs', 'k8', 'claude-work', 'repo'));
    await t.instance.run(task({ session: null, repo: 'example/other', ticketId: 'k8' }));
    // The clone is kept for the item, and the next run carries on in the session the first one started.
    expect(cloned).toEqual(['example/other']);
    expect(t.runs[2]?.args.slice(t.runs[2].args.indexOf('--resume'), t.runs[2].args.indexOf('--resume') + 2)).toEqual(['--resume', 'bbbbbbbb-0000-4000-8000-000000000002']);

    await t.instance.run(task({ session: null, repo: null, ticketId: 'k9' }));
    expect(t.runs[3]?.cwd).toBe(join(root, 'workdirs', 'k9', 'claude-work', 'scratch'));
  });

  it('fixes from scratch in a worktree of the local checkout, else in its own clone', async () => {
    const local = join(root, 'local-app');
    mkdirSync(local, { recursive: true });
    const worktrees: string[] = [];
    const t = worker(undefined, {
      localRepos: { 'example/app': local },
      snapshot: async (_repo, dir) => { mkdirSync(dir, { recursive: true }); },
      addWorktree: async (repo, dir) => { worktrees.push(repo); mkdirSync(dir, { recursive: true }); },
    });
    await t.instance.run(task({ session: null, mode: 'fix', repo: 'example/app', ticketId: 'k1' }));
    expect(worktrees).toEqual([local]);
    expect(t.runs[0]?.cwd).toBe(join(root, 'workdirs', 'k1', 'claude-work', 'worktree'));
    await t.instance.run(task({ session: null, mode: 'fix', repo: 'example/other', ticketId: 'k2' }));
    expect(t.runs[1]?.cwd).toBe(join(root, 'workdirs', 'k2', 'claude-work', 'repo'));
  });

  it('continues a session started outside a git repository on the task\'s local checkout', async () => {
    // The owner opened the session in a parent folder (not a repository) and worked in one repository from there.
    const local = join(root, 'local-app-parent');
    mkdirSync(local, { recursive: true });
    const worktrees: string[] = [];
    const t = worker(undefined, {
      localRepos: { 'example/app': local },
      repoRoot: async (dir) => { if (dir === ownerCwd) throw new Error('会话目录不是 git 仓库，无法建修复用的 worktree'); return dir; },
      addWorktree: async (repo, dir) => { worktrees.push(repo); mkdirSync(dir, { recursive: true }); },
    });
    expect(await t.instance.check({ mode: 'fix', session: { id: sessionId, cwd: ownerCwd }, repo: 'example/app' })).toBeNull();
    // No local checkout for the repository: still refused, with the reason.
    expect(await t.instance.check({ mode: 'fix', session: { id: sessionId, cwd: ownerCwd }, repo: 'example/other' })).toMatch(/不是 git 仓库/u);
    await t.instance.run(task({ mode: 'fix', repo: 'example/app', ticketId: 'k9' }));
    expect(worktrees).toEqual([local]);
    expect(t.runs[0]?.cwd).toBe(join(root, 'workdirs', 'k9', 'worktree'));
    expect(t.runs[0]?.args).toEqual(expect.arrayContaining(['--resume', sessionId]));
    expect(t.runs[0]?.transcriptThere).toBe(true);
    // Fixing runs builds and gates too: twice the limit of a look.
    expect(t.runs[0]?.timeoutMs).toBe(120_000);
  });

  it('finds the repository inside a session\'s parent folder when its origin is the task\'s repository', async () => {
    const inside = join(ownerCwd, 'app');
    mkdirSync(inside, { recursive: true });
    const worktrees: string[] = [];
    const remotes: Record<string, string> = { [inside]: 'https://github.com/example/app.git' };
    const make = () => worker(undefined, {
      repoRoot: async (dir) => { if (dir === ownerCwd) throw new Error('会话目录不是 git 仓库，无法建修复用的 worktree'); return dir; },
      remoteOf: async (dir) => remotes[dir] ?? '',
      addWorktree: async (repo, dir) => { worktrees.push(repo); mkdirSync(dir, { recursive: true }); },
    });
    const t = make();
    expect(await t.instance.check({ mode: 'fix', session: { id: sessionId, cwd: ownerCwd }, repo: 'example/app' })).toBeNull();
    await t.instance.run(task({ mode: 'fix', repo: 'example/app', ticketId: 'k8' }));
    expect(worktrees).toEqual([inside]);
    // A folder of that name pointing elsewhere is not taken.
    remotes[inside] = 'https://github.com/someone/app';
    expect(await make().instance.check({ mode: 'fix', session: { id: sessionId, cwd: ownerCwd }, repo: 'example/app' })).toMatch(/不是 git 仓库/u);
  });

  it('says up front whether it can take a session: it must be on file, and a fix needs a git repository there', async () => {
    const t = worker(undefined, { repoRoot: async (dir) => { if (dir === ownerCwd) throw new Error('会话目录不是 git 仓库，无法建修复用的 worktree'); return dir; } });
    expect(await t.instance.check({ mode: 'investigate', session: { id: sessionId, cwd: ownerCwd } })).toBeNull();
    expect(await t.instance.check({ mode: 'fix', session: { id: sessionId, cwd: ownerCwd } })).toMatch(/不是 git 仓库/u);
    expect(await t.instance.check({ mode: 'investigate', session: { id: '99999999-2222-4333-8444-555555555555', cwd: ownerCwd } })).toMatch(/找不到这个会话的记录/u);
    expect(await t.instance.check({ mode: 'investigate', session: { id: sessionId, cwd: null } })).toMatch(/工作目录/u);
    expect(await worker().instance.check({ mode: 'fix', session: { id: sessionId, cwd: ownerCwd } })).toBeNull();
    expect(await worker().instance.check({ mode: 'investigate', session: null })).toBeNull();
    expect(t.runs).toEqual([]);
  });
});

describe('projectFolder', () => {
  it('names a directory the way Claude Code does', () => {
    expect(projectFolder('/private/var/folders/x_y/T/a.b')).toBe('-private-var-folders-x-y-T-a-b');
  });
});

describe('nodeExec', () => {
  it('runs a program with stdin closed and reports failure', async () => {
    const signal = new AbortController().signal;
    expect(await nodeExec('/bin/echo', ['hello'], { cwd: tmpdir(), env: {}, signal, timeoutMs: 10_000 })).toEqual({ stdout: 'hello\n', failed: false });
    expect((await nodeExec('/usr/bin/false', [], { cwd: tmpdir(), env: {}, signal, timeoutMs: 10_000 })).failed).toBe(true);
    expect((await nodeExec('/no/such/program', [], { cwd: tmpdir(), env: {}, signal, timeoutMs: 10_000 })).failed).toBe(true);
  });
});
