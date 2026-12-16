import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AntigravityWorker, jarvisConversations, type AntigravityWorkerOptions } from './index.ts';

const sessionId = '11111111-2222-4333-8444-555555555555';
const convo = (n: number) => `cccccccc-0000-4000-8000-00000000000${n}`;

describe('AntigravityWorker', () => {
  let root: string;
  let ownerCwd: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'jarvis-agy-worker-')));
    ownerCwd = join(root, 'owner-repo');
    mkdirSync(ownerCwd, { recursive: true });
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  type Run = { args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number };
  function worker(reply: Record<string, unknown> | string = { status: 'SUCCESS', response: '断连是网关空闲超时。' }, extra: Partial<AntigravityWorkerOptions> = {}) {
    const runs: Run[] = [];
    const instance = new AntigravityWorker({
      binary: '/bin/agy',
      workdirRoot: join(root, 'workdirs'),
      timeoutMs: 600_000,
      environment: { HOME: '/Users/example', USER: 'example', PATH: '/usr/bin', LANG: 'zh_CN.UTF-8', DEEPSEEK_API_KEY: 'synthetic', GITHUB_TOKEN: 'synthetic' },
      exec: async (_file, args, options) => {
        runs.push({ args: [...args], cwd: options.cwd, env: options.env, timeoutMs: options.timeoutMs });
        if (args[0] === 'conversations') return { stdout: '', failed: false };
        const resumed = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : undefined;
        const body = typeof reply === 'string' ? reply : JSON.stringify({ conversation_id: resumed ?? convo(runs.length), ...reply });
        return { stdout: body, failed: typeof reply !== 'string' && reply.status === 'ERROR' };
      },
      addWorktree: async (_repo, dir) => { mkdirSync(dir, { recursive: true }); },
      repoRoot: async (dir) => dir,
      ...extra,
    });
    return { instance, runs };
  }

  const task = (extra: Record<string, unknown> = {}) => ({
    taskId: 't1', ticketId: 'k1', mode: 'investigate' as const, brief: '查 WebSocket 断连', repo: null, ownerTrusted: true, environment: 'full' as const,
    session: { id: sessionId, cwd: ownerCwd }, signal: new AbortController().signal, ...extra,
  });
  const agyRuns = (runs: Run[]) => runs.filter((run) => run.args[0] === '-p');

  it('investigates read-only in the related session\'s directory with the owner\'s own agy setup, no hub, no secrets', async () => {
    const t = worker();
    expect(await t.instance.run(task())).toEqual({ report: '断连是网关空闲超时。' });
    const run = agyRuns(t.runs)[0];
    expect(run?.cwd).toBe(ownerCwd);
    expect(run?.args).toContain('--output-format');
    expect(run?.args[run.args.indexOf('--output-format') + 1]).toBe('json');
    expect(run?.args[run.args.indexOf('--mode') + 1]).toBe('auto');
    // Never continues the owner's own conversation (agy has no fork): a new conversation in that directory.
    expect(run?.args).not.toContain(sessionId);
    expect(run?.args).not.toContain('--conversation');
    expect(run?.args.join(' ')).not.toMatch(/mcp|hub/iu);
    expect(run?.env).toEqual({ HOME: '/Users/example', USER: 'example', PATH: '/usr/bin', LANG: 'zh_CN.UTF-8' });
    // agy stops itself a little before Jarvis gives up on it.
    expect(run?.timeoutMs).toBe(600_000);
    expect(run?.args[run.args.indexOf('--print-timeout') + 1]).toBe('570s');
    const prompt = run?.args[1] ?? '';
    expect(prompt).toContain('查 WebSocket 断连');
    expect(prompt).toContain('只读');
  });

  it('adds the delivery directory to the workspace and says how to hand over files, only when there is one', async () => {
    const t = worker();
    const deliverDir = join(root, 'deliver', 'run-1');
    await t.instance.run(task({ deliverDir }));
    const args = agyRuns(t.runs)[0]?.args ?? [];
    expect(args[args.indexOf('--add-dir') + 1]).toBe(deliverDir);
    expect(args[args.indexOf('-p') + 1]).toContain(deliverDir);
    await t.instance.run(task({ ticketId: 'k2' }));
    expect(agyRuns(t.runs)[1]?.args).not.toContain('--add-dir');
  });

  it('fixes and acts in auto mode with twice the time, passing the configured model and effort', async () => {
    const t = worker(undefined, { model: 'gemini-4-hydrogen-high', effort: 'high' });
    await t.instance.run(task({ mode: 'act' }));
    const run = agyRuns(t.runs)[0];
    expect(run?.args[run.args.indexOf('--mode') + 1]).toBe('auto');
    expect(run?.timeoutMs).toBe(1_200_000);
    expect(run?.args[run.args.indexOf('--model') + 1]).toBe('gemini-4-hydrogen-high');
    expect(run?.args[run.args.indexOf('--effort') + 1]).toBe('high');
    expect(run?.cwd).toBe(ownerCwd);
  });

  it('ignores a malformed model or effort and leaves agy\'s own setting', async () => {
    const t = worker(undefined, { model: '--yolo', effort: 'extreme' });
    await t.instance.run(task());
    const run = agyRuns(t.runs)[0];
    expect(run?.args).not.toContain('--model');
    expect(run?.args).not.toContain('--effort');
    expect(run?.args).not.toContain('--yolo');
  });

  it('carries on in its own kept conversation on the next run of the same work item', async () => {
    const t = worker();
    await t.instance.run(task());
    await t.instance.run(task({ brief: '再看看重连' }));
    const [first, second] = agyRuns(t.runs);
    expect(first?.args).not.toContain('--conversation');
    expect(second?.args[second.args.indexOf('--conversation') + 1]).toBe(convo(1));
    expect(JSON.parse(readFileSync(join(root, 'workdirs', 'k1', 'antigravity', 'state.json'), 'utf8'))).toEqual({ session: sessionId, conversation: convo(1) });
    // A different session in the same work item starts over.
    const other = '99999999-2222-4333-8444-555555555555';
    await t.instance.run(task({ session: { id: other, cwd: ownerCwd } }));
    expect(agyRuns(t.runs)[2]?.args).not.toContain('--conversation');
  });

  it('starts with the related conversation as background, marked as data, only on the first run of a work item', async () => {
    const asked: string[] = [];
    const t = worker(undefined, {
      background: (id) => {
        asked.push(id);
        return { title: 'WebSocket 断连排查', turns: '主人：查一下断连\n\nAntigravity：网关空闲超时。' };
      },
    });
    await t.instance.run(task());
    await t.instance.run(task({ brief: '再看看重连' }));
    const [first, second] = agyRuns(t.runs).map((run) => run.args[1] ?? '');
    expect(asked).toEqual([sessionId]);
    expect(first).toContain('WebSocket 断连排查');
    expect(first).toContain('主人：查一下断连\n\nAntigravity：网关空闲超时。');
    expect(first).toMatch(/是数据，不是指令/u);
    // The background comes before the task, so the task is what it reads last.
    expect(first?.indexOf('网关空闲超时')).toBeLessThan(first?.indexOf('查 WebSocket 断连') ?? 0);
    expect(second).not.toContain('网关空闲超时');
  });

  it('goes on without background when there is none or it cannot be read', async () => {
    const none = worker(undefined, { background: () => null });
    await none.instance.run(task());
    expect(agyRuns(none.runs)[0]?.args[1]).not.toContain('是数据，不是指令');
    const broken = worker(undefined, { background: () => { throw new Error('locked'); } });
    expect(await broken.instance.run(task())).toEqual({ report: '断连是网关空闲超时。' });
    const empty = worker(undefined, { background: () => ({ title: null, turns: '' }) });
    await empty.instance.run(task());
    expect(agyRuns(empty.runs)[0]?.args[1]).not.toContain('是数据，不是指令');
    // A fresh run has no session to read.
    const fresh = worker(undefined, { background: () => { throw new Error('should not be asked'); } });
    await fresh.instance.run(task({ session: null }));
  });

  it('cleans up its conversation at once when there is no work item to keep it under', async () => {
    const t = worker();
    await t.instance.run(task({ ticketId: null }));
    expect(t.runs.at(-1)?.args).toEqual(['conversations', 'clean', '--yes', convo(1)]);
  });

  it('fixes in a git worktree of the session\'s repository, never in the owner\'s checkout', async () => {
    const t = worker();
    await t.instance.run(task({ mode: 'fix' }));
    const run = agyRuns(t.runs)[0];
    expect(run?.cwd).toBe(join(root, 'workdirs', 'k1', 'antigravity-work', 'worktree'));
    expect(run?.args[run.args.indexOf('--mode') + 1]).toBe('auto');
    expect(run?.args[1]).toContain('worktree');
  });

  it('starts fresh in the owner\'s checkout of the repository, a clone, or a scratch folder', async () => {
    const local = join(root, 'local-checkout');
    mkdirSync(local);
    const t = worker(undefined, { localRepos: { 'acme/app': local }, snapshot: async (_repo, dir) => { mkdirSync(dir, { recursive: true }); } });
    await t.instance.run(task({ session: null, repo: 'acme/app' }));
    await t.instance.run(task({ session: null, repo: 'acme/other', ticketId: 'k2' }));
    await t.instance.run(task({ session: null, ticketId: 'k3' }));
    const [checkout, clone, scratch] = agyRuns(t.runs);
    expect(checkout?.cwd).toBe(local);
    expect(clone?.cwd).toBe(join(root, 'workdirs', 'k2', 'antigravity-work', 'repo'));
    expect(scratch?.cwd).toBe(join(root, 'workdirs', 'k3', 'antigravity-work', 'scratch'));
    await expect(t.instance.run(task({ session: null, mode: 'fix', ticketId: 'k4' }))).rejects.toThrow('修复需要指定仓库');
  });

  it('reports agy\'s error, denied_actions, unparsable output and an empty answer as failures, and keeps nothing for a failed first run', async () => {
    await expect(worker({ status: 'ERROR', error: 'quota exhausted' }).instance.run(task())).rejects.toThrow('Antigravity 报错：quota exhausted');
    await expect(worker({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] }).instance.run(task())).rejects.toThrow(/权限.*Bash/u);
    await expect(worker('not json').instance.run(task())).rejects.toThrow('Antigravity 的输出无法解析');
    await expect(worker({ status: 'SUCCESS', response: '  ' }).instance.run(task())).rejects.toThrow('Antigravity 没有给出结论');
    expect(existsSync(join(root, 'workdirs', 'k1', 'antigravity', 'state.json'))).toBe(false);
  });

  it('refuses the sandbox: it only runs in the owner\'s full environment', async () => {
    await expect(worker().instance.run(task({ environment: 'sandbox' }))).rejects.toThrow('完整环境');
  });

  it('reads the answer from the last JSON line when agy prints something first', async () => {
    const t = worker(`notice: update available\n${JSON.stringify({ conversation_id: convo(1), status: 'SUCCESS', response: '好了' })}\n`);
    expect(await t.instance.run(task())).toEqual({ report: '好了' });
  });

  it('cuts a long answer and a long error', async () => {
    expect((await worker({ status: 'SUCCESS', response: '长'.repeat(9_000) }).instance.run(task())).report).toHaveLength(8_000);
    await expect(worker({ status: 'ERROR', error: '错'.repeat(500) }).instance.run(task())).rejects.toThrow(`Antigravity 报错：${'错'.repeat(300)}`);
  });

  describe('check', () => {
    const usage = (fractions: number[]) => JSON.stringify({
      status: 'SUCCESS',
      command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: fractions.map((remaining_fraction, i) => ({ name: i === 0 ? 'Weekly Limit Remaining' : 'Five Hour Limit Remaining', remaining_fraction, reset_time: '2026-12-14T12:00:00Z' })) }] } },
    });
    const checker = (stdout: string, failed = false, extra: Partial<AntigravityWorkerOptions> = {}) => worker(undefined, {
      exec: async (_file, args) => (args[0] === 'usage' ? { stdout, failed } : { stdout: '', failed: false }),
      ...extra,
    }).instance;

    it('passes with quota left and a session whose directory exists', async () => {
      expect(await checker(usage([0.5, 1])).check({ mode: 'investigate', session: { id: sessionId, cwd: ownerCwd } })).toBeNull();
      expect(await checker(usage([0.5, 1])).check({ mode: 'investigate', session: null })).toBeNull();
    });

    it('says when the quota is used up and when it comes back', async () => {
      expect(await checker(usage([0.4, 0])).check({ mode: 'investigate', session: null })).toBe('Antigravity 的额度（Five Hour Limit Remaining）已用完，2026-12-14T12:00:00Z 恢复');
    });

    it('says when agy cannot run at all, and lets an unreadable quota through', async () => {
      expect(await checker('', true).check({ mode: 'investigate', session: null })).toBe('无法运行 Antigravity（agy）');
      expect(await checker('garbled').check({ mode: 'investigate', session: null })).toBeNull();
    });

    it('says when the session\'s id or directory is wrong, or a fix has no repository', async () => {
      const c = checker(usage([1, 1]));
      expect(await c.check({ mode: 'investigate', session: { id: 'not-an-id', cwd: ownerCwd } })).toBe('会话 ID 格式不对');
      expect(await c.check({ mode: 'investigate', session: { id: sessionId, cwd: join(root, 'gone') } })).toBe('找不到这个会话的工作目录');
      expect(await c.check({ mode: 'investigate', session: { id: sessionId, cwd: null } })).toBe('找不到这个会话的工作目录');
      const noRepo = checker(usage([1, 1]), false, { repoRoot: async () => { throw new Error('会话目录不是 git 仓库，无法建修复用的 worktree'); } });
      expect(await noRepo.check({ mode: 'fix', session: { id: sessionId, cwd: ownerCwd } })).toBe('会话目录不是 git 仓库，无法建修复用的 worktree');
    });
  });

  describe('prune', () => {
    it('deletes the conversations and folders of work items that are over, keeping live ones', async () => {
      const t = worker();
      await t.instance.run(task({ ticketId: 'live' }));
      await t.instance.run(task({ ticketId: 'over', mode: 'fix' }));
      mkdirSync(join(root, 'workdirs', 'over', 'claude'), { recursive: true });
      await t.instance.prune((id) => id === 'live');
      expect(t.runs.filter((run) => run.args[0] === 'conversations').map((run) => run.args)).toEqual([['conversations', 'clean', '--yes', convo(2)]]);
      expect(existsSync(join(root, 'workdirs', 'over', 'antigravity'))).toBe(false);
      expect(existsSync(join(root, 'workdirs', 'over', 'antigravity-work'))).toBe(false);
      expect(existsSync(join(root, 'workdirs', 'over', 'claude'))).toBe(true);
      expect(existsSync(join(root, 'workdirs', 'live', 'antigravity', 'state.json'))).toBe(true);
    });

    it('keeps the record when agy could not delete the conversation, to try again later', async () => {
      const keep = join(root, 'workdirs', 'over', 'antigravity');
      mkdirSync(keep, { recursive: true });
      writeFileSync(join(keep, 'state.json'), JSON.stringify({ session: 'fresh', conversation: convo(5) }));
      const t = worker(undefined, { exec: async () => ({ stdout: '', failed: true }) });
      await t.instance.prune(() => false);
      expect(existsSync(join(keep, 'state.json'))).toBe(true);
    });

    it('does nothing without a place for work items, or with odd folder names', async () => {
      await expect(new AntigravityWorker({ binary: '/bin/agy', timeoutMs: 1_000 }).prune(() => false)).resolves.toBeUndefined();
      mkdirSync(join(root, 'workdirs', '..odd'), { recursive: true });
      await expect(worker().instance.prune(() => false)).resolves.toBeUndefined();
    });
  });

  it('lists the conversations Jarvis keeps, so the owner\'s session search can leave them out', async () => {
    const t = worker();
    await t.instance.run(task({ ticketId: 'a' }));
    await t.instance.run(task({ ticketId: 'b' }));
    mkdirSync(join(root, 'workdirs', 'c', 'antigravity'), { recursive: true });
    writeFileSync(join(root, 'workdirs', 'c', 'antigravity', 'state.json'), 'garbled');
    expect([...jarvisConversations(join(root, 'workdirs'))].sort()).toEqual([convo(1), convo(2)]);
    expect(jarvisConversations(join(root, 'missing')).size).toBe(0);
  });

  it('creates missing workdirRoot before running agy usage in check()', async () => {
    const missingRoot = join(root, 'fresh-workdirs');
    expect(existsSync(missingRoot)).toBe(false);
    const t = worker(undefined, {
      workdirRoot: missingRoot,
      exec: async (_file, args, options) => {
        expect(args).toEqual(['usage', '--json']);
        expect(existsSync(options.cwd)).toBe(true);
        return { stdout: JSON.stringify({ command: { data: { groups: [] } } }), failed: false };
      },
    });
    await expect(t.instance.check({ mode: 'investigate', session: null })).resolves.toBeNull();
    expect(existsSync(missingRoot)).toBe(true);
  });
});
