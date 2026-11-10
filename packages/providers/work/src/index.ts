import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { looksLikeCredential } from '@im-jarvis/kernel';
import type { Capability } from '@im-jarvis/kernel';
import { Type } from 'typebox';

/**
 * The owner's own work, as Claude Code keeps it: one JSONL transcript per
 * session under `~/.claude/projects/<project>/`. Only what the owner wrote and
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
  const session: WorkSession = { id, project, title: null, cwd: null, branch: null, lastAt: 0, texts: [] };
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
    if (typeof entry.cwd === 'string') session.cwd = entry.cwd;
    if (typeof entry.gitBranch === 'string' && entry.gitBranch !== '') session.branch = entry.gitBranch;
    const text = textOf(isRecord(entry.message) ? entry.message.content : undefined)?.trim();
    if (text === undefined || text === '' || text.startsWith('<')) continue;
    session.lastAt = Math.max(session.lastAt, at);
    session.texts.push({ role: entry.type, at, text: clean([...text].slice(0, maxTextChars).join('')) });
  }
  if (session.texts.length > maxTextsPerSession) session.texts = session.texts.slice(-maxTextsPerSession);
  return session;
}

/**
 * Sessions under a Claude Code projects directory touched since a time, each
 * parsed once per change (by file size and modification time).
 */
export function claudeSessions(projectsDir: string): (sinceMs: number) => WorkSession[] {
  const cache = new Map<string, { mtimeMs: number; size: number; session: WorkSession }>();
  return (sinceMs) => {
    const sessions: WorkSession[] = [];
    let projects: string[] = [];
    try {
      projects = readdirSync(projectsDir);
    } catch {
      return [];
    }
    for (const project of projects) {
      let files: string[] = [];
      try {
        files = readdirSync(join(projectsDir, project)).filter((name) => name.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const file of files) {
        const path = join(projectsDir, project, file);
        try {
          const info = statSync(path);
          if (!info.isFile() || info.mtimeMs < sinceMs) continue;
          let cached = cache.get(path);
          if (cached === undefined || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
            cached = { mtimeMs: info.mtimeMs, size: info.size, session: parse(basename(file, '.jsonl'), project, readFileSync(path, 'utf8')) };
            cache.set(path, cached);
          }
          if (cached.session.texts.length > 0 && cached.session.lastAt >= sinceMs) sessions.push(cached.session);
        } catch {
          // unreadable: skipped
        }
      }
    }
    return sessions;
  };
}

export interface FoundSession {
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
}, { additionalProperties: false });

/** `work.sessions.search`: what the owner has been doing in Claude Code, read-only (L0). */
export function workSearchCapability(options: { sessions: (sinceMs: number) => WorkSession[]; now: () => number; maxDays?: number }): Capability<typeof workSearchParameters> {
  return {
    name: 'work.sessions.search',
    description: '查主人最近在 Claude Code 里做的工作（主人的提问与 Claude 的答复，不含工具输出），按关键词找相关会话与片段。只读。',
    parameters: workSearchParameters,
    risk: () => 0,
    targets: (args) => [`work:${args.query.trim() === '' ? '(最近)' : args.query.trim()}`],
    async execute(args) {
      const days = Math.min(args.days, options.maxDays ?? 30);
      const found = searchSessions(options.sessions(options.now() - days * 86_400_000), { query: args.query, limit: args.limit });
      return found.map((session) => ({
        title: session.title,
        project: session.cwd === null ? session.id : basename(session.cwd),
        branch: session.branch,
        lastActive: new Date(session.lastAt).toISOString(),
        matches: session.matches.map((match) => ({ who: match.role === 'user' ? '主人' : 'Claude', at: new Date(match.at).toISOString(), text: match.text })),
      }));
    },
  };
}
