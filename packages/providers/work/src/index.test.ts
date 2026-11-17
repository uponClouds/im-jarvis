import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeSessions, codexSessions, combineSessions, searchSessions, workSearchCapability } from './index.ts';

const day = 86_400_000;
const now = Date.parse('2026-11-10T12:00:00Z');
const fakeKey = ['sk', 'ABCDEFGHIJKLMNOPQRSTUV'].join('-');

const line = (value: Record<string, unknown>) => JSON.stringify(value);
const user = (text: string, at: string, extra: Record<string, unknown> = {}) => line({ type: 'user', timestamp: at, cwd: '/work/voice-service', gitBranch: 'feat/keda', message: { role: 'user', content: text }, ...extra });
const assistant = (text: string, at: string) => line({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'thinking', thinking: '内部思考' }, { type: 'text', text }, { type: 'tool_use', name: 'Bash', input: {} }] } });

describe('claude sessions', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'jarvis-work-'));
    mkdirSync(join(dir, '-work-voice-service'));
    writeFileSync(join(dir, '-work-voice-service', 's1.jsonl'), [
      line({ type: 'custom-title', customTitle: 'KEDA 扩缩容改造' }),
      user('把 HPA 换成 KEDA，按 WebSocket 连接数扩容', '2026-11-09T10:00:00Z'),
      assistant('已改 keda-scaledobject.yaml：去掉 80% 内存触发器，保留连接数 45 和 CPU 70%。', '2026-11-09T10:05:00Z'),
      line({ type: 'user', timestamp: '2026-11-09T10:06:00Z', message: { role: 'user', content: [{ type: 'tool_result', content: '工具输出不该出现' }] } }),
      user('<system-reminder>提醒</system-reminder>', '2026-11-09T10:07:00Z'),
      user('元信息', '2026-11-09T10:07:30Z', { isMeta: true }),
      user('子代理的话', '2026-11-09T10:07:40Z', { isSidechain: true }),
      user(`token 是 ${fakeKey}，记一下 KEDA`, '2026-11-09T10:08:00Z'),
      'not json',
    ].join('\n'));
    mkdirSync(join(dir, '-work-billing'));
    writeFileSync(join(dir, '-work-billing', 's2.jsonl'), [
      user('账单导出的 CSV 少了一列', '2026-11-10T09:00:00Z', { cwd: '/work/billing', gitBranch: 'main' }),
    ].join('\n'));
    writeFileSync(join(dir, '-work-billing', 'old.jsonl'), user('很久以前的 KEDA 讨论', '2026-10-01T09:00:00Z', { cwd: '/work/billing' }));
    utimesSync(join(dir, '-work-billing', 'old.jsonl'), new Date('2026-10-01T09:00:00Z'), new Date('2026-10-01T09:00:00Z'));
    mkdirSync(join(dir, '-work-billing', 'memory'));
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('gives the directory the session is filed under, even when it moved into a worktree later', () => {
    writeFileSync(join(dir, '-work-billing', 's3.jsonl'), [
      user('先看下导出', '2026-11-10T09:00:00Z', { cwd: '/work/billing' }),
      user('在 worktree 里接着改', '2026-11-10T09:10:00Z', { cwd: '/work/billing/.claude/worktrees/fix-csv' }),
    ].join('\n'));
    expect(claudeSessions(dir)(now - 30 * day).find((session) => session.id === 's3')?.cwd).toBe('/work/billing');
  });

  it('keeps only what the owner and Claude said, with title, project, branch and time', () => {
    const sessions = claudeSessions(dir)(now - 30 * day);
    const keda = sessions.find((session) => session.id === 's1');
    expect(keda).toMatchObject({ title: 'KEDA 扩缩容改造', cwd: '/work/voice-service', branch: 'feat/keda', lastAt: Date.parse('2026-11-09T10:08:00Z') });
    expect(keda?.texts.map((text) => text.role)).toEqual(['user', 'assistant', 'user']);
    expect(JSON.stringify(keda)).not.toMatch(/工具输出|提醒|元信息|子代理|内部思考/u);
    expect(keda?.texts.at(-1)?.text).toBe('[疑似凭据，已隐藏]');
    expect(JSON.stringify(sessions)).not.toContain(fakeKey);
  });

  it('finds sessions by keywords, newest first, with snippets and credentials hidden', () => {
    const found = searchSessions(claudeSessions(dir)(now - 14 * day), { query: 'KEDA 内存', limit: 3 });
    expect(found.map((session) => session.id)).toEqual(['s1']);
    const snippets = found[0]?.matches.map((match) => match.text).join('\n') ?? '';
    expect(snippets).toContain('去掉 80% 内存触发器');
    expect(snippets).not.toContain(fakeKey);
  });

  it('lists what the owner worked on lately when there is no query', () => {
    const recent = searchSessions(claudeSessions(dir)(now - 14 * day), { query: '', limit: 5 });
    expect(recent.map((session) => session.id)).toEqual(['s2', 's1']);
    expect(recent[0]?.matches[0]?.text).toContain('账单导出');
  });

  it('serves the search as a read-only capability', async () => {
    const capability = workSearchCapability({ sessions: claudeSessions(dir), now: () => now });
    expect(capability.name).toBe('work.sessions.search');
    expect(capability.risk({ query: 'x', days: 14, limit: 3 }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal })).toBe(0);
    const result = await capability.execute({ query: 'CSV', days: 14, limit: 3 }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal }) as { title: string | null; project: string }[];
    expect(result).toEqual([expect.objectContaining({ project: 'billing', title: null })]);
    const short = workSearchCapability({ sessions: claudeSessions(dir), now: () => now, maxDays: 1 });
    expect(await short.execute({ query: 'KEDA', days: 30, limit: 3 }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal })).toEqual([]);
  });
});

