import { DeliveryRejectedError } from '@im-jarvis/kernel';
import type { Channel, ChannelEvent, Message } from '@im-jarvis/kernel';
import { SlackApiError } from './api.ts';
import { parseBlockAction } from './blocks.ts';
import { slackEmoji } from './emoji.ts';
import { toMrkdwn } from './mrkdwn.ts';
import { messageIdOf, normalizeSlackMessage } from './normalize.ts';
import type { SlackOwnerChat } from './owner.ts';
import type { SocketSignal } from './socket.ts';

/** The Slack Web API as the channel uses it (SlackApi with the user token). */
export interface SlackCalls {
  call(method: string, params: Record<string, string | number | boolean | undefined>, signal: AbortSignal): Promise<Record<string, unknown>>;
  paginate(method: string, params: Record<string, string | number | boolean | undefined>, key: string, signal: AbortSignal): AsyncIterable<unknown>;
  /** A file Slack serves only with the token (`url_private`), base64. */
  download(url: string, signal: AbortSignal): Promise<{ mimeType: string; data: string }>;
  /** File bytes to the upload URL `files.getUploadURLExternal` gave. */
  upload(url: string, data: Buffer, signal: AbortSignal): Promise<void>;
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
  /** Appended to every reply, so colleagues can tell it was sent for the owner. */
  replyMark?: string;
  /** The thread (`thread_ts`) a stored message sits in, if any. */
  threadOf?: (messageId: string) => string | null;
  /** Every Slack DM watched? (asked each time: the config can change) and registering one found active (false if excluded). */
  dms?: { enabled(): boolean; discover(conversationId: string, name: string): boolean };
  /** The owner's chat with the bot, when the owner's controls are on Slack; without it Slack is no owner surface. */
  owner?: SlackOwnerChat;
  sleep?: (ms: number) => Promise<void>;
}

/** The first time the owner's chat is read, this far back. */
const ownerLookBackMs = 10 * 60_000;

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

