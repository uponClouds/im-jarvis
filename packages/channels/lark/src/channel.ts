import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliveryRejectedError, OwnerCardExpiredError } from '@im-jarvis/kernel';
import type { CardAction, Channel, ChannelEvent, Message, OwnerCard, UserLogin, UserLoginResult } from '@im-jarvis/kernel';
import { renderOwnerCard, renderOwnerReplyCard, renderReplyCard, parseButtonName } from './cards.ts';
import { LarkApiError } from './cli.ts';
import type { LarkCli } from './cli.ts';
import { cardText, isPlaceholderOnly, mergeForwardPlaceholder, normalizeMessage, parseHistoryPage, tidyCardText, withCardMentions } from './normalize.ts';

function isCard(message: Message): boolean {
  return message.text === '[卡片消息]' || (message.text ?? '').startsWith('[卡片] ');
}

/** mget content may be rendered text or the card JSON itself. */
function renderedCardText(content: string): string {
  const trimmed = content.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return cardText(JSON.parse(trimmed) as unknown);
    } catch {
      return tidyCardText(trimmed);
    }
  }
  return tidyCardText(trimmed);
}

export interface CursorStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

/** Cursor key for the owner's private chat with the bot. */
const ownerChatKey = 'lark.owner_chat';

/** The user login's granted scopes as last seen, asked for again on renewal. */
const userScopeKey = 'lark.user_scope';

