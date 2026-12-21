import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Check } from 'typebox/value';
import { antigravitySessions, claudeSessions, codexSessions, combineSessions, recentTurns, recentWorkProjects, searchSessions, workSearchCapability } from './index.ts';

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
    expect(capability.readOnly).toBe(true);
    expect(capability.risk({ query: 'x', days: 14, limit: 3 }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal })).toBe(0);
    const result = await capability.execute({ query: 'CSV', days: 14, limit: 3 }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal }) as { title: string | null; project: string }[];
    expect(result).toEqual([expect.objectContaining({ project: 'billing', title: null })]);
    const short = workSearchCapability({ sessions: claudeSessions(dir), now: () => now, maxDays: 1 });
    expect(await short.execute({ query: 'KEDA', days: 30, limit: 3 }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal })).toEqual([]);
    // Omitting defaulted days/limit passes schema validation, and timestamps respect the owner's timeZone.
    const zoned = workSearchCapability({ sessions: claudeSessions(dir), now: () => now, timeZone: 'Asia/Shanghai' });
    expect(Check(zoned.parameters, { query: 'CSV' })).toBe(true);
    const local = await zoned.execute({ query: 'CSV' }, { taskId: 't', conversationId: 'c', caller: 'brain', signal: new AbortController().signal }) as { lastActive: string; matches: { at: string }[] }[];
    expect(local[0]?.lastActive).toBe('2026-11-10 17:00');
    expect(local[0]?.matches[0]?.at).toBe('2026-11-10 17:00');
  });

  it('keeps >200 active sessions cached without thrashing and handles incremental appends and rewrites', () => {
    const manyDir = mkdtempSync(join(tmpdir(), 'jarvis-work-many-'));
    const proj = join(manyDir, '-work-big');
    mkdirSync(proj);
    const firstFile = join(proj, 's000.jsonl');
    const growingFile = join(proj, 's001.jsonl');
    try {
      for (let i = 0; i < 250; i += 1) {
        writeFileSync(
          join(proj, `s${String(i).padStart(3, '0')}.jsonl`),
          user(`第 ${i} 个会话内容`, '2026-11-10T09:00:00Z', { cwd: '/work/big' }) + '\n',
        );
      }
      const read = claudeSessions(manyDir);
      expect(read(now - 14 * day)).toHaveLength(250);

      // s000 must still be in cache (not evicted by s200..s249), so a second read does not re-open it.
      chmodSync(firstFile, 0o000);
      expect(read(now - 14 * day)).toHaveLength(250);
      chmodSync(firstFile, 0o600);

      // Appending a new turn to a cached session merges cleanly without losing earlier turns.
      appendFileSync(growingFile, `${assistant('这是追加的第二条回复', '2026-11-10T09:05:00Z')}\n`);
      const afterAppend = read(now - 14 * day).find((s) => s.id === 's001');
      expect(afterAppend?.texts.map((t) => t.text)).toEqual(['第 1 个会话内容', '这是追加的第二条回复']);
      expect(afterAppend?.lastAt).toBe(Date.parse('2026-11-10T09:05:00Z'));

      // Replacing a file with shorter content re-parses from scratch.
      writeFileSync(growingFile, `${user('重写', '2026-11-10T09:10:00Z', { cwd: '/work/big' })}\n`);
      const afterRewrite = read(now - 14 * day).find((s) => s.id === 's001');
      expect(afterRewrite?.texts.map((t) => t.text)).toEqual(['重写']);
    } finally {
      chmodSync(firstFile, 0o600);
      rmSync(manyDir, { recursive: true, force: true });
    }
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

describe('antigravity sessions', () => {
  const desktopId = 'aaaaaaaa-0000-4000-8000-000000000001';
  const cliId = 'bbbbbbbb-0000-4000-8000-000000000002';
  const jarvisId = 'cccccccc-0000-4000-8000-000000000003';
  const oldId = 'dddddddd-0000-4000-8000-000000000004';
  let dir: string;

  interface Convo { id: string; title?: string; workspaces?: string[]; modified: string; chunks: { users: string[]; agents: string[]; firstStep: number }[] }
  /** agy's index: one summary row per conversation and its text in chunks, each turn found by step and byte offset. */
  function agyDb(path: string, convos: Convo[]): void {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE conversation_summaries (conversation_id text, title text, workspace_uris text, last_modified_time datetime, step_count integer)');
    db.exec('CREATE TABLE conversations_fts (conversation_id, chunk_index, chunk_first_step, user_step_byte_offsets, agent_step_byte_offsets, last_step_created_at, title, user_body, agent_body)');
    const summary = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 0)');
    const chunk = db.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const convo of convos) {
      summary.run(convo.id, convo.title ?? '', JSON.stringify((convo.workspaces ?? []).map((path) => `file://${path}`)), convo.modified);
      chunk.run(convo.id, -1, 0, '', '', 1796647094953653000n, convo.title ?? '', '', '');
      convo.chunks.forEach((c, index) => {
        const offsets = (texts: string[], step: (i: number) => number) => {
          let at = 0;
          return JSON.stringify(texts.map((text, i) => {
            const entry = [step(i), at];
            at += Buffer.byteLength(text);
            return entry;
          }));
        };
        // Offsets come as text or as bytes, depending on how agy wrote them.
        chunk.run(convo.id, index, c.firstStep, offsets(c.users, (i) => c.firstStep + 2 * i), Buffer.from(offsets(c.agents, (i) => c.firstStep + 2 * i + 1)), 0, '', c.users.join(''), c.agents.join(''));
      });
    }
    db.close();
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'jarvis-agy-'));
    mkdirSync(join(dir, 'desktop'));
    mkdirSync(join(dir, 'cli'));
    agyDb(join(dir, 'desktop', 'conversation_summaries.db'), [
      { id: desktopId, title: 'WebSocket 断连排查', workspaces: ['/work/voice-service', '/work/other'], modified: '2026-11-09 10:05:00.123456+00:00', chunks: [
        { firstStep: 0, users: ['查一下 WebSocket 为什么断连', `token 是 ${fakeKey}`], agents: ['网关 60 秒空闲超时。', '好的，已隐藏。'] },
        { firstStep: 4, users: ['加心跳吧'], agents: ['已加 30 秒心跳。'] },
      ] },
      { id: oldId, title: '很久以前的 WebSocket', modified: '2026-10-01 09:00:00+00:00', chunks: [{ firstStep: 0, users: ['旧的'], agents: [] }] },
    ]);
    agyDb(join(dir, 'cli', 'conversation_summaries.db'), [
      // The CLI's index also lists the desktop conversation (with less in it): read once.
      { id: desktopId, modified: '2026-11-08 10:00:00+00:00', chunks: [] },
      { id: cliId, workspaces: ['/work/billing'], modified: '2026-11-10 09:00:00+00:00', chunks: [{ firstStep: 0, users: ['账单导出少了一列'], agents: ['少的是税额。'] }] },
      { id: jarvisId, workspaces: ['/work/voice-service'], modified: '2026-11-10 10:00:00+00:00', chunks: [{ firstStep: 0, users: ['这是 Jarvis 代主人发来的委派：WebSocket'], agents: ['结论'] }] },
    ]);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const read = (exclude: ReadonlySet<string> = new Set([jarvisId])) => antigravitySessions({
    databases: [join(dir, 'desktop', 'conversation_summaries.db'), join(dir, 'cli', 'conversation_summaries.db'), join(dir, 'missing', 'conversation_summaries.db')],
    exclude: () => exclude,
  });

  it('reads the owner\'s conversations from both agy indexes, turn by turn in order, hiding credentials', () => {
    const sessions = read()(now - 30 * day);
    expect(sessions.map((session) => session.id).sort()).toEqual([desktopId, cliId].sort());
    const desktop = sessions.find((session) => session.id === desktopId);
    expect(desktop).toMatchObject({ source: 'antigravity', title: 'WebSocket 断连排查', cwd: '/work/voice-service', project: 'voice-service', branch: null, lastAt: Date.parse('2026-11-09T10:05:00.123Z') });
    expect(desktop?.texts.map((text) => [text.role, text.text])).toEqual([
      ['user', '查一下 WebSocket 为什么断连'],
      ['assistant', '网关 60 秒空闲超时。'],
      ['user', '[疑似凭据，已隐藏]'],
      ['assistant', '好的，已隐藏。'],
      ['user', '加心跳吧'],
      ['assistant', '已加 30 秒心跳。'],
    ]);
    // No title of its own: the owner's first ask.
    expect(sessions.find((session) => session.id === cliId)).toMatchObject({ title: '账单导出少了一列', cwd: '/work/billing' });
  });

  it('leaves out Jarvis\'s own conversations, and those not touched since the time asked', () => {
    expect(read()(now - 30 * day).map((session) => session.id)).not.toContain(jarvisId);
    expect(read(new Set())(now - 30 * day).map((session) => session.id)).toContain(jarvisId);
    expect(read()(now - 60 * day).map((session) => session.id)).toContain(oldId);
    expect(read()(now - 30 * day).map((session) => session.id)).not.toContain(oldId);
  });

  it('gives the latest turns of a conversation as background, oldest first, within a length', () => {
    const desktop = read()(now - 30 * day).find((session) => session.id === desktopId);
    if (desktop === undefined) throw new Error('missing');
    expect(recentTurns(desktop)).toBe([
      '主人：查一下 WebSocket 为什么断连',
      'Antigravity：网关 60 秒空闲超时。',
      '主人：[疑似凭据，已隐藏]',
      'Antigravity：好的，已隐藏。',
      '主人：加心跳吧',
      'Antigravity：已加 30 秒心跳。',
    ].join('\n\n'));
    // Too long: the newest turns that fit, a long turn cut.
    expect(recentTurns(desktop, 40)).toBe('主人：加心跳吧\n\nAntigravity：已加 30 秒心跳。');
    expect(recentTurns({ ...desktop, texts: [{ role: 'user', at: 0, text: '长'.repeat(50) }] }, 20)).toBe(`主人：${'长'.repeat(16)}…`);
    expect(recentTurns({ ...desktop, texts: [] })).toBe('');
  });

  it('gives nothing when agy is not installed or its index cannot be read', () => {
    writeFileSync(join(dir, 'garbled.db'), 'not a database');
    expect(antigravitySessions({ databases: [join(dir, 'none.db'), join(dir, 'garbled.db')], exclude: () => new Set() })(0)).toEqual([]);
  });

  it('is searched with the others, and can be asked for alone', async () => {
    const capability = workSearchCapability({ sessions: read(), now: () => now });
    const context = { taskId: 't', conversationId: 'c', caller: 'brain' as const, signal: new AbortController().signal };
    const found = await capability.execute({ query: 'WebSocket', days: 14, limit: 5, assistant: 'antigravity' }, context) as { assistant: string; id: string; matches: { who: string }[] }[];
    expect(found.map((session) => [session.assistant, session.id])).toEqual([['antigravity', desktopId]]);
    expect(found[0]?.matches.map((match) => match.who)).toContain('主人');
    const answered = await capability.execute({ query: '心跳', days: 14, limit: 5 }, context) as { matches: { who: string }[] }[];
    expect(answered[0]?.matches.map((match) => match.who)).toEqual(['主人', 'Antigravity']);
    expect(capability.description).toContain('Antigravity');
  });

  it('filters conversations_fts by recent non-excluded conversation ids instead of scanning old rows', () => {
    const filteredDbPath = join(dir, 'filtered.db');
    const db = new DatabaseSync(filteredDbPath);
    db.exec('CREATE TABLE conversation_summaries (conversation_id text, title text, workspace_uris text, last_modified_time datetime, step_count integer)');
    db.exec('CREATE TABLE fts_backing (conversation_id text, chunk_index integer, user_body text, agent_body text, user_step_byte_offsets text, agent_step_byte_offsets text)');
    // A view that throws (malformed JSON) if SQLite projects any row belonging to oldId or jarvisId.
    db.exec(`CREATE VIEW conversations_fts AS
      SELECT conversation_id, chunk_index,
        CASE WHEN conversation_id IN ('${oldId}', '${jarvisId}') THEN json('{invalid') ELSE user_body END AS user_body,
        agent_body, user_step_byte_offsets, agent_step_byte_offsets
      FROM fts_backing`);
    const summary = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 0)');
    const chunk = db.prepare('INSERT INTO fts_backing VALUES (?, ?, ?, ?, ?, ?)');
    summary.run(desktopId, '最近任务', '["file:///work/voice-service"]', '2026-11-10 09:00:00+00:00');
    chunk.run(desktopId, 0, '看下最新的日志', '好的', '[[0,0]]', '[[1,0]]');
    summary.run(oldId, '很久以前', '["file:///work/old"]', '2026-09-01 09:00:00+00:00');
    chunk.run(oldId, 0, '旧内容', '', '[[0,0]]', '[]');
    summary.run(jarvisId, 'Jarvis 自己的', '["file:///work/voice-service"]', '2026-11-10 10:00:00+00:00');
    chunk.run(jarvisId, 0, '委派内容', '', '[[0,0]]', '[]');
    db.close();

    const sessions = antigravitySessions({ databases: [filteredDbPath], exclude: () => new Set([jarvisId]) })(now - 7 * day);
    expect(sessions.map((s) => s.id)).toEqual([desktopId]);
    expect(sessions[0]?.texts[0]?.text).toBe('看下最新的日志');

    // Unchanged database hits the cache without re-opening SQLite.
    const cachedRead = antigravitySessions({ databases: [filteredDbPath], exclude: () => new Set([jarvisId]) });
    expect(cachedRead(now - 7 * day).map((s) => s.id)).toEqual([desktopId]);
    chmodSync(filteredDbPath, 0o000);
    try {
      expect(cachedRead(now - 7 * day).map((s) => s.id)).toEqual([desktopId]);
    } finally {
      chmodSync(filteredDbPath, 0o600);
    }
  });
});

describe('recentWorkProjects', () => {
  it('extracts unique project names by recency, normalizes .claude/worktrees paths, and skips noise/missing cwd', () => {
    const mk = (id: string, cwd: string | null, lastAt: number) => ({
      source: 'codex' as const,
      id,
      project: cwd === null ? id : cwd.split('/').at(-1) ?? '',
      title: null,
      cwd,
      branch: null,
      lastAt,
      texts: [],
    });
    const projects = recentWorkProjects([
      mk('s1', '/work/voice-service', 100),
      mk('s2', '/work/fe-app-tapnow/.claude/worktrees/to-test-492', 300),
      mk('s3', '/work/voice-service', 250),
      mk('s4', null, 400),
      mk('s5', '/Users/example', 350),
      mk('s6', '/Users/example/Code', 340),
      mk('s7', '/work/tapnow-open-platform', 200),
      mk('s8', `/work/${fakeKey}`, 500),
    ], { limit: 10, home: '/Users/example' });
    expect(projects).toEqual(['fe-app-tapnow', 'voice-service', 'tapnow-open-platform']);
  });
});
