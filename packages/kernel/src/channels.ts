import type { ChatPlatform } from './threads.ts';
import { DeliveryRejectedError } from './types.ts';
import type { Channel, ChannelEvent, Message, OwnerCard } from './types.ts';

export interface RoutedChannelOptions {
  /** Lark: also the owner's control surface (cards, the bot chat, login). */
  lark: Channel;
  /** The other chat platforms, read and answered like Lark but never a source of owner instructions. */
  others?: Partial<Record<Exclude<ChatPlatform, 'lark'>, Channel>>;
  /** The platform a conversation lives on. */
  platformOf(conversationId: string): ChatPlatform;
  /** The platform a message lives on (reactions and images name only the message). */
  platformOfMessage(messageId: string): ChatPlatform;
  /** The owner's IDs on other platforms → the one ID the kernel knows the owner by. */
  ownerAliases?: ReadonlyMap<string, string>;
  /** Called when a secondary platform's event stream or search fails, instead of taking down Lark. */
  onError?: (platform: ChatPlatform, error: unknown) => void;
}

/**
 * One channel over several chat platforms (design: DESIGN-SLACK.md 5.1).
 * Conversations and messages go to the platform they live on; everything
 * owner-facing — cards, answers in the bot chat, login, owner messages, card
 * actions and reactions on cards — is Lark's alone, so the owner's
 * instruction sources stay as R2 lists them. The owner's IDs on other
 * platforms are mapped to the kernel's owner ID on the way in, so "is this
 * the owner" needs no change anywhere else.
 */
export class RoutedChannel implements Channel {
  readonly #o: RoutedChannelOptions;

  constructor(options: RoutedChannelOptions) {
    this.#o = options;
  }

  get userLogin(): Channel['userLogin'] {
    return this.#o.lark.userLogin;
  }