/** The first string under a key matching `key`, anywhere in `value`. */
function findString(value: unknown, key: RegExp, depth = 0): string | null {
  if (depth > 4 || typeof value !== 'object' || value === null) return null;
  for (const [name, item] of Object.entries(value)) {
    if (key.test(name) && typeof item === 'string' && item !== '') return item;
  }
  for (const item of Object.values(value)) {
    const found = findString(item, key, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

function findNumber(value: unknown, key: RegExp, depth = 0): number | null {
  if (depth > 4 || typeof value !== 'object' || value === null) return null;
  for (const [name, item] of Object.entries(value)) {
    if (key.test(name) && typeof item === 'number' && Number.isFinite(item) && item > 0) return item;
  }
  for (const item of Object.values(value)) {
    const found = findNumber(item, key, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/** When the user login was found lost (ms), or empty once it works again; read by `jarvis health`. */
export const authFailedKey = 'lark.auth_failed_at';

/** lark-cli's error when the user login (token) is gone or expired. */
export const isLoginLost = (error: unknown): boolean => /lark authentication\b|need_user_authorization/u.test(String(error instanceof Error ? error.message : error));

/** The options a config reload may change while the channel runs. */
export type LarkChannelSettings = Pick<LarkChannelOptions, 'conversations' | 'replyMark' | 'allP2p' | 'unnamed' | 'atMeSearch'>;

export interface LarkChannelOptions {
  cli: LarkCli;
  ownerId: string;
  conversations: readonly string[];
  replyMark: string;
  cursors: CursorStore;
  now: () => number;
  warn: (event: string, data?: Record<string, unknown>) => void;
  pollIntervalMs?: number;
  /**
   * The owner's chat with the bot is read as the bot, and every bot call fetches
   * a tenant token Lark rate-limits; bot events wake it at once, so this
   * backstop read runs at most this often (default 60 s).
   */
  ownerPollIntervalMs?: number;
  /**
   * Stream emoji reactions (im.message.reaction.created_v1). Off by default: the
   * event and its scope must be enabled in the Lark developer console first.
   */
  reactions?: boolean;
  overlapMs?: number;
  initialLookbackMs?: number;
  /** First delay before re-opening an event stream that ended; doubles up to `maxReconnectMs`. */
  reconnectMs?: number;
  maxReconnectMs?: number;
  /**
   * Watch every private chat: each cycle lists the most recently active ones
   * (Lark pushes no event for user-to-user chats) and polls the top `topK`.
   * `onDiscovered` returns false for chats that must not be watched.
   */
  allP2p?: { topK?: number; onDiscovered(conversationId: string, name: string): boolean };
  /**
   * Listed conversations configured without a name: each regular cycle looks
   * up the chat's real name until found. API refusals are not retried.
   */
  unnamed?: { conversationIds: readonly string[]; onNamed(conversationId: string, name: string): void };
  /**
   * Group chats to search for messages that @ the owner. Replies inside a
   * topic never reach the chat timeline, so a topic Jarvis does not already
   * follow (opened on an older message, or quiet for hours) is found this way.
   */
  atMeSearch?: { conversationIds: readonly string[]; intervalMs?: number };
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** ISO 8601 with the local offset (`2026-03-24T09:00:00+08:00`), as lark-cli search expects. */
function isoWithOffset(ms: number): string {
  const offset = -new Date(ms).getTimezoneOffset();
  const pad = (value: number) => String(Math.floor(value)).padStart(2, '0');
  const local = new Date(ms + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset >= 0 ? '+' : '-'}${pad(Math.abs(offset) / 60)}:${pad(Math.abs(offset) % 60)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stringRecord(value: Record<string, unknown> | null): Record<string, string> {
  if (value === null) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/** Parses one `card.action.trigger` line produced by `lark-cli event consume`. */
export function parseCardAction(line: string): CardAction | null {
  const raw = asRecord(line);
  if (raw === null) return null;
  const eventId = raw.event_id;
  const operatorId = isRecord(raw.operator_id) ? raw.operator_id.open_id : raw.operator_id;
  const cardMessageId = raw.message_id;
  if (typeof eventId !== 'string' || typeof operatorId !== 'string' || typeof cardMessageId !== 'string') return null;
  let value = stringRecord(asRecord(raw.action_value));
  if (value.verb === undefined || value.nonce === undefined) {
    value = typeof raw.action_name === 'string' ? parseButtonName(raw.action_name) ?? {} : {};
  }
  return { eventId, operatorId, cardMessageId, value, formValue: stringRecord(asRecord(raw.form_value)) };
}

function messageIdOf(data: Record<string, unknown>): string {
  const id = data.message_id;
  if (typeof id !== 'string' || id.length === 0) throw new Error('lark send response has no message_id');
  return id;
}

/** Images larger than this stay a [图片] placeholder. */
const maxImageBytes = 5 * 1024 * 1024;
/** Lark IM takes files up to 30 MB. */
const larkFileLimitBytes = 30 * 1024 * 1024;

/** The image type from its first bytes; null for anything that is not PNG, JPEG, GIF or WebP. */
function imageMimeType(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('latin1') === 'GIF87a' || bytes.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const defaultSleep = async (ms: number, signal: AbortSignal) => {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

/** Unbounded single-consumer queue bridging the background loops to `events()`. */
class EventQueue<T> {
  readonly #items: T[] = [];
  #wake: (() => void) | null = null;

  push(item: T): void {
    this.#items.push(item);
    this.#wake?.();
  }

  async *drain(signal: AbortSignal): AsyncIterable<T> {
    while (!signal.aborted) {
      const item = this.#items.shift();
      if (item !== undefined) {
        yield item;
        continue;
      }
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          this.#wake = null;
          resolve();
        };
        this.#wake = () => {
          this.#wake = null;
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

/**
 * Lark channel. Reads by polling history as the owner (the reliable path);
 * bot message events only trigger an early poll. Replies go out as the owner,
 * cards to the owner come from the bot.
 */
export class LarkChannel implements Channel {
  /** The last bot-chat read needed the bot's identity because the user login was lost. */
  #ownerLoginLost = false;
  #o: LarkChannelOptions;
  readonly #names = new Map<string, { name: string | null; at: number }>();
  /** Message detail lookups for quotes and merged forwards; failures are retried after an hour. */
  readonly #details = new Map<string, { value: { senderId: string; text: string } | null; at: number }>();
  #watched: ReadonlySet<string>;
  #unnamed: Set<string>;
  #lastAtMeSearch = Number.NEGATIVE_INFINITY;
  #lastOwnerPoll = Number.NEGATIVE_INFINITY;
  #lastAtMeError: string | null = null;

  /**
   * Renewing the user login through the owner (Lark device authorization):
   * the same scopes as before, the device code kept here and never logged,
   * and the result checked to be the owner's own account.
   */
  readonly userLogin: UserLogin = {
    status: async (signal) => {
      const user = await this.#loginStatus(signal);
      return { available: user?.available === true, refreshExpiresAt: user?.refreshExpiresAt ?? null };
    },
    start: async (signal) => {
      let scope = this.#o.cursors.get(userScopeKey) ?? '';
      try {
        scope = (await this.#loginStatus(signal))?.scope ?? scope;
      } catch { /* the remembered scopes */ }
      const scopeArgs = scope.trim() === '' ? ['--domain', 'im,contact'] : ['--scope', scope.trim()];
      const begun = await this.#o.cli.raw(['auth', 'login', '--no-wait', '--json', ...scopeArgs], signal);
      const url = findString(begun.json, /^verification_?uri_?complete$/iu) ?? findString(begun.json, /^verification_?ur[il]$/iu);
      const deviceCode = findString(begun.json, /^device_?code$/iu);
      const expiresIn = findNumber(begun.json, /^expires_?in$/iu) ?? 600;
      if (url === null || deviceCode === null) throw new Error('lark-cli gave no authorization page');
      const result = (async (): Promise<UserLoginResult> => {
        const done = await this.#o.cli.raw(['auth', 'login', '--device-code', deviceCode, '--json'], signal, expiresIn * 1_000 + 30_000);
        if (done.failed) return /expired|expire|timeout|timed out/iu.test(done.text) ? 'expired' : 'failed';
        const user = await this.#loginStatus(signal).catch(() => null);
        if (user === null || !user.available) return 'failed';
        if (user.openId !== this.#o.ownerId) {
          await this.#o.cli.raw(['auth', 'logout'], signal).catch(() => null);
          return 'wrong_user';
        }
        return 'renewed';
      })().catch(() => 'failed' as const);
      return { url, expiresAt: this.#o.now() + expiresIn * 1_000, result };
    },
  };

  /** `auth status`: whether the user login works, whose it is, its scopes (remembered) and when it runs out. */
  async #loginStatus(signal: AbortSignal): Promise<{ available: boolean; openId: string | null; scope: string | null; refreshExpiresAt: number | null } | null> {
    const { json } = await this.#o.cli.raw(['auth', 'status', '--json'], signal);
    const identities = isRecord(json) && isRecord(json.identities) ? json.identities : null;
    const user = identities !== null && isRecord(identities.user) ? identities.user : null;
    if (user === null) return null;
    const scope = typeof user.scope === 'string' && user.scope.trim() !== '' ? user.scope.trim() : null;
    if (scope !== null) this.#o.cursors.set(userScopeKey, scope);
    const expires = typeof user.refreshExpiresAt === 'string' ? Date.parse(user.refreshExpiresAt) : Number.NaN;
    return {
      available: user.available === true,
      openId: typeof user.openId === 'string' ? user.openId : null,
      scope,
      refreshExpiresAt: Number.isFinite(expires) ? expires : null,
    };
  }

  constructor(options: LarkChannelOptions) {
    this.#o = options;
    this.#watched = new Set(options.conversations);
    this.#unnamed = new Set(options.unnamed?.conversationIds ?? []);
  }

  /** Applies reloaded settings; the running poll loop picks them up from its next cycle. */
  reconfigure(settings: LarkChannelSettings): void {
    const next: LarkChannelOptions = { ...this.#o, conversations: settings.conversations, replyMark: settings.replyMark };
    delete next.allP2p;
    delete next.unnamed;
    delete next.atMeSearch;
    this.#o = {
      ...next,
      ...(settings.allP2p === undefined ? {} : { allP2p: settings.allP2p }),
      ...(settings.unnamed === undefined ? {} : { unnamed: settings.unnamed }),
      ...(settings.atMeSearch === undefined ? {} : { atMeSearch: settings.atMeSearch }),
    };
    this.#watched = new Set(settings.conversations);
    this.#unnamed = new Set(settings.unnamed?.conversationIds ?? []);
  }

  events(signal: AbortSignal): AsyncIterable<ChannelEvent> {
    const queue = new EventQueue<ChannelEvent>();
    const wake = new Set<string>();
    let ownerWake = false;
    let poke: (() => void) | null = null;
    const sleep = this.#o.sleep ?? defaultSleep;

    const pollLoop = async () => {
      while (!signal.aborted) {
        const woken = wake.size > 0 || ownerWake;
        const ownerDue = this.#o.now() - this.#lastOwnerPoll >= (this.#o.ownerPollIntervalMs ?? 60_000);
        const pollOwner = (ownerWake || (!woken && ownerDue)) && this.#o.cursors.get(ownerChatKey) !== null;
        if (pollOwner) this.#lastOwnerPoll = this.#o.now();
        ownerWake = false;
        const targets = woken ? [...wake] : [...this.#watched];
        wake.clear();
        if (!woken) await this.#lookUpNames(signal);
        if (!woken) await this.#searchAtMe(signal);
        if (!woken && this.#o.allP2p !== undefined) {
          try {
            for (const conversationId of await this.#activeP2p(signal)) if (!targets.includes(conversationId)) targets.push(conversationId);
          } catch (error) {
            this.#o.warn('lark.p2p_discovery_failed', { error: String(error) });
          }
        }
        // A failed conversation keeps its cursor, so the next cycle re-reads the same window.
        const failures: string[] = [];
        for (const conversationId of targets) {
          try {
            for (const message of await this.#poll(conversationId, signal)) queue.push({ type: 'message', message });
          } catch (error) {
            failures.push(String(error instanceof Error ? error.message : error));
          }
        }
        if (pollOwner) {
          try {
            for (const message of await this.#pollOwnerChat(signal)) queue.push({ type: 'owner_message', message });
          } catch (error) {
            failures.push(String(error instanceof Error ? error.message : error));
          }
        }
        if (!signal.aborted) {
          // Remember the first cycle the user login failed; clear it once user reads work again.
          const lost = failures.some((failure) => isLoginLost(failure)) || this.#ownerLoginLost;
          const userOk = targets.length > failures.length || (pollOwner && !this.#ownerLoginLost);
          if (lost && (this.#o.cursors.get(authFailedKey) ?? '') === '') this.#o.cursors.set(authFailedKey, String(this.#o.now()));
          else if (!lost && userOk && (this.#o.cursors.get(authFailedKey) ?? '') !== '') this.#o.cursors.set(authFailedKey, '');
        }
        if (failures.length > 0 && !signal.aborted) {
          this.#o.warn('lark.poll_failed', { failed: failures.length, of: targets.length + (pollOwner ? 1 : 0), error: failures[0] });
        }
        if (signal.aborted) break;
        if (wake.size > 0 || ownerWake) continue;
        const interval = new AbortController();
        const onAbort = () => interval.abort();
        poke = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          await sleep(this.#o.pollIntervalMs ?? 15_000, interval.signal);
        } finally {
          signal.removeEventListener('abort', onAbort);
          poke = null;
        }
      }
    };

    // Reconnects with exponential backoff (5 s doubling up to 5 min); a stream
    // that delivered events or stayed up for a minute counts as healthy again.
    const streamLoop = async (args: string[], onLine: (line: string) => void) => {
      const base = this.#o.reconnectMs ?? 5_000;
      const max = this.#o.maxReconnectMs ?? 5 * 60_000;
      let delay = base;
      while (!signal.aborted) {
        const startedAt = this.#o.now();
        let delivered = false;
        try {
          for await (const line of this.#o.cli.stream(args, signal)) {
            delivered = true;
            onLine(line);
          }
        } catch (error) {
          if (!signal.aborted) {
            if (delivered || this.#o.now() - startedAt >= 60_000) delay = base;
            this.#o.warn('lark.stream_failed', { stream: args[2], error: String(error), retryInSeconds: Math.round(delay / 1_000) });
          }
        }
        if (signal.aborted) break;
        await sleep(delay, signal);
        delay = Math.min(delay * 2, max);
      }
    };

    void pollLoop();
    void streamLoop(
      // --quiet: stderr then only carries failures, which is all the error tail should contain.
      ['event', 'consume', 'im.message.receive_v1', '--as', 'bot', '--quiet', '--jq',
        '{chat_id,chat_type,sender_id,sender_type,message_id,create_time,thread_id}'],
      (line) => {
        const hint = asRecord(line);
        if (hint === null || typeof hint.chat_id !== 'string') return;
        if (!this.#watched.has(hint.chat_id) && hint.chat_type === 'p2p' && hint.sender_type === 'user' && hint.sender_id === this.#o.ownerId) {
          // The owner writing to the bot: that private chat is the owner's task channel.
          this.#o.cursors.set(ownerChatKey, hint.chat_id);
          ownerWake = true;
          poke?.();
          return;
        }
        if (this.#watched.has(hint.chat_id)) {
          if (typeof hint.thread_id === 'string' && hint.thread_id.length > 0) {
            this.#touchThreads(hint.chat_id, [[hint.thread_id, this.#o.now()]]);
          }
          wake.add(hint.chat_id);
          poke?.();
        }
      },
    );
    if (this.#o.reactions === true) {
      void streamLoop(['event', 'consume', 'im.message.reaction.created_v1', '--as', 'bot', '--quiet'], (line) => {
        const raw = asRecord(line);
        const event = isRecord(raw?.event) ? raw.event : null;
        const header = isRecord(raw?.header) ? raw.header : null;
        const emoji = isRecord(event?.reaction_type) ? event.reaction_type.emoji_type : undefined;
        const operator = isRecord(event?.user_id) ? event.user_id.open_id : undefined;
        const messageId = event?.message_id;
        const eventId = header?.event_id;
        if (typeof emoji !== 'string' || typeof operator !== 'string' || typeof messageId !== 'string' || typeof eventId !== 'string') return;
        queue.push({ type: 'reaction', reaction: { eventId, messageId, operatorId: operator, emoji } });
      });
    }
    void streamLoop(
      ['event', 'consume', 'card.action.trigger', '--as', 'bot', '--quiet', '--jq',
        '{event_id,operator_id,message_id,action_tag,action_value,action_name,form_value}'],
      (line) => {
        const action = parseCardAction(line);
        if (action === null) this.#o.warn('lark.card_action_invalid');
        else queue.push({ type: 'card_action', action });
      },
    );
    return queue.drain(signal);
  }

  /**
   * The owner's private chat with the bot, read as the owner (a member, and the
   * bot's own cards come back the same). Not as the bot: lark-cli mints a new
   * tenant token per bot call, and Lark rate-limits that endpoint.
   */
  async #pollOwnerChat(signal: AbortSignal): Promise<Message[]> {
    const chatId = this.#o.cursors.get(ownerChatKey);
    if (chatId === null) return [];
    const now = this.#o.now();
    const key = `lark.cursor.owner.${chatId}`;
    const stored = this.#o.cursors.get(key);
    const since = (stored === null ? now - (this.#o.initialLookbackMs ?? 10 * 60_000) : Number(stored)) - (this.#o.overlapMs ?? 2 * 60_000);
    let messages: Message[];
    try {
      messages = await this.#history(chatId, since, now, signal);
      this.#ownerLoginLost = false;
    } catch (error) {
      if (!isLoginLost(error)) throw error;
      // The bot is in its own chat with the owner: the owner can still reach Jarvis while the user login is gone.
      this.#ownerLoginLost = true;
      messages = await this.#history(chatId, since, now, signal, 'bot');
    }
    this.#o.cursors.set(key, String(now));
    return messages;
  }

  async #poll(conversationId: string, signal: AbortSignal): Promise<Message[]> {
    const now = this.#o.now();
    const overlap = this.#o.overlapMs ?? 2 * 60_000;
    const since = (key: string) => {
      const stored = this.#o.cursors.get(key);
      return (stored === null ? now - (this.#o.initialLookbackMs ?? 10 * 60_000) : Number(stored)) - overlap;
    };
    const chatKey = `lark.cursor.${conversationId}`;
    const messages = await this.#history(conversationId, since(chatKey), now, signal);
    // Replies inside topic threads are not on the chat timeline: follow recently active threads.
    this.#touchThreads(conversationId, messages.flatMap((message) => (message.threadId === null ? [] : [[message.threadId, message.createdAt] as const])));
    for (const threadId of this.#activeThreads(conversationId, now)) {
      const threadKey = `lark.cursor.thread.${threadId}`;
      try {
        const replies = await this.#threadHistory(threadId, since(threadKey), signal);
        this.#o.cursors.set(threadKey, String(now));
        this.#touchThreads(conversationId, replies.map((message) => [threadId, message.createdAt] as const));
        messages.push(...replies);
      } catch (error) {
        if (signal.aborted) throw error;
        this.#o.warn('lark.thread_poll_failed', { conversationId, threadId, error: String(error) });
      }
    }
    this.#o.cursors.set(chatKey, String(now));
    return messages;
  }

  /**
   * Searches the watched groups for messages that @ the owner since the last
   * search and starts following their topics, reading back to the search start.
   */
  async #searchAtMe(signal: AbortSignal): Promise<void> {
    const options = this.#o.atMeSearch;
    if (options === undefined || options.conversationIds.length === 0) return;
    const now = this.#o.now();
    if (now - this.#lastAtMeSearch < (options.intervalMs ?? 60_000)) return;
    this.#lastAtMeSearch = now;
    const cursorKey = 'lark.cursor.at_me';
    const stored = this.#o.cursors.get(cursorKey);
    const start = (stored === null ? now - (this.#o.initialLookbackMs ?? 10 * 60_000) : Number(stored)) - (this.#o.overlapMs ?? 2 * 60_000);
    const watched = new Set(options.conversationIds);
    try {
      const data = await this.#o.cli.call(
        ['im', '+messages-search', '--as', 'user', '--is-at-me', '--chat-id', options.conversationIds.join(','),
          '--start', isoWithOffset(start), '--page-size', '50', '--page-limit', '5', '--no-reactions', '--format', 'json'],
        signal,
      );
      const items = Array.isArray(data.messages) ? data.messages : Array.isArray(data.items) ? data.items : [];
      for (const item of items) {
        if (!isRecord(item) || typeof item.chat_id !== 'string' || !watched.has(item.chat_id)) continue;
        // Top-level messages are on the chat timeline already; only topics need following.
        if (typeof item.thread_id !== 'string' || item.thread_id.length === 0) continue;
        const threadKey = `lark.cursor.thread.${item.thread_id}`;
        const threadCursor = this.#o.cursors.get(threadKey);
        // `#poll` subtracts the overlap again; that only widens the read.
        if (threadCursor === null || Number(threadCursor) > start) this.#o.cursors.set(threadKey, String(start));
        this.#touchThreads(item.chat_id, [[item.thread_id, now]]);
      }
      this.#o.cursors.set(cursorKey, String(now));
      this.#lastAtMeError = null;
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error);
      if (message !== this.#lastAtMeError) this.#o.warn('lark.at_me_search_failed', { error: message });
      this.#lastAtMeError = message;
    }
  }

  /** Fetches the real names of unnamed conversations; network failures are retried next cycle. */
  async #lookUpNames(signal: AbortSignal): Promise<void> {
    for (const conversationId of [...this.#unnamed]) {
      if (signal.aborted) return;
      try {
        const data = await this.#o.cli.call(
          ['api', 'GET', `/open-apis/im/v1/chats/${encodeURIComponent(conversationId)}`, '--as', 'user', '--format', 'json'],
          signal,
        );
        this.#unnamed.delete(conversationId);
        const name = typeof data.name === 'string' ? data.name.trim() : '';
        if (name !== '') this.#o.unnamed?.onNamed(conversationId, name);
      } catch (error) {
        if (error instanceof LarkApiError) this.#unnamed.delete(conversationId);
        this.#o.warn('lark.chat_name_failed', { retry: !(error instanceof LarkApiError), error: String(error instanceof Error ? error.message : error) });
      }
    }
  }

  /** The most recently active private chats with people, registered through `allP2p.onDiscovered`. */
  async #activeP2p(signal: AbortSignal): Promise<string[]> {
    const options = this.#o.allP2p;
    if (options === undefined) return [];
    const topK = options.topK ?? 8;
    const data = await this.#o.cli.call(
      ['im', '+chat-list', '--as', 'user', '--types', 'p2p', '--sort', 'active_time', '--page-size', String(topK), '--format', 'json'],
      signal,
    );
    const items = Array.isArray(data.items) ? data.items : Array.isArray(data.chats) ? data.chats : [];
    const accepted: string[] = [];
    for (const item of items.slice(0, topK)) {
      if (!isRecord(item) || typeof item.chat_id !== 'string' || item.chat_id.length === 0) continue;
      if (item.chat_mode !== undefined && item.chat_mode !== 'p2p') continue;
      if (item.p2p_target_type !== undefined && item.p2p_target_type !== 'user') continue;
      if (typeof item.chat_status === 'string' && item.chat_status !== 'normal') continue;
      let name = typeof item.name === 'string' ? item.name.trim() : '';
      // A private chat is named after the other person: remember it for their messages.
      if (name !== '' && typeof item.p2p_target_id === 'string') this.#names.set(item.p2p_target_id, { name, at: this.#o.now() });
      if (name === '' && typeof item.p2p_target_id === 'string') name = (await this.#senderName(item.p2p_target_id, signal)) ?? '';
      if (options.onDiscovered(item.chat_id, name === '' ? '私聊' : `与${name}的私聊`)) accepted.push(item.chat_id);
    }
    return accepted;
  }

  #threadsKey(conversationId: string): string {
    return `lark.threads.${conversationId}`;
  }

  #loadThreads(conversationId: string): Record<string, number> {
    try {
      const value = JSON.parse(this.#o.cursors.get(this.#threadsKey(conversationId)) ?? '{}') as unknown;
      return typeof value === 'object' && value !== null ? (value as Record<string, number>) : {};
    } catch {
      return {};
    }
  }

  #touchThreads(conversationId: string, seen: readonly (readonly [string, number])[]): void {
    if (seen.length === 0) return;
    const threads = this.#loadThreads(conversationId);
    for (const [threadId, at] of seen) threads[threadId] = Math.max(threads[threadId] ?? 0, at);
    const kept = Object.entries(threads).sort((a, b) => b[1] - a[1]).slice(0, 50);
    this.#o.cursors.set(this.#threadsKey(conversationId), JSON.stringify(Object.fromEntries(kept)));
  }

  /** Threads with activity in the last 6 hours, most recent first, at most 10. */
  #activeThreads(conversationId: string, now: number): string[] {
    return Object.entries(this.#loadThreads(conversationId))
      .filter(([, at]) => at >= now - 6 * 3_600_000)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([threadId]) => threadId);
  }

  /** Thread containers do not take a time range: page newest-first until older than `sinceMs`. */
  async #threadHistory(threadId: string, sinceMs: number, signal: AbortSignal): Promise<Message[]> {
    const found: Message[] = [];
    const shapes = new Map<string, string>();
    let pageToken: string | null = null;
    for (let page = 0; page < 5; page += 1) {
      const params: Record<string, string | number> = { container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeDesc', page_size: 50 };
      if (pageToken !== null) params.page_token = pageToken;
      const data = await this.#o.cli.call(
        ['api', 'GET', '/open-apis/im/v1/messages', '--as', 'user', '--params', JSON.stringify(params), '--format', 'json'],
        signal,
      );
      const parsed = parseHistoryPage(data);
      const fresh = parsed.messages.filter((message) => message.createdAt >= sinceMs);
      found.push(...fresh);
      for (const [id, shape] of parsed.cardShapes) shapes.set(id, shape);
      pageToken = parsed.nextPageToken;
      if (pageToken === null || fresh.length < parsed.messages.length) break;
    }
    found.sort((a, b) => a.createdAt - b.createdAt);
    await this.#nameSenders(found, signal, shapes);
    await this.#expand(found, signal);
    return found;
  }

  /**
   * Fills sender names (mentions → cache → one batched `+messages-mget` →
   * contacts API) and, for cards Jarvis could not read itself, takes the
   * text lark-cli renders.
   */
  async #nameSenders(messages: Message[], signal: AbortSignal, shapes: ReadonlyMap<string, string> = new Map()): Promise<void> {
    const now = this.#o.now();
    for (const message of messages) {
      for (const mention of message.mentions) if (mention.name !== undefined) this.#names.set(mention.id, { name: mention.name, at: now });
    }
    const known = (id: string) => this.#names.get(id)?.name != null;
    const pick = new Map<string, Message>();
    for (const message of messages) {
      if (pick.size >= 50) break;
      const unnamed = !message.senderIsBot && !known(message.senderId) && ![...pick.values()].some((m) => m.senderId === message.senderId);
      if (unnamed || isCard(message)) pick.set(message.id, message);
    }
    if (pick.size > 0) {
      try {
        const data = await this.#o.cli.call(
          ['im', '+messages-mget', '--as', 'user', '--message-ids', [...pick.keys()].join(','), '--no-reactions', '--format', 'json'],
          signal,
        );
        for (const item of Array.isArray(data.messages) ? data.messages : []) {
          if (!isRecord(item) || typeof item.message_id !== 'string') continue;
          const message = pick.get(item.message_id);
          if (message === undefined) continue;
          const name = isRecord(item.sender) && typeof item.sender.name === 'string' ? item.sender.name.trim() : '';
          if (name !== '' && !message.senderIsBot) this.#names.set(message.senderId, { name, at: now });
          if (isCard(message) && typeof item.content === 'string') {
            // lark-cli renders cards itself; prefer whichever reading says more.
            const rendered = renderedCardText(item.content);
            const current = message.text === '[卡片消息]' ? '' : (message.text ?? '').replace(/^\[卡片\] /u, '');
            if (!isPlaceholderOnly(rendered) && [...rendered].length > [...current].length) {
              message.text = `[卡片] ${rendered.slice(0, 16_000)}`;
              message.mentions = withCardMentions(message.mentions, message.text);
            }
          }
        }
      } catch (error) {
        this.#o.warn('lark.mget_failed', { error: String(error) });
      }
    }
    for (const message of messages) {
      if (message.text === '[卡片消息]') this.#o.warn('lark.card_unreadable', { messageType: 'interactive', shape: shapes.get(message.id) ?? 'unknown' });
      // Bots are not in the contact directory.
      const name = message.senderIsBot ? '机器人' : await this.#senderName(message.senderId, signal);
      if (name !== null) message.senderName = name;
    }
  }

  async #history(conversationId: string, startMs: number, endMs: number, signal: AbortSignal, identity: 'user' | 'bot' = 'user'): Promise<Message[]> {
    const all: Message[] = [];
    const shapes = new Map<string, string>();
    let pageToken: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const params: Record<string, string | number> = {
        container_id_type: 'chat',
        container_id: conversationId,
        start_time: String(Math.floor(Math.max(0, startMs) / 1_000)),
        end_time: String(Math.ceil(endMs / 1_000)),
        sort_type: 'ByCreateTimeAsc',
        page_size: 50,
      };
      if (pageToken !== null) params.page_token = pageToken;
      const data = await this.#o.cli.call(
        ['api', 'GET', '/open-apis/im/v1/messages', '--as', identity, '--params', JSON.stringify(params), '--format', 'json'],
        signal,
      );
      const parsed = parseHistoryPage(data);
      if (parsed.rejected > 0) this.#o.warn('lark.messages_rejected', { count: parsed.rejected });
      all.push(...parsed.messages);
      for (const [id, shape] of parsed.cardShapes) shapes.set(id, shape);
      pageToken = parsed.nextPageToken;
      if (pageToken === null) break;
    }
    await this.#nameSenders(all, signal, shapes);
    await this.#expand(all, signal);
    return all;
  }

  /**
   * Expands merged forwards into their child messages and appends the quoted
   * message to replies (after the reply's own text, so truncation hits the
   * quote first). Plain thread replies quote their root and are left alone.
   */
  async #expand(messages: Message[], signal: AbortSignal): Promise<void> {
    for (const message of messages) {
      if (message.text === mergeForwardPlaceholder) {
        const rendered = await this.#renderedForward(message.id, signal);
        const text = rendered === null ? (await this.#messageDetail(message.id, signal))?.text : `${mergeForwardPlaceholder}\n${rendered}`.slice(0, 16_000);
        if (text !== undefined) message.text = text;
      }
      const threadReply = message.threadId !== null && message.parentId === message.rootId;
      if (message.parentId === null || message.text === null || threadReply) continue;
      const quoted = await this.#messageDetail(message.parentId, signal);
      if (quoted === null) continue;
      const name = await this.#displayName(quoted.senderId, signal);
      message.text = `${message.text}\n[引用 ${name} 的消息] ${[...quoted.text].slice(0, 1_500).join('')}`;
    }
  }

  async #displayName(senderId: string, signal: AbortSignal): Promise<string> {
    return senderId === this.#o.ownerId ? '主人' : (await this.#senderName(senderId, signal)) ?? '成员';
  }

  /**
   * lark-cli's rendering of a merged forward (`[time] name:` headers with
   * indented bodies inside `<forwarded_messages>`), unwrapped; null if unavailable.
   */
  async #renderedForward(messageId: string, signal: AbortSignal): Promise<string | null> {
    try {
      const data = await this.#o.cli.call(
        ['im', '+messages-mget', '--as', 'user', '--message-ids', messageId, '--no-reactions', '--format', 'json'],
        signal,
      );
      const item = (Array.isArray(data.messages) ? data.messages : []).find((entry) => isRecord(entry) && entry.message_id === messageId);
      if (!isRecord(item) || typeof item.content !== 'string') return null;
      let lines = item.content.trim().split('\n');
      if (lines[0]?.trim() === '<forwarded_messages>' && lines.at(-1)?.trim() === '</forwarded_messages>') lines = lines.slice(1, -1);
      const text = lines.map((line) => line.replace(/^ {4}/u, '')).join('\n').trim();
      return text.length === 0 ? null : text;
    } catch {
      return null;
    }
  }

  /** One message as text from the detail API; a merged forward lists its children as `name：text`. */
  async #messageDetail(messageId: string, signal: AbortSignal): Promise<{ senderId: string; text: string } | null> {
    const now = this.#o.now();
    const cached = this.#details.get(messageId);
    if (cached !== undefined && (cached.value !== null || now - cached.at < 3_600_000)) return cached.value;
    let value: { senderId: string; text: string } | null = null;
    try {
      const data = await this.#o.cli.call(
        ['api', 'GET', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, '--as', 'user', '--format', 'json'],
        signal,
      );
      const items = Array.isArray(data.items) ? data.items.filter(isRecord) : [];
      const top = items.find((item) => item.message_id === messageId);
      const message = top === undefined ? undefined : normalizeMessage(top);
      if (message !== undefined && message.text !== null) {
        let text = message.text;
        const rendered = text === mergeForwardPlaceholder ? await this.#renderedForward(messageId, signal) : null;
        if (rendered !== null) {
          text = `${mergeForwardPlaceholder}\n${rendered}`.slice(0, 16_000);
        } else if (text === mergeForwardPlaceholder) {
          // The contacts API often cannot name people from other chats; this is the fallback.
          const lines = [mergeForwardPlaceholder];
          for (const child of items.filter((item) => item.upper_message_id === messageId).slice(0, 100)) {
            const normalized = normalizeMessage(child);
            if (normalized === undefined || normalized.text === null) continue;
            const name = normalized.senderIsBot ? '机器人' : await this.#displayName(normalized.senderId, signal);
            lines.push(`${name}：${normalized.text}`);
          }
          text = lines.join('\n').slice(0, 16_000);
        }
        value = { senderId: message.senderId, text };
      }
    } catch {
      value = null;
    }
    if (this.#details.size >= 500) this.#details.delete(this.#details.keys().next().value ?? '');
    this.#details.set(messageId, { value, at: now });
    return value;
  }

  async #senderName(openId: string, signal: AbortSignal): Promise<string | null> {
    const cached = this.#names.get(openId);
    const now = this.#o.now();
    if (cached !== undefined && (cached.name !== null || now - cached.at < 3_600_000)) return cached.name;
    let name: string | null = null;
    try {
      const data = await this.#o.cli.call(
        ['api', 'GET', `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, '--as', 'user',
          '--params', JSON.stringify({ user_id_type: 'open_id' }), '--format', 'json'],
        signal,
      );
      const user = isRecord(data.user) ? data.user : {};
      name = typeof user.name === 'string' && user.name.length > 0 ? user.name : null;
    } catch {
      name = null;
    }
    this.#names.set(openId, { name, at: now });
    return name;
  }

  async reply(input: { conversationId: string; text: string; replyToMessageId?: string; inThread?: boolean; mentions?: string[]; idempotencyKey: string; signal: AbortSignal }) {
    const content = JSON.stringify(renderReplyCard(input.text, this.#o.replyMark, input.mentions ?? []));
    const target = input.replyToMessageId === undefined
      ? ['im', '+messages-send', '--as', 'user', '--chat-id', input.conversationId]
      : ['im', '+messages-reply', '--as', 'user', '--message-id', input.replyToMessageId, ...(input.inThread === true ? ['--reply-in-thread'] : [])];
    try {
      const data = await this.#o.cli.call(
        [...target, '--msg-type', 'interactive', '--content', content, '--idempotency-key', input.idempotencyKey, '--format', 'json'],
        input.signal,
      );
      return { messageId: messageIdOf(data) };
    } catch (error) {
      // An explicit API refusal means nothing was delivered; anything else is uncertain.
      if (error instanceof LarkApiError) throw new DeliveryRejectedError(error.message);
      throw error;
    }
  }

  /**
   * Runs a `--file` send: lark-cli takes only paths relative to its working
   * directory, so the file is written into a private temporary directory and
   * named `./<name>` (a bare `file_…` would read as a file key). Over Lark's
   * 30 MB limit nothing is sent.
   */
  async #withFile(name: string, data: Buffer, send: (relative: string, cwd: string) => Promise<Record<string, unknown>>): Promise<{ messageId: string }> {
    if (data.length > larkFileLimitBytes) throw new DeliveryRejectedError('over Lark\'s 30 MB file limit');
    const dir = await mkdtemp(join(tmpdir(), 'jarvis-lark-file-'));
    try {
      await writeFile(join(dir, name), data, { mode: 0o600 });
      return { messageId: messageIdOf(await send(`./${name}`, dir)) };
    } catch (error) {
      if (error instanceof LarkApiError) throw new DeliveryRejectedError(error.message);
      throw error;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async sendFile(input: Parameters<NonNullable<Channel['sendFile']>>[0]): Promise<{ messageId: string }> {
    return await this.#withFile(input.name, input.data, async (file, cwd) => await this.#o.cli.call(
      ['im', '+messages-reply', '--as', 'user', '--message-id', input.afterMessageId, ...(input.inThread ? ['--reply-in-thread'] : []),
        '--file', file, '--idempotency-key', input.idempotencyKey, '--format', 'json'],
      input.signal,
      { cwd },
    ));
  }

  async sendOwnerFile(input: Parameters<NonNullable<Channel['sendOwnerFile']>>[0]): Promise<{ messageId: string }> {
    return await this.#withFile(input.name, input.data, async (file, cwd) => await this.#o.cli.call(
      ['im', '+messages-send', '--as', 'bot', '--user-id', this.#o.ownerId, '--file', file, '--idempotency-key', input.idempotencyKey, '--format', 'json'],
      input.signal,
      { cwd },
    ));
  }

  /**
   * A bot call, retried when Lark rate-limits it (429: the platform refused and
   * did nothing, so a retry cannot double-send; sends also carry an idempotency
   * key). Each bot call mints a tenant token, which is what gets limited.
   */
  async #botCall(args: string[], signal: AbortSignal): Promise<Record<string, unknown>> {
    const sleep = this.#o.sleep ?? defaultSleep;
    const waits = [2_000, 6_000];
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#o.cli.call(args, signal);
      } catch (error) {
        const wait = waits[attempt];
        if (!(error instanceof LarkApiError) || !/\b429\b/u.test(error.message) || wait === undefined || signal.aborted) throw error;
        await sleep(wait, signal);
      }
    }
  }

  async sendOwnerCard(input: { card: OwnerCard; idempotencyKey: string; signal: AbortSignal }) {
    const data = await this.#botCall(
      ['im', '+messages-send', '--as', 'bot', '--user-id', this.#o.ownerId, '--msg-type', 'interactive',
        '--content', JSON.stringify(renderOwnerCard(input.card)), '--idempotency-key', input.idempotencyKey, '--format', 'json'],
      input.signal,
    );
    // Cards go to the owner's private chat with the bot, which is also where the owner gives tasks.
    if (typeof data.chat_id === 'string' && data.chat_id.length > 0) this.#o.cursors.set(ownerChatKey, data.chat_id);
    return { messageId: messageIdOf(data) };
  }

  async addReaction(input: { messageId: string; emoji: string; asBot?: boolean; signal: AbortSignal }) {
    const identity = input.asBot === true ? 'bot' : 'user';
    const data = await this.#o.cli.call(
      ['api', 'POST', `/open-apis/im/v1/messages/${encodeURIComponent(input.messageId)}/reactions`, '--as', identity,
        '--data', JSON.stringify({ reaction_type: { emoji_type: input.emoji } }), '--format', 'json'],
      input.signal,
    );
    const reactionId = data.reaction_id;
    if (typeof reactionId !== 'string' || reactionId.length === 0) throw new Error('lark reaction response has no reaction_id');
    return { reactionId };
  }

  async removeReaction(input: { messageId: string; reactionId: string; asBot?: boolean; signal: AbortSignal }) {
    const identity = input.asBot === true ? 'bot' : 'user';
    await this.#o.cli.call(
      ['api', 'DELETE', `/open-apis/im/v1/messages/${encodeURIComponent(input.messageId)}/reactions/${encodeURIComponent(input.reactionId)}`, '--as', identity, '--format', 'json'],
      input.signal,
    );
  }

  /**
   * Card JSON 2.0 markdown through `--content`: renders bold/code/lists safely
   * while avoiding `--text`/`--markdown` (which would read local `@file` paths
   * or fetch image URLs).
   */
  async replyToOwner(input: { text: string; replyToMessageId: string; idempotencyKey: string; signal: AbortSignal }) {
    const data = await this.#botCall(
      ['im', '+messages-reply', '--as', 'bot', '--message-id', input.replyToMessageId, '--msg-type', 'interactive',
        '--content', JSON.stringify(renderOwnerReplyCard(input.text)), '--idempotency-key', input.idempotencyKey, '--format', 'json'],
      input.signal,
    );
    return { messageId: messageIdOf(data) };
  }

  async updateOwnerCard(input: { messageId: string; card: OwnerCard; signal: AbortSignal }) {
    try {
      await this.#botCall(
        ['api', 'PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(input.messageId)}`, '--as', 'bot',
          '--data', JSON.stringify({ content: JSON.stringify(renderOwnerCard(input.card)) }), '--format', 'json'],
        input.signal,
      );
    } catch (error) {
      // 230031: the message is past the time Lark allows edits; only a new card can show the change.
      if (error instanceof LarkApiError && /\b230031\b/u.test(error.message)) throw new OwnerCardExpiredError(error.message);
      throw error;
    }
  }

  async history(input: { conversationId: string; sinceMs: number; signal: AbortSignal }) {
    return await this.#history(input.conversationId, input.sinceMs, this.#o.now(), input.signal);
  }

  /**
   * One image of a message, as the owner, for the brain to look at. lark-cli
   * writes it into a scratch directory (one of its allowed roots is the working
   * directory), which is removed right after; nothing is kept on disk.
   */
  async downloadImage(input: { messageId: string; imageKey: string; signal: AbortSignal }): Promise<{ mimeType: string; data: string }> {
    if (!/^om_[A-Za-z0-9_-]{1,200}$/u.test(input.messageId) || !/^img_[A-Za-z0-9_-]{1,200}$/u.test(input.imageKey)) throw new Error('invalid image reference');
    const scratch = await mkdtemp(join(tmpdir(), 'jarvis-image-'));
    try {
      await this.#o.cli.call(
        ['im', '+messages-resources-download', '--as', 'user', '--message-id', input.messageId, '--file-key', input.imageKey, '--type', 'image', '--output', 'image', '--format', 'json'],
        input.signal,
        { cwd: scratch },
      );
      const [name] = (await readdir(scratch)).filter((entry) => entry.startsWith('image'));
      if (name === undefined) throw new Error('image download wrote nothing');
      const path = join(scratch, name);
      if ((await stat(path)).size > maxImageBytes) throw new Error('image too large');
      const bytes = await readFile(path);
      const mimeType = imageMimeType(bytes);
      if (mimeType === null) throw new Error('downloaded file is not an image');
      return { mimeType, data: bytes.toString('base64') };
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Group chats the owner can see whose name matches, as the owner (for watching one). */
  async searchGroups(input: { query: string; signal: AbortSignal }) {
    const data = await this.#o.cli.call(
      ['im', '+chat-search', '--as', 'user', '--query', [...input.query].slice(0, 64).join(''), '--page-size', '10', '--format', 'json'],
      input.signal,
    );
    const items = Array.isArray(data.items) ? data.items : Array.isArray(data.chats) ? data.chats : [];
    return items.flatMap((item) => {
      if (!isRecord(item) || typeof item.chat_id !== 'string' || item.chat_id.length === 0) return [];
      if (typeof item.chat_status === 'string' && item.chat_status !== 'normal') return [];
      return [{ id: item.chat_id, name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : '群聊' }];
    });
  }
}