/** Multiple streams as one, in arrival order, until all end. */
async function* merge<T>(...iterables: AsyncIterable<T>[]): AsyncIterable<T> {
  const sources: AsyncIterator<T>[] = iterables.map((iterable) => iterable[Symbol.asyncIterator]());
  const pending = new Map<number, Promise<{ index: number; result: IteratorResult<T> }>>();
  const pull = (index: number) => {
    const source = sources[index];
    if (source !== undefined) pending.set(index, source.next().then((result) => ({ index, result })));
  };
  for (let index = 0; index < sources.length; index += 1) pull(index);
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
/** DMs checked for recent messages on connecting, at most. */
const maxDmProbes = 200;

/** A one-to-one DM (Slack IDs start with D; events also say `channel_type: im`). */
const isDm = (channel: string, type: unknown) => type === 'im' || channel.startsWith('D');

const cursorKey = (conversationId: string) => `slack.cursor.${conversationId}`;
const tsOf = (ms: number) => (ms / 1_000).toFixed(6);

/**
 * Slack as a message source (DESIGN-SLACK.md 5.2). Live messages come over
 * Socket Mode; on every (re)connection the watched conversations are caught
 * up from where reading stopped. Only watched conversations pass. With an
 * owner chat (section 9) it is also the owner's control surface: that chat
 * gives owner messages and card clicks, and is never read as a colleague's;
 * without one, the owner-facing methods refuse.
 */
export class SlackChannel implements Channel {
  readonly #o: SlackChannelOptions;
  readonly #names = new Map<string, string>();
  /** The thread each recent reply went into, so files sent after it land there too. */
  readonly #sentThreads = new Map<string, string>();
  #dmScanInFlight = false;

  constructor(options: SlackChannelOptions) {
    this.#o = options;
  }

  async *events(signal: AbortSignal): AsyncIterable<ChannelEvent> {
    // Conversations read up to now since the last (re)connection; one watched later is caught up on the next tick.
    const caughtUp = new Set<string>();
    let connected = false;
    let ownerRead = false;
    let wakeResolve: (() => void) | null = null;
    let wakePending = false;
    const wake = () => {
      if (wakeResolve !== null) {
        const resolve = wakeResolve;
        wakeResolve = null;
        resolve();
      } else {
        wakePending = true;
      }
    };
    async function* wakes(): AsyncIterable<{ kind: 'tick' }> {
      while (!signal.aborted) {
        if (!wakePending) {
          await new Promise<void>((resolve) => {
            const done = () => {
              signal.removeEventListener('abort', done);
              if (wakeResolve === done) wakeResolve = null;
              resolve();
            };
            wakeResolve = done;
            signal.addEventListener('abort', done, { once: true });
          });
        }
        if (signal.aborted) return;
        wakePending = false;
        yield { kind: 'tick' };
      }
    }
    for await (const item of merge<SocketSignal | { kind: 'tick' }>(this.#o.socket.signals(signal), this.#ticks(signal), wakes())) {
      if (item.kind === 'connected' || item.kind === 'tick') {
        if (item.kind === 'connected') {
          connected = true;
          caughtUp.clear();
          ownerRead = false;
          this.#o.info?.('slack.connected', { watched: this.#o.watched().length });
        }
        if (!connected) continue;
        const wasUnknown = this.#ownerUnknown;
        if (!ownerRead && await this.#findOwnerChat(signal)) {
          ownerRead = true;
          yield* this.#catchUpOwner(signal);
        }
        // Until it is known which DM is the owner's own, none is taken up as a colleague's.
        if (item.kind === 'connected' || (wasUnknown && !this.#ownerUnknown)) this.#startDmScan(signal, wake);
        for (const conversationId of this.#o.watched().filter((id) => !caughtUp.has(id) && !this.#isOwnerChat(id))) {
          caughtUp.add(conversationId);
          yield* this.#catchUp(conversationId, signal);
        }
        continue;
      }
      if (item.kind === 'interactive') {
        const clicked = parseBlockAction(item.payload);
        if (clicked === null || !this.#isOwnerChat(clicked.channel)) continue;
        if (clicked.missingInput) {
          void this.#o.owner?.askForText(clicked.channel, signal).catch((error: unknown) => this.#o.warn?.('slack.hint_failed', { error: String(error) }));
          continue;
        }
        yield { type: 'card_action', action: clicked.action };
        continue;
      }
      const event = item.payload.event as Record<string, unknown> | undefined;
      if (event?.type !== 'message' || typeof event.channel !== 'string') continue;
      if (this.#isOwnerChat(event.channel)) {
        const message = await this.#ownerMessage(event, event.channel, signal);
        if (message !== null) yield { type: 'owner_message', message };
        continue;
      }
      if (!this.#o.watched().includes(event.channel) && !(isDm(event.channel, event.channel_type) && await this.#takeUpDm(event.channel, null, signal))) continue;
      await this.#learnNames(event, signal);
      const message = normalizeSlackMessage(event, event.channel, (id) => this.#names.get(id));
      if (message === null) continue;
      this.#advance(message);
      yield { type: 'message', message };
    }
  }

  /** Messages since then, with the replies in their threads, as Slack gives them. */
  async #read(api: SlackCalls, channel: string, sinceMs: number, signal: AbortSignal): Promise<Record<string, unknown>[]> {
    const raw: Record<string, unknown>[] = [];
    const oldest = tsOf(sinceMs);
    for await (const item of api.paginate('conversations.history', { channel, oldest, limit: 200 }, 'messages', signal)) {
      if (typeof item === 'object' && item !== null) raw.push(item as Record<string, unknown>);
    }
    const threads = raw.filter((item) => typeof item.thread_ts === 'string' && item.thread_ts === item.ts && Number(item.reply_count ?? 0) > 0).slice(0, threadsPerRead);
    for (const thread of threads) {
      for await (const item of api.paginate('conversations.replies', { channel, ts: String(thread.ts), oldest, limit: 200 }, 'messages', signal)) {
        if (typeof item === 'object' && item !== null && (item as Record<string, unknown>).ts !== thread.ts) raw.push(item as Record<string, unknown>);
      }
    }
    return raw;
  }

  #isOwnerChat(conversationId: string): boolean {
    return this.#o.owner !== undefined && this.#o.owner.known === conversationId;
  }

  get #ownerUnknown(): boolean {
    return this.#o.owner !== undefined && this.#o.owner.known === null;
  }

  /** Opens the owner's chat with the bot; false without one, or when Slack cannot be asked right now. */
  async #findOwnerChat(signal: AbortSignal): Promise<boolean> {
    if (this.#o.owner === undefined) return false;
    try {
      await this.#o.owner.open(signal);
      return true;
    } catch (error) {
      if (!signal.aborted) this.#o.warn?.('slack.owner_chat_failed', { error: String(error) });
      return false;
    }
  }

  /** One message of the owner's chat for the kernel; null when it is neither the bot's nor typed by the owner (R2). */
  async #ownerMessage(raw: Record<string, unknown>, channel: string, signal: AbortSignal): Promise<Message | null> {
    if (this.#o.owner?.accepts(raw) !== true) return null;
    await this.#learnNames(raw, signal);
    const message = normalizeSlackMessage(raw, channel, (id) => this.#names.get(id));
    if (message !== null) this.#advance(message);
    return message;
  }

  /** What came into the owner's chat since reading stopped there, replies under the last day's cards included. */
  async *#catchUpOwner(signal: AbortSignal): AsyncIterable<ChannelEvent> {
    const owner = this.#o.owner;
    const channel = owner?.known ?? null;
    if (owner === undefined || channel === null) return;
    const saved = this.#o.cursors.get(cursorKey(channel));
    const after = Math.max(saved === null ? this.#o.now() - ownerLookBackMs : Number(saved) * 1_000, this.#o.now() - catchUpMs);
    try {
      const raw = (await this.#read(owner.api, channel, this.#o.now() - catchUpMs, signal))
        .filter((item) => Number(item.ts) * 1_000 > after)
        .sort((a, b) => Number(a.ts) - Number(b.ts));
      for (const item of raw) {
        const message = await this.#ownerMessage(item, channel, signal);
        if (message !== null) yield { type: 'owner_message', message };
      }
    } catch (error) {
      this.#o.warn?.('slack.catch_up_failed', { error: String(error) });
    }
  }

  async history(input: { conversationId: string; sinceMs: number; signal: AbortSignal }): Promise<Message[]> {
    const raw = await this.#read(this.#o.api, input.conversationId, input.sinceMs, input.signal);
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

  /**
   * Answers as the owner (DESIGN-SLACK.md 5.3). In a channel the answer goes
   * into the thread of the message it answers (the thread that message is
   * already in, or a new one under it); in a private chat it stays on the main
   * timeline unless the message sits in a thread. The people the kernel chose
   * are @ed first; the reply mark comes last.
   */
  async reply(input: Parameters<Channel['reply']>[0]): Promise<{ messageId: string }> {
    const target = input.replyToMessageId === undefined ? null : messageIdOf(input.replyToMessageId);
    const known = input.replyToMessageId === undefined ? null : this.#o.threadOf?.(input.replyToMessageId) ?? null;
    const privateChat = input.conversationId.startsWith('D');
    const threadTs = known ?? (target !== null && (!privateChat || input.inThread === true) ? target.ts : undefined);
    const mentions = (input.mentions ?? []).filter((id) => /^[UW][A-Z0-9]+$/u.test(id)).map((id) => `<@${id}>`);
    const text = `${[...mentions, toMrkdwn(input.text)].join(' ')}\n\n${this.#o.replyMark ?? '_— 代发_'}`;
    try {
      const data = await this.#o.api.call('chat.postMessage', {
        channel: input.conversationId,
        text,
        ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
        unfurl_links: false,
        unfurl_media: false,
      }, input.signal);
      if (typeof data.ts !== 'string') throw new Error('slack chat.postMessage: no ts');
      const messageId = `${typeof data.channel === 'string' ? data.channel : input.conversationId}/${data.ts}`;
      if (threadTs !== undefined) {
        this.#sentThreads.set(messageId, threadTs);
        if (this.#sentThreads.size > 200) this.#sentThreads.delete(this.#sentThreads.keys().next().value ?? '');
      }
      return { messageId };
    } catch (error) {
      // Slack saying no means nothing went out; a server error or a lost connection leaves it uncertain (R6).
      if (error instanceof SlackApiError && !error.code.startsWith('http_5')) throw new DeliveryRejectedError(error.message);
      throw error;
    }
  }

  /**
   * A file in the thread of the reply just sent (or a new thread under it, so
   * it is always "under" the reply), in Slack's three steps (needs the user
   * scope `files:write`, DESIGN-FILES.md 4.6).
   */
  async sendFile(input: Parameters<NonNullable<Channel['sendFile']>>[0]): Promise<{ messageId: string }> {
    const after = messageIdOf(input.afterMessageId);
    if (after === null) throw new DeliveryRejectedError('not a Slack message');
    const threadTs = this.#sentThreads.get(input.afterMessageId) ?? this.#o.threadOf?.(input.afterMessageId) ?? after.ts;
    try {
      const slot = await this.#o.api.call('files.getUploadURLExternal', { filename: input.name, length: input.data.length }, input.signal);
      if (typeof slot.upload_url !== 'string' || typeof slot.file_id !== 'string') throw new DeliveryRejectedError('slack gave no upload URL');
      await this.#o.api.upload(slot.upload_url, input.data, input.signal);
      await this.#o.api.call('files.completeUploadExternal', {
        files: JSON.stringify([{ id: slot.file_id, title: input.name }]),
        channel_id: input.conversationId,
        thread_ts: threadTs,
      }, input.signal);
      return { messageId: `${input.conversationId}/file/${slot.file_id}` };
    } catch (error) {
      // As with replies: Slack saying no means it did not go out; a server error or a lost connection is uncertain (R6).
      if (error instanceof SlackApiError && !error.code.startsWith('http_5')) throw new DeliveryRejectedError(error.message);
      throw error;
    }
  }

  async addReaction(input: { messageId: string; emoji: string; asBot?: boolean; signal: AbortSignal }): Promise<{ reactionId: string }> {
    if (input.asBot === true) return await this.#owner.react(input);
    const target = messageIdOf(input.messageId);
    if (target === null) throw new Error('not a Slack message');
    const name = slackEmoji(input.emoji);
    await this.#o.api.call('reactions.add', { channel: target.channel, timestamp: target.ts, name }, input.signal);
    return { reactionId: name };
  }

  async removeReaction(input: { messageId: string; reactionId: string; asBot?: boolean; signal: AbortSignal }): Promise<void> {
    if (input.asBot === true) {
      await this.#owner.unreact(input);
      return;
    }
    const target = messageIdOf(input.messageId);
    if (target === null) throw new Error('not a Slack message');
    await this.#o.api.call('reactions.remove', { channel: target.channel, timestamp: target.ts, name: input.reactionId }, input.signal);
  }

  get #owner(): SlackOwnerChat {
    if (this.#o.owner === undefined) throw new Error('Slack is not an owner surface');
    return this.#o.owner;
  }

  /** Whether the owner's controls can be here (a bot token was given). */
  get hasOwnerChat(): boolean {
    return this.#o.owner !== undefined;
  }

  async ownerChat(signal: AbortSignal): Promise<string | null> {
    return await this.#o.owner?.open(signal) ?? null;
  }

  async replyToOwner(input: Parameters<Channel['replyToOwner']>[0]): Promise<{ messageId: string }> {
    return await this.#owner.reply({ ...input, threadTs: this.#o.threadOf?.(input.replyToMessageId) ?? null });
  }

  async sendOwnerCard(input: Parameters<Channel['sendOwnerCard']>[0]): Promise<{ messageId: string }> {
    return await this.#owner.sendCard(input);
  }

  async updateOwnerCard(input: Parameters<Channel['updateOwnerCard']>[0]): Promise<void> {
    await this.#owner.updateCard(input);
  }

  async sendOwnerFile(input: Parameters<NonNullable<Channel['sendOwnerFile']>>[0]): Promise<{ messageId: string }> {
    return await this.#owner.sendFile(input);
  }

  /** Launches DM discovery in the background (non-overlapping) on every (re)connect so live events never stall. */
  #startDmScan(signal: AbortSignal, onDiscovered: () => void): void {
    if (this.#o.dms?.enabled() !== true || this.#dmScanInFlight || this.#ownerUnknown) return;
    this.#dmScanInFlight = true;
    void this.#findActiveDms(signal, onDiscovered).finally(() => {
      this.#dmScanInFlight = false;
    });
  }

  /**
   * With every DM watched: the DMs that had messages within the last day are
   * taken up when connecting, so what came while Jarvis was away is read.
   */
  async #findActiveDms(signal: AbortSignal, onDiscovered: () => void): Promise<void> {
    if (this.#o.dms?.enabled() !== true) return;
    const since = tsOf(this.#o.now() - catchUpMs);
    let probed = 0;
    try {
      for await (const item of this.#o.api.paginate('users.conversations', { types: 'im', exclude_archived: true, limit: 200 }, 'channels', signal)) {
        if (signal.aborted) return;
        const dm = item as { id?: unknown; user?: unknown };
        if (typeof dm.id !== 'string' || this.#isOwnerChat(dm.id) || this.#o.watched().includes(dm.id)) continue;
        if ((probed += 1) > maxDmProbes) break;
        try {
          const recent = await this.#o.api.call('conversations.history', { channel: dm.id, oldest: since, limit: 1 }, signal);
          if (Array.isArray(recent.messages) && recent.messages.length > 0 && await this.#takeUpDm(dm.id, typeof dm.user === 'string' ? dm.user : null, signal)) {
            onDiscovered();
          }
        } catch (error) {
          // Slack refusing one DM (say, with someone who left) must not keep the others from being read.
          if (!(error instanceof SlackApiError)) throw error;
          this.#o.warn?.('slack.dm_skipped', { channel: dm.id, error: error.code });
        }
      }
    } catch (error) {
      if (!signal.aborted) this.#o.warn?.('slack.dm_scan_failed', { error: String(error) });
    }
  }

  /** Registers a DM under the name of the person on the other side; false when DMs are not all watched (or it is excluded). */
  async #takeUpDm(conversationId: string, user: string | null, signal: AbortSignal): Promise<boolean> {
    const dms = this.#o.dms;
    if (dms?.enabled() !== true || this.#ownerUnknown || this.#isOwnerChat(conversationId)) return false;
    let other = user;
    if (other === null) {
      try {
        const info = await this.#o.api.call('conversations.info', { channel: conversationId }, signal);
        const found = (info.channel as { user?: unknown } | undefined)?.user;
        other = typeof found === 'string' ? found : null;
      } catch (error) {
        this.#o.warn?.('slack.dm_lookup_failed', { error: String(error) });
      }
    }
    if (other !== null) await this.#learnNames({ user: other }, signal);
    return dms.discover(conversationId, (other === null ? undefined : this.#names.get(other)) ?? 'Slack 私聊');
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