  async *events(signal: AbortSignal): AsyncIterable<ChannelEvent> {
    const sources: [ChatPlatform, AsyncIterator<ChannelEvent>][] = [
      ['lark', this.#o.lark.events(signal)[Symbol.asyncIterator]()],
      ...Object.entries(this.#o.others ?? {}).flatMap(([platform, channel]) =>
        channel === undefined ? [] : [[platform as ChatPlatform, channel.events(signal)[Symbol.asyncIterator]()] as [ChatPlatform, AsyncIterator<ChannelEvent>]]),
    ];
    type Step =
      | { index: number; ok: true; result: IteratorResult<ChannelEvent> }
      | { index: number; ok: false; error: unknown };
    const pending = new Map<number, Promise<Step>>();
    const pull = (index: number) => {
      const source = sources[index];
      if (source === undefined) return;
      pending.set(index, source[1].next().then(
        (result): Step => ({ index, ok: true, result }),
        (error: unknown): Step => ({ index, ok: false, error }),
      ));
    };
    sources.forEach((_, index) => pull(index));
    try {
      while (pending.size > 0) {
        const step = await Promise.race(pending.values());
        const platform = sources[step.index]?.[0] ?? 'lark';
        if (!step.ok) {
          pending.delete(step.index);
          this.#o.onError?.(platform, step.error);
          // A secondary platform failure must never take down Lark or the whole process.
          if (platform === 'lark') throw step.error;
          continue;
        }
        if (step.result.done === true) {
          pending.delete(step.index);
          continue;
        }
        pull(step.index);
        const event = this.#accept(platform, step.result.value);
        if (event !== null) yield event;
      }
    } finally {
      for (const [, iterator] of sources) void iterator.return?.().catch(() => undefined);
    }
  }

  async reply(input: Parameters<Channel['reply']>[0]): Promise<{ messageId: string }> {
    return await this.#at(this.#o.platformOf(input.conversationId)).reply(input);
  }

  async sendFile(input: Parameters<NonNullable<Channel['sendFile']>>[0]): Promise<{ messageId: string }> {
    const channel = this.#at(this.#o.platformOf(input.conversationId));
    if (channel.sendFile === undefined) throw new DeliveryRejectedError('this platform cannot send files');
    return await channel.sendFile(input);
  }

  async sendOwnerFile(input: Parameters<NonNullable<Channel['sendOwnerFile']>>[0]): Promise<{ messageId: string }> {
    if (this.#o.lark.sendOwnerFile === undefined) throw new DeliveryRejectedError('Lark cannot send files');
    return await this.#o.lark.sendOwnerFile(input);
  }

  async addReaction(input: Parameters<Channel['addReaction']>[0]): Promise<{ reactionId: string }> {
    const channel = input.asBot === true ? this.#o.lark : this.#at(this.#o.platformOfMessage(input.messageId));
    return await channel.addReaction(input);
  }

  async removeReaction(input: Parameters<Channel['removeReaction']>[0]): Promise<void> {
    const channel = input.asBot === true ? this.#o.lark : this.#at(this.#o.platformOfMessage(input.messageId));
    await channel.removeReaction(input);
  }

  async replyToOwner(input: Parameters<Channel['replyToOwner']>[0]): Promise<{ messageId: string }> {
    return await this.#o.lark.replyToOwner(input);
  }

  async sendOwnerCard(input: { card: OwnerCard; idempotencyKey: string; signal: AbortSignal }): Promise<{ messageId: string }> {
    return await this.#o.lark.sendOwnerCard(input);
  }

  async updateOwnerCard(input: { messageId: string; card: OwnerCard; signal: AbortSignal }): Promise<void> {
    await this.#o.lark.updateOwnerCard(input);
  }

  async history(input: Parameters<Channel['history']>[0]): Promise<Message[]> {
    const messages = await this.#at(this.#o.platformOf(input.conversationId)).history(input);
    return messages.map((message) => this.#asOwner(message));
  }

  async downloadImage(input: { messageId: string; imageKey: string; signal: AbortSignal }): Promise<{ mimeType: string; data: string }> {
    const channel = this.#at(this.#o.platformOfMessage(input.messageId));
    if (channel.downloadImage === undefined) throw new Error('this platform cannot download images');
    return await channel.downloadImage(input);
  }

  async searchGroups(input: { query: string; platform?: ChatPlatform; signal: AbortSignal }): Promise<{ id: string; name: string; platform: ChatPlatform }[]> {
    if (input.platform !== undefined) {
      const platform = input.platform;
      const channel = this.#at(platform);
      if (channel.searchGroups === undefined) return [];
      return (await channel.searchGroups(input)).map((group) => ({ id: group.id, name: group.name, platform }));
    }
    const channels: [ChatPlatform, Channel][] = [
      ['lark', this.#o.lark],
      ...Object.entries(this.#o.others ?? {}).flatMap(([platform, channel]) => (channel === undefined ? [] : [[platform as ChatPlatform, channel] as [ChatPlatform, Channel]])),
    ];
    // Each result says which platform it is on, so watching it writes the right one.
    // Partial platform errors do not discard results from healthy platforms.
    const settled = await Promise.allSettled(channels.map(async ([platform, channel]) =>
      (channel.searchGroups === undefined ? [] : (await channel.searchGroups(input)).map((group) => ({ id: group.id, name: group.name, platform })))));
    const results: { id: string; name: string; platform: ChatPlatform }[] = [];
    let firstError: unknown;
    let succeeded = 0;
    settled.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        succeeded += 1;
        results.push(...outcome.value);
      } else {
        this.#o.onError?.(channels[index]?.[0] ?? 'lark', outcome.reason);
        firstError ??= outcome.reason;
      }
    });
    if (succeeded === 0 && firstError !== undefined) throw firstError;
    return results;
  }

  /** The channel for a platform; a platform not set up falls back to nothing being sent (an error, not Lark). */
  #at(platform: ChatPlatform): Channel {
    if (platform === 'lark') return this.#o.lark;
    const channel = this.#o.others?.[platform];
    if (channel === undefined) throw new Error(`${platform} is not set up`);
    return channel;
  }

  /** What the kernel gets from a platform: owner-facing events only from Lark, the owner known by one ID. */
  #accept(platform: ChatPlatform, event: ChannelEvent): ChannelEvent | null {
    if (platform !== 'lark' && event.type !== 'message') return null;
    if (event.type === 'message' || event.type === 'owner_message') return { ...event, message: this.#asOwner(event.message) };
    return event;
  }

  #asOwner(message: Message): Message {
    const aliases = this.#o.ownerAliases;
    if (aliases === undefined || aliases.size === 0) return message;
    const sender = aliases.get(message.senderId);
    const mentions = message.mentions.map((mention) => {
      const id = aliases.get(mention.id);
      return id === undefined ? mention : { ...mention, id };
    });
    return { ...message, ...(sender === undefined ? {} : { senderId: sender }), mentions };
  }
}
