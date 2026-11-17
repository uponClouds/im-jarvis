import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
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
  source: 'claude' | 'codex';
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

function parse(id: string, project: string, raw: string): WorkSession {
  const session: WorkSession = { source: 'claude', id, project, title: null, cwd: null, branch: null, lastAt: 0, texts: [] };
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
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
    if (typeof entry.cwd === 'string' && (session.cwd === null || (entry.cwd.replace(/[^A-Za-z0-9]/gu, '-') === project && session.cwd.replace(/[^A-Za-z0-9]/gu, '-') !== project))) session.cwd = entry.cwd;
    if (typeof entry.gitBranch === 'string' && entry.gitBranch !== '') session.branch = entry.gitBranch;
    const text = textOf(isRecord(entry.message) ? entry.message.content : undefined)?.trim();
    if (text === undefined || text === '' || text.startsWith('<')) continue;
    session.lastAt = Math.max(session.lastAt, at);
    session.texts.push({ role: entry.type, at, text: clean([...text].slice(0, maxTextChars).join('')) });
  }
  if (session.texts.length > maxTextsPerSession) session.texts = session.texts.slice(-maxTextsPerSession);
  return session;
}

/** Parses each file once per change (by size and modification time). */
function cachedReader(parseFile: (path: string) => WorkSession | null): (path: string, sinceMs: number) => WorkSession | null {
  const cache = new Map<string, { mtimeMs: number; size: number; session: WorkSession | null }>();
  return (path, sinceMs) => {
    try {
      const info = statSync(path);
      if (!info.isFile() || info.mtimeMs < sinceMs) return null;
      let cached = cache.get(path);
      if (cached === undefined || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
        cached = { mtimeMs: info.mtimeMs, size: info.size, session: parseFile(path) };
        cache.set(path, cached);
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
  const read = cachedReader((path) => parse(basename(path, '.jsonl'), basename(join(path, '..')), readFileSync(path, 'utf8')));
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
function parseCodex(raw: string): WorkSession | null {
  let session: WorkSession | null = null;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(entry) || !isRecord(entry.payload)) continue;
    const payload = entry.payload;
    if (entry.type === 'session_meta') {
      if (typeof payload.id !== 'string' || typeof payload.source !== 'string') return null;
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
  const read = cachedReader((path) => parseCodex(readFileSync(path, 'utf8')));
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
  days: Type.Integer({ minimum: 1, maximum: 30, default: 14, description: '只看最近几天活动过的会话' }),
  limit: Type.Integer({ minimum: 1, maximum: 5, default: 3, description: '最多返回几个会话' }),
  assistant: Type.Optional(Type.Union([Type.Literal('codex'), Type.Literal('claude')], { description: '只查某一个助手的会话（主人指定了用哪个助手时）；不填两边都查' })),
}, { additionalProperties: false });

/** `work.sessions.search`: what the owner has been doing in Claude Code, read-only (L0). */
export function workSearchCapability(options: { sessions: (sinceMs: number) => WorkSession[]; now: () => number; maxDays?: number }): Capability<typeof workSearchParameters> {
  return {
    name: 'work.sessions.search',
    description: '查主人最近在 Claude Code 与 Codex 桌面端里做的工作（主人的提问与助手的答复，不含工具输出），按关键词找相关会话与片段；结果里的 assistant 与 id 可用于 delegate 接着那个会话干活。只读。',
    parameters: workSearchParameters,
    risk: () => 0,
    targets: (args) => [`work:${args.query.trim() === '' ? '(最近)' : args.query.trim()}`],
    async execute(args) {
      const days = Math.min(args.days, options.maxDays ?? 30);
      const sessions = options.sessions(options.now() - days * 86_400_000).filter((session) => args.assistant === undefined || session.source === args.assistant);
      const found = searchSessions(sessions, { query: args.query, limit: args.limit });
      return found.map((session) => ({
        assistant: session.source,
        id: session.id,
        title: session.title,
        project: session.cwd === null ? session.id : basename(session.cwd),
        branch: session.branch,
        lastActive: new Date(session.lastAt).toISOString(),
        matches: session.matches.map((match) => ({ who: match.role === 'user' ? '主人' : session.source === 'codex' ? 'Codex' : 'Claude', at: new Date(match.at).toISOString(), text: match.text })),
      }));
    },
  };
}
