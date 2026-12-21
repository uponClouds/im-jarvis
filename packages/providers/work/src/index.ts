import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { looksLikeCredential } from '@im-jarvis/kernel';
import type { Capability } from '@im-jarvis/kernel';
import { Type } from 'typebox';

/**
 * The owner's own work, as Claude Code (`~/.claude/projects/<project>/`) and
 * Codex (`~/.codex/sessions/YYYY/MM/DD/`) keep it: one JSONL file per session. Only what the owner wrote and
 * Claude's prose answers are kept: no tool calls or outputs, no thinking, no
 * system notes, no sub-agents. Read-only; anything that looks like a
 * credential is hidden. The format is Claude Code's and may change, so
 * reading is lenient: what cannot be read is skipped.
 */

export interface WorkText {
  role: 'user' | 'assistant';
  at: number;
  text: string;
}

export interface WorkSession {
  /** Which assistant the session belongs to, so a delegation can continue it there. */
  source: 'claude' | 'codex' | 'antigravity';
  id: string;
  project: string;
  title: string | null;
  cwd: string | null;
  branch: string | null;
  lastAt: number;
  texts: WorkText[];
}

const hidden = '[疑似凭据，已隐藏]';
const maxTextChars = 4_000;
const maxTextsPerSession = 600;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content.flatMap((block) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []));
  return parts.length === 0 ? null : parts.join('\n');
}

/** Lines that look like a credential are replaced, so no secret leaves the transcript. */
function clean(text: string): string {
  return text.split('\n').map((line) => (looksLikeCredential(line) ? hidden : line)).join('\n');
}