describe('codex sessions', () => {
  let dir: string;
  const item = (role: string, text: string, at: string) => line({ timestamp: at, type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] } });
  const meta = (id: string, source: unknown, at: string) => line({ timestamp: at, type: 'session_meta', payload: { id, timestamp: at, cwd: '/work/voice-service', source, git: { branch: 'feat/ws', commit_hash: 'abc' } } });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'jarvis-codex-'));
    mkdirSync(join(dir, '2026', '11', '09'), { recursive: true });
    writeFileSync(join(dir, '2026', '11', '09', 'rollout-a.jsonl'), [
      meta('thread-a', 'vscode', '2026-11-09T08:00:00Z'),
      item('developer', '系统说明', '2026-11-09T08:00:01Z'),
      item('user', '# AGENTS.md instructions', '2026-11-09T08:00:02Z'),
      item('user', '<environment_context>x</environment_context>', '2026-11-09T08:00:03Z'),
      item('user', '查一下 WebSocket 断连的原因', '2026-11-09T08:01:00Z'),
      line({ timestamp: '2026-11-09T08:01:30Z', type: 'response_item', payload: { type: 'function_call_output', output: '工具输出' } }),
      item('assistant', '断连是网关 60 秒空闲超时导致的，已加心跳。', '2026-11-09T08:05:00Z'),
    ].join('\n'));
    writeFileSync(join(dir, '2026', '11', '09', 'rollout-sub.jsonl'), [
      meta('thread-sub', { subagent: { other: 'guardian' } }, '2026-11-09T08:00:00Z'),
      item('user', 'WebSocket 子代理', '2026-11-09T08:02:00Z'),
    ].join('\n'));
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('reads the owner\'s Codex threads, skipping sub-agents, injected context and tool output', () => {
    const sessions = codexSessions(dir)(now - 30 * day);
    expect(sessions.map((session) => session.id)).toEqual(['thread-a']);
    expect(sessions[0]).toMatchObject({ source: 'codex', cwd: '/work/voice-service', branch: 'feat/ws', title: '查一下 WebSocket 断连的原因' });
    expect(sessions[0]?.texts.map((text) => text.text)).toEqual(['查一下 WebSocket 断连的原因', '断连是网关 60 秒空闲超时导致的，已加心跳。']);
  });

  it('is searched together with Claude sessions, each result saying whose it is and its ID', async () => {
    const claudeDir = mkdtempSync(join(tmpdir(), 'jarvis-claude-'));
    try {
      mkdirSync(join(claudeDir, '-work'));
      writeFileSync(join(claudeDir, '-work', 'c1.jsonl'), user('WebSocket 心跳间隔改成 30 秒', '2026-11-10T01:00:00Z'));
      const sessions = combineSessions(claudeSessions(claudeDir), codexSessions(dir));
      const capability = workSearchCapability({ sessions, now: () => now });
      const found = await capability.execute({ query: 'WebSocket', days: 14, limit: 5 }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal }) as { id: string; assistant: string }[];
      expect(found.map((session) => [session.assistant, session.id])).toEqual([['codex', 'thread-a'], ['claude', 'c1']]);
      const onlyClaude = await capability.execute({ query: 'WebSocket', days: 14, limit: 5, assistant: 'claude' }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal }) as { id: string }[];
      expect(onlyClaude.map((session) => session.id)).toEqual(['c1']);
    } finally {
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });
});
