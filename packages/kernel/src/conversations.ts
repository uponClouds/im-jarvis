import type { WatchedConversation } from './engine.ts';
import type { ChatPlatform } from './threads.ts';
import type { ConversationKind, Mode } from './types.ts';

/** What the engine needs to know about which conversations it may process. */
export interface ConversationDirectory {
  get(conversationId: string): WatchedConversation | undefined;
  has(conversationId: string): boolean;
  entries(): Iterable<[string, WatchedConversation]>;
}

export interface AllP2pRule {
  mode?: Mode;
  /** Never processed, never stored as text. */
  exclude: readonly string[];
}

/**
 * Listed conversations plus, optionally, every private chat ("*" p2p rule).
 * Private chats join when the channel discovers them; a listed entry always
 * wins over the wildcard, and excluded chats can never join.
 */
export class WatchedConversations implements ConversationDirectory {
  readonly listed: ReadonlyMap<string, WatchedConversation>;
  /** Every Lark private chat. */
  readonly allP2p: AllP2pRule | null;
  /** Every Slack private chat (DESIGN-SLACK.md). */
  readonly slackAllP2p: AllP2pRule | null;
  readonly #excluded: ReadonlySet<string>;
  readonly #discovered = new Map<string, { name: string; platform: ChatPlatform }>();
  /** Listed entries without a configured name, mapped to the real name once the channel finds it. */
  readonly #unnamed = new Map<string, string | null>();

  /** `unnamed`: listed entries whose `name` is only a placeholder until `name()` supplies the real one. */
  constructor(listed: ReadonlyMap<string, WatchedConversation>, allP2p: AllP2pRule | null = null, unnamed: ReadonlySet<string> = new Set(), slackAllP2p: AllP2pRule | null = null) {
    this.listed = listed;
    this.allP2p = allP2p;
    this.slackAllP2p = slackAllP2p;
    this.#excluded = new Set([...(allP2p?.exclude ?? []), ...(slackAllP2p?.exclude ?? [])]);
    for (const conversationId of unnamed) if (listed.has(conversationId)) this.#unnamed.set(conversationId, null);
  }

