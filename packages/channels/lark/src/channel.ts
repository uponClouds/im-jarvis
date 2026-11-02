import { DeliveryRejectedError } from '@im-jarvis/kernel';
import type { CardAction, Channel, ChannelEvent, Message, OwnerCard } from '@im-jarvis/kernel';
import { renderOwnerCard, renderReplyCard, parseButtonName } from './cards.ts';
import { LarkApiError } from './cli.ts';
import type { LarkCli } from './cli.ts';
import { parseHistoryPage } from './normalize.ts';

export interface CursorStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface LarkChannelOptions {
  cli: LarkCli;
  ownerId: string;
  conversations: readonly string[];
  replyMark: string;
  cursors: CursorStore;
  now: () => number;
  warn: (event: string, data?: Record<string, unknown>) => void;
  pollIntervalMs?: number;
  overlapMs?: number;
  initialLookbackMs?: number;
  /** Delay before re-opening an event stream that ended. */
  reconnectMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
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

const defaultSleep = async (ms: number, signal: AbortSignal) =>
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });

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
        this.#wake = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      this.#wake = null;
    }
  }
}

/**
 * Lark channel. Reads by polling history as the owner (the reliable path);
 * bot message events only trigger an early poll. Replies go out as the owner,
 * cards to the owner come from the bot.
 */
export class LarkChannel implements Channel {
  readonly #o: LarkChannelOptions;
  readonly #names = new Map<string, { name: string | null; at: number }>();
  readonly #watched: ReadonlySet<string>;

  constructor(options: LarkChannelOptions) {
    this.#o = options;
    this.#watched = new Set(options.conversations);
  }

  events(signal: AbortSignal): AsyncIterable<ChannelEvent> {
    const queue = new EventQueue<ChannelEvent>();
    const wake = new Set<string>();
    let poke: (() => void) | null = null;
    const sleep = this.#o.sleep ?? defaultSleep;

    const pollLoop = async () => {
      while (!signal.aborted) {
        const targets = wake.size > 0 ? [...wake] : [...this.#watched];
        wake.clear();
        for (const conversationId of targets) {
          try {
            for (const message of await this.#poll(conversationId, signal)) queue.push({ type: 'message', message });
          } catch (error) {
            this.#o.warn('lark.poll_failed', { conversationId, error: String(error) });
          }
        }
        if (wake.size > 0) continue;
        const interval = new AbortController();
        poke = () => interval.abort();
        signal.addEventListener('abort', () => interval.abort(), { once: true });
        await sleep(this.#o.pollIntervalMs ?? 15_000, interval.signal);
        poke = null;
      }
    };

    const streamLoop = async (args: string[], onLine: (line: string) => void) => {
      while (!signal.aborted) {
        try {
          for await (const line of this.#o.cli.stream(args, signal)) onLine(line);
        } catch (error) {
          if (!signal.aborted) this.#o.warn('lark.stream_failed', { stream: args[2], error: String(error) });
        }
        await sleep(this.#o.reconnectMs ?? 5_000, signal);
      }
    };

    void pollLoop();
    void streamLoop(
      ['event', 'consume', 'im.message.receive_v1', '--as', 'bot', '--jq', '{chat_id,message_id,create_time}'],
      (line) => {
        const hint = asRecord(line);
        if (hint !== null && typeof hint.chat_id === 'string' && this.#watched.has(hint.chat_id)) {
          wake.add(hint.chat_id);
          poke?.();
        }
      },
    );
    void streamLoop(
      ['event', 'consume', 'card.action.trigger', '--as', 'bot', '--jq',
        '{event_id,operator_id,message_id,action_tag,action_value,action_name,form_value}'],
      (line) => {
        const action = parseCardAction(line);
        if (action === null) this.#o.warn('lark.card_action_invalid');
        else queue.push({ type: 'card_action', action });
      },
    );
    return queue.drain(signal);
  }

  async #poll(conversationId: string, signal: AbortSignal): Promise<Message[]> {
    const key = `lark.cursor.${conversationId}`;
    const now = this.#o.now();
    const stored = this.#o.cursors.get(key);
    const cursor = stored === null ? now - (this.#o.initialLookbackMs ?? 10 * 60_000) : Number(stored);
    const messages = await this.#history(conversationId, cursor - (this.#o.overlapMs ?? 2 * 60_000), now, signal);
    this.#o.cursors.set(key, String(now));
    return messages;
  }

  async #history(conversationId: string, startMs: number, endMs: number, signal: AbortSignal): Promise<Message[]> {
    const all: Message[] = [];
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
        ['api', 'GET', '/open-apis/im/v1/messages', '--as', 'user', '--params', JSON.stringify(params), '--format', 'json'],
        signal,
      );
      const parsed = parseHistoryPage(data);
      if (parsed.rejected > 0) this.#o.warn('lark.messages_rejected', { count: parsed.rejected });
      all.push(...parsed.messages);
      pageToken = parsed.nextPageToken;
      if (pageToken === null) break;
    }
    for (const message of all) {
      // Bots are not in the contact directory.
      const name = message.senderIsBot ? '机器人' : await this.#senderName(message.senderId, signal);
      if (name !== null) message.senderName = name;
    }
    return all;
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

  async reply(input: { conversationId: string; text: string; replyToMessageId?: string; idempotencyKey: string; signal: AbortSignal }) {
    const content = JSON.stringify(renderReplyCard(input.text, this.#o.replyMark));
    const target = input.replyToMessageId === undefined
      ? ['im', '+messages-send', '--as', 'user', '--chat-id', input.conversationId]
      : ['im', '+messages-reply', '--as', 'user', '--message-id', input.replyToMessageId];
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

  async sendOwnerCard(input: { card: OwnerCard; idempotencyKey: string; signal: AbortSignal }) {
    const data = await this.#o.cli.call(
      ['im', '+messages-send', '--as', 'bot', '--user-id', this.#o.ownerId, '--msg-type', 'interactive',
        '--content', JSON.stringify(renderOwnerCard(input.card)), '--idempotency-key', input.idempotencyKey, '--format', 'json'],
      input.signal,
    );
    return { messageId: messageIdOf(data) };
  }

  async updateOwnerCard(input: { messageId: string; card: OwnerCard; signal: AbortSignal }) {
    await this.#o.cli.call(
      ['api', 'PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(input.messageId)}`, '--as', 'bot',
        '--data', JSON.stringify({ content: JSON.stringify(renderOwnerCard(input.card)) }), '--format', 'json'],
      input.signal,
    );
  }

  async history(input: { conversationId: string; sinceMs: number; signal: AbortSignal }) {
    return await this.#history(input.conversationId, input.sinceMs, this.#o.now(), input.signal);
  }
}
