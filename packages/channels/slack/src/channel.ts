import { DeliveryRejectedError } from '@im-jarvis/kernel';
import type { Channel, ChannelEvent, Message } from '@im-jarvis/kernel';
import { messageIdOf, normalizeSlackMessage } from './normalize.ts';
import type { SocketSignal } from './socket.ts';

/** The Slack Web API as the channel uses it (SlackApi with the user token). */
export interface SlackCalls {
  call(method: string, params: Record<string, string | number | boolean | undefined>, signal: AbortSignal): Promise<Record<string, unknown>>;
  paginate(method: string, params: Record<string, string | number | boolean | undefined>, key: string, signal: AbortSignal): AsyncIterable<unknown>;
  /** A file Slack serves only with the token (`url_private`), base64. */
  download(url: string, signal: AbortSignal): Promise<{ mimeType: string; data: string }>;
}

export interface SlackChannelOptions {
  api: SlackCalls;
  socket: { signals(signal: AbortSignal): AsyncIterable<SocketSignal> };
  /** The Slack conversations Jarvis watches now (the config can change). */
  watched(): readonly string[];
  /** Where catching up resumes, per conversation (the newest `ts` seen). */
  cursors: { get(key: string): string | null; set(key: string, value: string): void };
  now: () => number;
  warn?: (event: string, data: Record<string, unknown>) => void;
  info?: (event: string, data: Record<string, unknown>) => void;
  /** How often to look for newly watched conversations (default 30 s). */
  tickMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Waits `ms`, or less if `signal` aborts first. */
async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Two streams as one, in arrival order, until both end. */
async function* merge<A, B>(a: AsyncIterable<A>, b: AsyncIterable<B>): AsyncIterable<A | B> {
  const sources: AsyncIterator<A | B>[] = [a[Symbol.asyncIterator](), b[Symbol.asyncIterator]()];
  const pending = new Map<number, Promise<{ index: number; result: IteratorResult<A | B> }>>();
  const pull = (index: number) => {
    const source = sources[index];
    if (source !== undefined) pending.set(index, source.next().then((result) => ({ index, result })));
  };
  pull(0);
  pull(1);
  while (pending.size > 0) {
    const { index, result } = await Promise.race(pending.values());
    if (result.done === true) {
      pending.delete(index);
      continue;
    }
    pull(index);
    yield result.value;
  }
}

/** Never catch up further back than this, however long Jarvis was away. */
const catchUpMs = 86_400_000;
/** Threads whose replies a history read also fetches, at most. */
const threadsPerRead = 20;

const cursorKey = (conversationId: string) => `slack.cursor.${conversationId}`;
const tsOf = (ms: number) => (ms / 1_000).toFixed(6);

/**
 * Slack as a message source (DESIGN-SLACK.md 5.2, step 2: reading). Live
 * messages come over Socket Mode; on every (re)connection the watched
 * conversations are caught up from where reading stopped. Only watched
 * conversations pass; everything owner-facing belongs to Lark, so those
 * methods refuse. Answering comes with step 3.
 */
export class SlackChannel implements Channel {
  readonly #o: SlackChannelOptions;
  readonly #names = new Map<string, string>();

  constructor(options: SlackChannelOptions) {
    this.#o = options;
  }