  #rule(platform: ChatPlatform): AllP2pRule | null {
    return platform === 'slack' ? this.slackAllP2p : this.allP2p;
  }

  get(conversationId: string): WatchedConversation | undefined {
    const listed = this.listed.get(conversationId);
    if (listed !== undefined) {
      const real = this.#unnamed.get(conversationId);
      return typeof real === 'string' ? { ...listed, name: real } : listed;
    }
    const found = this.#discovered.get(conversationId);
    if (found === undefined || this.#excluded.has(conversationId)) return undefined;
    const rule = this.#rule(found.platform);
    if (rule === null) return undefined;
    return { kind: 'p2p', name: found.name, ...(found.platform === 'lark' ? {} : { platform: found.platform }), ...(rule.mode === undefined ? {} : { mode: rule.mode }) };
  }

  has(conversationId: string): boolean {
    return this.get(conversationId) !== undefined;
  }

  /** Adds a private chat found by the channel; false if that platform's wildcard is off or the chat is excluded. */
  discover(conversationId: string, name: string, platform: ChatPlatform = 'lark'): boolean {
    if (this.#rule(platform) === null || this.#excluded.has(conversationId) || this.listed.has(conversationId)) return false;
    this.#discovered.set(conversationId, { name: name.trim().length === 0 ? '私聊' : name.trim(), platform });
    return true;
  }

  /** Every conversation Jarvis currently watches: listed ones, then discovered private chats. */
  entries(): [string, WatchedConversation][] {
    const result: [string, WatchedConversation][] = [];
    for (const conversationId of [...this.listed.keys(), ...this.#discovered.keys()]) {
      const conversation = this.get(conversationId);
      if (conversation !== undefined) result.push([conversationId, conversation]);
    }
    return result;
  }

  /** Listed conversations still showing a placeholder name. */
  unnamed(): string[] {
    return [...this.#unnamed].filter(([, name]) => name === null).map(([conversationId]) => conversationId);
  }

  /** Records the real name of an unnamed listed conversation; configured names are never replaced. */
  name(conversationId: string, name: string): void {
    if (this.#unnamed.has(conversationId) && name.trim().length > 0) this.#unnamed.set(conversationId, name.trim());
  }

  /**
   * Carries runtime state over from the directory this one replaces on a
   * config reload: discovered private chats this one still allows, and real
   * names already looked up for entries that are still unnamed here.
   */
  inherit(previous: WatchedConversations): void {
    for (const [conversationId, found] of previous.#discovered) {
      if (this.#rule(found.platform) !== null && !this.#excluded.has(conversationId) && !this.listed.has(conversationId)) this.#discovered.set(conversationId, found);
    }
    for (const [conversationId, name] of previous.#unnamed) {
      if (name !== null && this.#unnamed.get(conversationId) === null) this.#unnamed.set(conversationId, name);
    }
  }

  isExcluded(conversationId: string): boolean {
    return this.#excluded.has(conversationId);
  }
}

/** A watched conversation picked by name; the ID stays on the trusted side. */
export interface NamedConversation {
  id: string;
  name: string;
  kind: ConversationKind;
  platform?: ChatPlatform;
}

/** Human-readable label for a chat platform. */
export function platformLabel(platform: ChatPlatform = 'lark'): string {
  return platform === 'slack' ? 'Slack' : '飞书';
}

/** A conversation name prefixed with its platform (`飞书 · 名称` / `Slack · 名称`). */
export function formatConversationName(name: string, platform: ChatPlatform = 'lark'): string {
  return `${platformLabel(platform)} · ${name}`;
}

const platformPrefixPattern = /^(?:\[(飞书|lark|slack)\]\s*|【(飞书|lark|slack)】\s*|(飞书|lark|slack)\s*[·•:：/]\s*)(.+)$/iu;

/** Extracts an optional platform prefix (e.g. `[Slack] foo`, `飞书 · foo`, `slack:foo`) from a query. */
export function parseConversationQuery(query: string): { name: string; platform?: ChatPlatform } {
  const trimmed = query.trim();
  const match = platformPrefixPattern.exec(trimmed);
  if (match === null) return { name: trimmed };
  const tag = (match[1] ?? match[2] ?? match[3] ?? '').toLocaleLowerCase();
  const name = (match[4] ?? '').trim();
  if (name.length === 0) return { name: trimmed };
  return { name, platform: tag === 'slack' ? 'slack' : 'lark' };
}

function matchByName(entries: readonly NamedConversation[], wanted: string): NamedConversation[] {
  const exact = entries.filter((entry) => entry.name.toLocaleLowerCase() === wanted);
  return exact.length > 0 ? exact : entries.filter((entry) => wanted.length > 0 && entry.name.toLocaleLowerCase().includes(wanted));
}

/** Exact name first, then a unique partial match (case and surrounding spaces ignored), optionally scoped by platform. */
export function findConversation(
  entries: readonly NamedConversation[],
  query: string,
  platform?: ChatPlatform,
): { ok: true; entry: NamedConversation } | { ok: false; reason: string } {
  const raw = query.trim();
  const parsed = parseConversationQuery(raw);
  if (platform !== undefined && parsed.platform !== undefined && platform !== parsed.platform) {
    return { ok: false, reason: `渠道冲突：「${raw}」指明的是 ${platformLabel(parsed.platform)}，但参数限定为${platformLabel(platform)}` };
  }
  const effectivePlatform = platform ?? parsed.platform;
  const wantedName = parsed.platform !== undefined ? parsed.name : raw;
  const pool = effectivePlatform === undefined
    ? entries
    : entries.filter((entry) => (entry.platform ?? 'lark') === effectivePlatform);
  let matches = matchByName(pool, wantedName.toLocaleLowerCase());
  // If no explicit platform was passed and stripping a prefix found nothing, fall back to the literal name.
  if (matches.length === 0 && platform === undefined && parsed.platform !== undefined) {
    matches = matchByName(entries, raw.toLocaleLowerCase());
  }
  const platforms = new Set(entries.map((entry) => entry.platform ?? 'lark'));
  const showPlatform = effectivePlatform !== undefined || platforms.size > 1 || platforms.has('slack');
  const names = (list: readonly NamedConversation[]) =>
    list.map((entry) => (showPlatform ? formatConversationName(entry.name, entry.platform) : entry.name)).join('、');
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) return { ok: true, entry: only };
  if (matches.length === 0) {
    const scope = effectivePlatform === undefined ? '' : platformLabel(effectivePlatform);
    const available = pool.length > 0 ? pool : entries;
    return { ok: false, reason: `找不到${scope}会话「${wantedName}」，可用的有：${names(available) || '（无）'}` };
  }
  const crossPlatform = new Set(matches.map((entry) => entry.platform ?? 'lark')).size > 1;
  const advice = crossPlatform ? '请指明渠道（飞书或 Slack）' : '请写得更具体';
  return { ok: false, reason: `有多个会话匹配「${wantedName}」：${names(matches)}，${advice}` };
}

/**
 * Picks up to `limit` group-watch candidates: exact matches before prefix/substring
 * matches within each platform, interleaved across platforms so neither crowds out the other.
 */
export function pickWatchCandidates<T extends { id: string; name: string; platform?: ChatPlatform }>(
  found: readonly T[],
  query: string,
  limit = 4,
): T[] {
  const wanted = query.trim().toLocaleLowerCase();
  const score = (name: string): number => {
    const lower = name.trim().toLocaleLowerCase();
    if (wanted.length === 0) return 2;
    if (lower === wanted) return 0;
    if (lower.startsWith(wanted)) return 1;
    return 2;
  };
  const buckets = new Map<ChatPlatform, T[]>();
  for (const item of found) {
    const key = item.platform ?? 'lark';
    const list = buckets.get(key) ?? [];
    list.push(item);
    buckets.set(key, list);
  }
  for (const list of buckets.values()) {
    list.sort((a, b) => score(a.name) - score(b.name));
  }
  const queues = [...buckets.values()];
  const result: T[] = [];
  for (let round = 0; result.length < limit; round += 1) {
    let added = false;
    for (const queue of queues) {
      const item = queue[round];
      if (item === undefined) continue;
      result.push(item);
      added = true;
      if (result.length >= limit) break;
    }
    if (!added) break;
  }
  return result;
}