function parseClaudeChunk(session: WorkSession, raw: string): WorkSession {
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    // Fast pre-filter before JSON.parse: skips progress/snapshot/system lines and giant tool_result payloads.
    if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"custom-title"')) continue;
    if (session.cwd !== null && line.includes('"tool_result"') && !line.includes('"text"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    if (entry.type === 'custom-title' && typeof entry.customTitle === 'string' && entry.customTitle.trim() !== '') session.title = entry.customTitle.trim();
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    if (entry.isSidechain === true || entry.isMeta === true) continue;
    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    if (!Number.isFinite(at)) continue;
    // Claude Code files a session under the directory it started in, and resumes it only from there:
    // keep the directory matching this file's folder (else the first one), not wherever it moved later.
    if (typeof entry.cwd === 'string' && (session.cwd === null || (entry.cwd.replace(/[^A-Za-z0-9]/gu, '-') === session.project && session.cwd.replace(/[^A-Za-z0-9]/gu, '-') !== session.project))) session.cwd = entry.cwd;
    if (typeof entry.gitBranch === 'string' && entry.gitBranch !== '') session.branch = entry.gitBranch;
    const text = textOf(isRecord(entry.message) ? entry.message.content : undefined)?.trim();
    if (text === undefined || text === '' || text.startsWith('<')) continue;
    session.lastAt = Math.max(session.lastAt, at);
    session.texts.push({ role: entry.type, at, text: clean([...text].slice(0, maxTextChars).join('')) });
  }
  if (session.texts.length > maxTextsPerSession) session.texts = session.texts.slice(-maxTextsPerSession);
  return session;
}

function parse(id: string, project: string, raw: string): WorkSession {
  return parseClaudeChunk({ source: 'claude', id, project, title: null, cwd: null, branch: null, lastAt: 0, texts: [] }, raw);
}

/** Reads bytes `[start, end)` of an append-only JSONL file. */
function readRange(path: string, start: number, end: number): Buffer {
  const length = Math.max(0, end - start);
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(path, 'r');
  try {
    let offset = 0;
    while (offset < length) {
      const bytes = readSync(fd, buffer, offset, length - offset, start + offset);
      if (bytes <= 0) break;
      offset += bytes;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

const maxCachedSessions = 2_000;

interface CachedEntry {
  mtimeMs: number;
  size: number;
  /** Byte offset cleanly ending on a newline; matches `size` when incremental append is safe. */
  cleanOffset: number;
  ignored: boolean;
  session: WorkSession | null;
}

/**
 * Parses each JSONL file once per change, reading only appended bytes when a
 * live session grows, and keeps an LRU cache large enough not to thrash on
 * busy workspaces.
 */
function cachedReader(
  parseFull: (path: string, raw: string) => WorkSession | null | 'ignored',
  parseAppend: (existing: WorkSession, raw: string) => WorkSession | 'ignored',
): (path: string, sinceMs: number) => WorkSession | null {
  const cache = new Map<string, CachedEntry>();
  return (path, sinceMs) => {
    try {
      const info = statSync(path);
      if (!info.isFile() || info.mtimeMs < sinceMs) return null;
      let cached = cache.get(path);
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        // Refresh recency for LRU eviction.
        cache.delete(path);
        cache.set(path, cached);
      } else if (cached !== undefined && info.size > cached.size && cached.ignored) {
        cached = { ...cached, mtimeMs: info.mtimeMs, size: info.size, cleanOffset: info.size };
        cache.delete(path);
        cache.set(path, cached);
      } else if (cached !== undefined && info.size > cached.size && cached.cleanOffset === cached.size && cached.session !== null) {
        const delta = readRange(path, cached.cleanOffset, info.size);
        const endsWithNewline = delta.length > 0 && delta[delta.length - 1] === 0x0a;
        const updated = parseAppend(cached.session, delta.toString('utf8'));
        cached = {
          mtimeMs: info.mtimeMs,
          size: info.size,
          cleanOffset: endsWithNewline ? info.size : cached.cleanOffset,
          ignored: updated === 'ignored',
          session: updated === 'ignored' ? null : updated,
        };
        cache.delete(path);
        cache.set(path, cached);
      } else {
        const rawBuf = readFileSync(path);
        const endsWithNewline = rawBuf.length > 0 && rawBuf[rawBuf.length - 1] === 0x0a;
        const parsed = parseFull(path, rawBuf.toString('utf8'));
        cached = {
          mtimeMs: info.mtimeMs,
          size: info.size,
          cleanOffset: endsWithNewline ? info.size : -1,
          ignored: parsed === 'ignored',
          session: parsed === 'ignored' ? null : parsed,
        };
        cache.delete(path);
        cache.set(path, cached);
        while (cache.size > maxCachedSessions) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
      }
      const session = cached.session;
      return session !== null && session.texts.length > 0 && session.lastAt >= sinceMs ? session : null;
    } catch {
      return null;
    }
  };
}

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** Sessions under a Claude Code projects directory (`<project>/<session>.jsonl`) touched since a time. */
export function claudeSessions(projectsDir: string): (sinceMs: number) => WorkSession[] {
  const read = cachedReader(
    (path, raw) => parse(basename(path, '.jsonl'), basename(join(path, '..')), raw),
    (existing, raw) => parseClaudeChunk(existing, raw),
  );
  return (sinceMs) => list(projectsDir).flatMap((project) =>
    list(join(projectsDir, project)).filter((name) => name.endsWith('.jsonl')).flatMap((file) => {
      const session = read(join(projectsDir, project, file), sinceMs);
      return session === null ? [] : [session];
    }));
}

function codexText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts = content.flatMap((block) => (isRecord(block) && typeof block.text === 'string' && (block.type === 'input_text' || block.type === 'output_text') ? [block.text] : []));
  return parts.length === 0 ? null : parts.join('\n');
}

/** One Codex rollout: the owner's own threads only (sub-agents and reviews are skipped). */
function parseCodexChunk(existing: WorkSession | null, raw: string): WorkSession | null | 'ignored' {
  let session = existing;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    if (!line.includes('"session_meta"') && !line.includes('"response_item"')) continue;
    if (session !== null && line.includes('"function_call_output"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(entry) || !isRecord(entry.payload)) continue;
    const payload = entry.payload;
    if (entry.type === 'session_meta') {
      if (typeof payload.id !== 'string' || typeof payload.source !== 'string') return 'ignored';
      const git = isRecord(payload.git) ? payload.git : {};
      session = {
        source: 'codex',
        id: payload.id,
        project: typeof payload.cwd === 'string' ? basename(payload.cwd) : payload.id,
        title: null,
        cwd: typeof payload.cwd === 'string' ? payload.cwd : null,
        branch: typeof git.branch === 'string' && git.branch !== '' ? git.branch : null,
        lastAt: 0,
        texts: [],
      };
      continue;
    }
    if (session === null || entry.type !== 'response_item' || payload.type !== 'message') continue;
    if (payload.role !== 'user' && payload.role !== 'assistant') continue;
    const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    const text = codexText(payload.content)?.trim();
    if (!Number.isFinite(at) || text === undefined || text === '' || text.startsWith('<') || text.startsWith('# AGENTS.md')) continue;
    session.lastAt = Math.max(session.lastAt, at);
    const cleaned = clean([...text].slice(0, maxTextChars).join(''));
    if (session.title === null && payload.role === 'user') session.title = [...cleaned.split('\n')[0] ?? ''].slice(0, 60).join('');
    session.texts.push({ role: payload.role, at, text: cleaned });
  }
  if (session !== null && session.texts.length > maxTextsPerSession) session.texts = session.texts.slice(-maxTextsPerSession);
  return session;
}

/** The owner's Codex threads under its sessions directory (`YYYY/MM/DD/rollout-*.jsonl`) touched since a time. */
export function codexSessions(sessionsDir: string): (sinceMs: number) => WorkSession[] {
  const read = cachedReader(
    (_path, raw) => parseCodexChunk(null, raw),
    (existing, raw) => {
      const updated = parseCodexChunk(existing, raw);
      return updated === null ? existing : updated;
    },
  );
  return (sinceMs) => {
    const found: WorkSession[] = [];
    const walk = (dir: string, depth: number) => {
      for (const name of list(dir)) {
        const path = join(dir, name);
        if (name.endsWith('.jsonl')) {
          const session = read(path, sinceMs);
          if (session !== null) found.push(session);
        } else if (depth < 3 && /^\d+$/u.test(name)) {
          walk(path, depth + 1);
        }
      }
    };
    walk(sessionsDir, 0);
    return found;
  };
}

/** `2026-11-09 10:05:00.123456+00:00` (agy's times) as milliseconds, or NaN. */
function agyTime(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/u.exec(value.trim());
  if (match === null) return Number.NaN;
  return Date.parse(`${match[1]}T${match[2]}.${(match[3] ?? '0').padEnd(3, '0').slice(0, 3)}${match[4] ?? 'Z'}`);
}

/** A chunk's turns: `[[step, byteOffset], …]` (text or bytes) cutting its body into one text per step. */
function agyTurns(body: unknown, offsets: unknown): { step: number; text: string }[] {
  if (typeof body !== 'string' || body === '') return [];
  let marks: unknown;
  try {
    marks = JSON.parse(offsets instanceof Uint8Array ? Buffer.from(offsets).toString('utf8') : String(offsets));
  } catch {
    return [];
  }
  if (!Array.isArray(marks)) return [];
  const points = marks.flatMap((mark) => (Array.isArray(mark) && typeof mark[0] === 'number' && typeof mark[1] === 'number' ? [{ step: mark[0], at: mark[1] }] : []));
  const bytes = Buffer.from(body, 'utf8');
  return points.map((point, index) => ({ step: point.step, text: bytes.subarray(point.at, points[index + 1]?.at ?? bytes.length).toString('utf8').trim() }));
}

const agyIdBatchSize = 200;

/** One agy index (`conversation_summaries.db`), read-only; filters summaries by time/exclusion before querying FTS chunks. */
function readAgyIndex(path: string, sinceMs: number, excluded: ReadonlySet<string>): WorkSession[] {
  if (!existsSync(path)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const sessions = new Map<string, WorkSession & { turns: { step: number; role: WorkText['role']; text: string }[] }>();
    for (const row of db.prepare('SELECT conversation_id, title, workspace_uris, last_modified_time FROM conversation_summaries').all()) {
      if (typeof row.conversation_id !== 'string' || excluded.has(row.conversation_id)) continue;
      const parsedAt = agyTime(row.last_modified_time);
      const lastAt = Number.isFinite(parsedAt) ? parsedAt : 0;
      if (lastAt < sinceMs) continue;
      let cwd: string | null = null;
      try {
        const uris: unknown = JSON.parse(String(row.workspace_uris));
        const first = Array.isArray(uris) ? uris.find((uri): uri is string => typeof uri === 'string' && uri.startsWith('file://')) : undefined;
        if (first !== undefined) cwd = fileURLToPath(first);
      } catch { /* no folder */ }
      sessions.set(row.conversation_id, {
        source: 'antigravity',
        id: row.conversation_id,
        project: cwd === null ? row.conversation_id : basename(cwd),
        title: typeof row.title === 'string' && row.title.trim() !== '' ? clean([...row.title.trim()].slice(0, 200).join('')) : null,
        cwd,
        branch: null,
        lastAt,
        texts: [],
        turns: [],
      });
    }
    if (sessions.size === 0) return [];
    const ids = [...sessions.keys()];
    for (let offset = 0; offset < ids.length; offset += agyIdBatchSize) {
      const batch = ids.slice(offset, offset + agyIdBatchSize);
      const placeholders = batch.map(() => '?').join(', ');
      const stmt = db.prepare(`SELECT conversation_id, user_body, agent_body, user_step_byte_offsets, agent_step_byte_offsets FROM conversations_fts WHERE chunk_index >= 0 AND conversation_id IN (${placeholders})`);
      for (const row of stmt.all(...batch)) {
        const session = typeof row.conversation_id === 'string' ? sessions.get(row.conversation_id) : undefined;
        if (session === undefined) continue;
        for (const turn of agyTurns(row.user_body, row.user_step_byte_offsets)) session.turns.push({ ...turn, role: 'user' });
        for (const turn of agyTurns(row.agent_body, row.agent_step_byte_offsets)) session.turns.push({ ...turn, role: 'assistant' });
      }
    }
    return [...sessions.values()].map(({ turns, ...session }) => {
      const texts = turns.filter((turn) => turn.text !== '').sort((a, b) => a.step - b.step)
        .map((turn) => ({ role: turn.role, at: session.lastAt, text: clean([...turn.text].slice(0, maxTextChars).join('')) }))
        .slice(-maxTextsPerSession);
      const firstAsk = texts.find((text) => text.role === 'user')?.text.split('\n')[0];
      return { ...session, title: session.title ?? (firstAsk === undefined ? null : [...firstAsk].slice(0, 60).join('')), texts };
    });
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch { /* already closed */ }
  }
}

function agyDbStamp(path: string): string | null {
  try {
    const main = statSync(path);
    if (!main.isFile()) return null;
    let walStamp = '0:0';
    try {
      const wal = statSync(`${path}-wal`);
      if (wal.isFile()) walStamp = `${wal.mtimeMs}:${wal.size}`;
    } catch { /* no wal */ }
    return `${main.mtimeMs}:${main.size}|${walStamp}`;
  } catch {
    return null;
  }
}

/**
 * The owner's Antigravity conversations, from the indexes of agy's desktop app
 * and CLI (read-only; a conversation listed in both is read once, from where
 * it has more), leaving out the ones Jarvis itself keeps for its work.
 */
export function antigravitySessions(options: { databases: readonly string[]; exclude: () => ReadonlySet<string> }): (sinceMs: number) => WorkSession[] {
  const cache = new Map<string, { stamp: string; sinceMs: number; excludedKey: string; sessions: WorkSession[] }>();
  return (sinceMs) => {
    const excluded = options.exclude();
    const excludedKey = [...excluded].sort().join('\u0000');
    const found = new Map<string, WorkSession>();
    for (const path of options.databases) {
      const stamp = agyDbStamp(path);
      if (stamp === null) {
        cache.delete(path);
        continue;
      }
      let cached = cache.get(path);
      if (cached === undefined || cached.stamp !== stamp || cached.excludedKey !== excludedKey || sinceMs < cached.sinceMs) {
        cached = { stamp, sinceMs, excludedKey, sessions: readAgyIndex(path, sinceMs, excluded) };
        cache.set(path, cached);
      }
      for (const session of cached.sessions) {
        if (session.texts.length === 0 || session.lastAt < sinceMs) continue;
        const known = found.get(session.id);
        if (known === undefined || session.texts.length > known.texts.length) found.set(session.id, session);
      }
    }
    return [...found.values()];
  };
}

/**
 * A session's latest turns as background for a new conversation: oldest
 * first, the newest that fit in `maxChars` (the newest alone, cut, when even it
 * does not fit).
 */
export function recentTurns(session: WorkSession, maxChars = 6_000): string {
  const picked: string[] = [];
  let used = 0;
  for (const text of [...session.texts].reverse()) {
    const label = `${text.role === 'user' ? '主人' : assistantNames[session.source]}：`;
    const turn = `${label}${text.text}`;
    const cost = [...turn].length + (picked.length === 0 ? 0 : 2);
    if (used + cost > maxChars) {
      if (picked.length === 0) picked.push(`${label}${[...text.text].slice(0, Math.max(0, maxChars - [...label].length - 1)).join('')}…`);
      break;
    }
    picked.push(turn);
    used += cost;
  }
  return picked.reverse().join('\n\n');
}

/** Several sources read as one. */
export function combineSessions(...sources: ((sinceMs: number) => WorkSession[])[]): (sinceMs: number) => WorkSession[] {
  return (sinceMs) => sources.flatMap((source) => source(sinceMs));
}

export interface FoundSession {
  source: WorkSession['source'];
  id: string;
  title: string | null;
  cwd: string | null;
  branch: string | null;
  lastAt: number;
  matches: WorkText[];
}

const snippetChars = 300;

function snippet(text: string, terms: readonly string[]): string {
  const lower = text.toLowerCase();
  const at = terms.length === 0 ? 0 : Math.max(0, Math.min(...terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0)));
  const chars = [...text];
  const start = Math.max(0, at - snippetChars / 2);
  const piece = chars.slice(start, start + snippetChars).join('');
  return `${start > 0 ? '…' : ''}${piece}${start + snippetChars < chars.length ? '…' : ''}`;
}

/**
 * Sessions matching the keywords (any of them, case-insensitive), best first
 * then newest, with a few snippets each. No keywords: the latest sessions with
 * the owner's last asks.
 */
export function searchSessions(sessions: readonly WorkSession[], options: { query: string; limit: number }): FoundSession[] {
  const terms = options.query.toLowerCase().split(/\s+/u).filter((term) => term.length > 0);
  const scored = sessions.map((session) => {
    if (terms.length === 0) {
      return { session, score: 1, matches: session.texts.filter((text) => text.role === 'user').slice(-2) };
    }
    const hits = session.texts.filter((text) => terms.some((term) => text.text.toLowerCase().includes(term)));
    const titleHit = session.title !== null && terms.some((term) => session.title?.toLowerCase().includes(term) === true) ? 5 : 0;
    return { session, score: hits.length + titleHit, matches: hits.slice(-4) };
  }).filter((entry) => entry.score > 0);
  scored.sort((a, b) => b.score - a.score || b.session.lastAt - a.session.lastAt);
  if (terms.length === 0) scored.sort((a, b) => b.session.lastAt - a.session.lastAt);
  return scored.slice(0, options.limit).map(({ session, matches }) => ({
    source: session.source,
    id: session.id,
    title: session.title,
    cwd: session.cwd,
    branch: session.branch,
    lastAt: session.lastAt,
    matches: matches.map((match) => ({ ...match, text: snippet(match.text, terms) })),
  }));
}

export const workSearchParameters = Type.Object({
  query: Type.String({ maxLength: 200, description: '关键词，空格分隔（任一命中即可）；留空则列出主人最近在做的事' }),
  days: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, default: 14, description: '只看最近几天活动过的会话（默认 14）' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5, default: 3, description: '最多返回几个会话（默认 3）' })),
  assistant: Type.Optional(Type.Union([Type.Literal('codex'), Type.Literal('claude'), Type.Literal('antigravity')], { description: '只查某一个助手的会话（主人指定了用哪个助手时）；不填都查' })),
}, { additionalProperties: false });