  async *events(signal: AbortSignal): AsyncIterable<ChannelEvent> {
    // Conversations read up to now since the last (re)connection; one watched later is caught up on the next tick.
    const caughtUp = new Set<string>();
    let connected = false;
    for await (const item of merge(this.#o.socket.signals(signal), this.#ticks(signal))) {
      if (item.kind === 'connected' || item.kind === 'tick') {
        if (item.kind === 'connected') {
          connected = true;
          caughtUp.clear();
          this.#o.info?.('slack.connected', { watched: this.#o.watched().length });
        }
        if (!connected) continue;
        for (const conversationId of this.#o.watched().filter((id) => !caughtUp.has(id))) {
          caughtUp.add(conversationId);
          yield* this.#catchUp(conversationId, signal);
        }
        continue;
      }
      const event = item.payload.event as Record<string, unknown> | undefined;
      if (event?.type !== 'message' || typeof event.channel !== 'string' || !this.#o.watched().includes(event.channel)) continue;
      await this.#learnNames(event, signal);
      const message = normalizeSlackMessage(event, event.channel, (id) => this.#names.get(id));
      if (message === null) continue;
      this.#advance(message);
      yield { type: 'message', message };
    }
  }

  async history(input: { conversationId: string; sinceMs: number; signal: AbortSignal }): Promise<Message[]> {
    const raw: Record<string, unknown>[] = [];
    const oldest = tsOf(input.sinceMs);
    for await (const item of this.#o.api.paginate('conversations.history', { channel: input.conversationId, oldest, limit: 200 }, 'messages', input.signal)) {
      if (typeof item === 'object' && item !== null) raw.push(item as Record<string, unknown>);
    }
    const threads = raw.filter((item) => typeof item.thread_ts === 'string' && item.thread_ts === item.ts && Number(item.reply_count ?? 0) > 0).slice(0, threadsPerRead);
    for (const thread of threads) {
      for await (const item of this.#o.api.paginate('conversations.replies', { channel: input.conversationId, ts: String(thread.ts), oldest, limit: 200 }, 'messages', input.signal)) {
        if (typeof item === 'object' && item !== null && (item as Record<string, unknown>).ts !== thread.ts) raw.push(item as Record<string, unknown>);
      }
    }
    for (const item of raw) await this.#learnNames(item, input.signal);
    return raw
      .flatMap((item) => normalizeSlackMessage(item, input.conversationId, (id) => this.#names.get(id)) ?? [])
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  }

  async searchGroups(input: { query: string; signal: AbortSignal }): Promise<{ id: string; name: string }[]> {
    const wanted = input.query.trim().toLocaleLowerCase();
    const found: { id: string; name: string }[] = [];
    for await (const item of this.#o.api.paginate('users.conversations', { types: 'public_channel,private_channel', exclude_archived: true, limit: 200 }, 'channels', input.signal)) {
      const channel = item as { id?: unknown; name?: unknown };
      if (typeof channel.id !== 'string' || typeof channel.name !== 'string') continue;
      if (wanted === '' || channel.name.toLocaleLowerCase().includes(wanted)) found.push({ id: channel.id, name: channel.name });
    }
    return found;
  }

  async downloadImage(input: { messageId: string; imageKey: string; signal: AbortSignal }): Promise<{ mimeType: string; data: string }> {
    if (messageIdOf(input.messageId) === null) throw new Error('not a Slack message');
    const info = await this.#o.api.call('files.info', { file: input.imageKey }, input.signal);
    const url = (info.file as { url_private?: unknown } | undefined)?.url_private;
    if (typeof url !== 'string') throw new Error('slack file has no private url');
    return await this.#o.api.download(url, input.signal);
  }

  async reply(input: Parameters<Channel['reply']>[0]): Promise<{ messageId: string }> {
    // Answering on Slack comes with step 3; until then nothing is sent (and nothing is uncertain).
    throw new DeliveryRejectedError(`Slack 回复尚未开启（${input.conversationId}）`);
  }

  async addReaction(): Promise<{ reactionId: string }> {
    throw new Error('Slack 表情尚未开启');
  }

  async removeReaction(): Promise<void> {
    throw new Error('Slack 表情尚未开启');
  }

  async replyToOwner(): Promise<{ messageId: string }> {
    throw new Error('Slack is not an owner surface');
  }

  async sendOwnerCard(): Promise<{ messageId: string }> {
    throw new Error('Slack is not an owner surface');
  }

  async updateOwnerCard(): Promise<void> {
    throw new Error('Slack is not an owner surface');
  }

  /** What a conversation missed since reading stopped there (at most a day back). */
  async *#catchUp(conversationId: string, signal: AbortSignal): AsyncIterable<ChannelEvent> {
    const since = Math.max(this.#o.now() - catchUpMs, Number(this.#o.cursors.get(cursorKey(conversationId)) ?? 0) * 1_000);
    let missed: Message[];
    try {
      missed = await this.history({ conversationId, sinceMs: since, signal });
    } catch (error) {
      this.#o.warn?.('slack.catch_up_failed', { error: String(error) });
      return;
    }
    for (const message of missed) {
      this.#advance(message);
      yield { type: 'message', message };
    }
  }

  /** A beat to notice conversations watched since the last look. */
  async *#ticks(signal: AbortSignal): AsyncIterable<{ kind: 'tick' }> {
    const sleep = this.#o.sleep ?? ((ms: number) => abortableSleep(ms, signal));
    while (!signal.aborted) {
      await sleep(this.#o.tickMs ?? 30_000);
      if (signal.aborted) return;
      yield { kind: 'tick' };
    }
  }

  /** The newest message seen in a conversation is where the next catch-up starts. */
  #advance(message: Message): void {
    const id = messageIdOf(message.id);
    if (id === null) return;
    const key = cursorKey(id.channel);
    if (Number(id.ts) > Number(this.#o.cursors.get(key) ?? 0)) this.#o.cursors.set(key, id.ts);
  }

  /** Names of the sender and of everyone mentioned, looked up once and kept. */
  async #learnNames(raw: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const ids = new Set<string>();
    if (typeof raw.user === 'string' && raw.bot_id === undefined) ids.add(raw.user);
    for (const match of String(raw.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/gu)) ids.add(match[1] ?? '');
    for (const id of ids) {
      if (id === '' || this.#names.has(id)) continue;
      try {
        const data = await this.#o.api.call('users.info', { user: id }, signal);
        const user = data.user as { name?: unknown; real_name?: unknown; profile?: { display_name?: unknown; real_name?: unknown } } | undefined;
        const name = [user?.profile?.display_name, user?.real_name, user?.profile?.real_name, user?.name].find((value): value is string => typeof value === 'string' && value.trim() !== '');
        if (name !== undefined) this.#names.set(id, name.trim());
      } catch (error) {
        this.#o.warn?.('slack.user_lookup_failed', { error: String(error) });
      }
    }
  }
}