const assistantNames: Record<WorkSession['source'], string> = { codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' };

function formatWorkTime(ms: number, timeZone?: string): string {
  if (timeZone === undefined) return new Date(ms).toISOString();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

const genericProjectDirs = new Set([
  'code', 'desktop', 'downloads', 'documents', 'tmp', 'temp', 'var', 'work',
  'workspace', 'workspaces', 'projects', 'worktrees', 'home', 'users', 'root',
]);
const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Unique project/repository names the owner worked in recently (most recent first).
 * Normalizes `.claude/worktrees/<branch>` back to the repo root, skips missing cwds,
 * generic folders, UUIDs, and anything that looks like a credential.
 */
export function recentWorkProjects(
  sessions: readonly WorkSession[],
  options: { limit?: number; home?: string } = {},
): string[] {
  const limit = Math.max(1, options.limit ?? 12);
  const home = (options.home ?? process.env.HOME ?? '').replace(/\/+$/u, '');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const session of [...sessions].sort((a, b) => b.lastAt - a.lastAt)) {
    if (session.cwd === null) continue;
    const cleaned = session.cwd.replace(/\/+$/u, '');
    if (cleaned === '' || cleaned === '/' || (home !== '' && cleaned === home)) continue;
    const wt = cleaned.indexOf('/.claude/worktrees/');
    const root = wt > 0 ? cleaned.slice(0, wt) : cleaned;
    const name = basename(root).trim();
    const key = name.toLocaleLowerCase();
    if (name === '' || name.startsWith('.') || genericProjectDirs.has(key) || uuidLike.test(name) || looksLikeCredential(name)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= limit) break;
  }
  return out;
}

/** `work.sessions.search`: what the owner has been doing in Claude Code, read-only (L0). */
export function workSearchCapability(options: {
  sessions: (sinceMs: number) => WorkSession[];
  now: () => number;
  maxDays?: number;
  timeZone?: string | (() => string | undefined);
}): Capability<typeof workSearchParameters> {
  const tz = () => (typeof options.timeZone === 'function' ? options.timeZone() : options.timeZone);
  return {
    name: 'work.sessions.search',
    description: '查主人最近在 Claude Code、Codex 与 Antigravity 里做的工作（主人的提问与助手的答复，不含工具输出），按关键词找相关会话与片段；结果里的 assistant 与 id 可用于 delegate 接着那个会话干活。只读。',
    parameters: workSearchParameters,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`work:${args.query.trim() === '' ? '(最近)' : args.query.trim()}`],
    async execute(args) {
      const days = Math.min(args.days ?? 14, options.maxDays ?? 30);
      const limit = args.limit ?? 3;
      const sessions = options.sessions(options.now() - days * 86_400_000).filter((session) => args.assistant === undefined || session.source === args.assistant);
      const found = searchSessions(sessions, { query: args.query, limit });
      const zone = tz();
      return found.map((session) => ({
        assistant: session.source,
        id: session.id,
        title: session.title,
        project: session.cwd === null ? session.id : basename(session.cwd),
        branch: session.branch,
        lastActive: formatWorkTime(session.lastAt, zone),
        matches: session.matches.map((match) => ({ who: match.role === 'user' ? '主人' : assistantNames[session.source], at: formatWorkTime(match.at, zone), text: match.text })),
      }));
    },
  };
}
