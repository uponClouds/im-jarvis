import type { ChatPlatform } from './threads.ts';
import { DeliveryRejectedError } from './types.ts';
import type { Channel, ChannelEvent, Message, OwnerCard } from './types.ts';

export interface RoutedChannelOptions {
  /** Lark; absent when it is switched off. */
  lark?: Channel;
  /** The other chat platforms, read and answered like Lark. */
  others?: Partial<Record<Exclude<ChatPlatform, 'lark'>, Channel>>;
  /** Where the owner's controls are (cards, the bot chat): the only source of owner instructions among the platforms. Default Lark. */
  control?: ChatPlatform;
  /** The platform a conversation lives on. */
  platformOf(conversationId: string): ChatPlatform;
  /** The platform a message lives on (reactions and images name only the message). */
  platformOfMessage(messageId: string): ChatPlatform;
  /** The owner's IDs on other platforms → the one ID the kernel knows the owner by. */
  ownerAliases?: ReadonlyMap<string, string>;
  /** Called when a platform's event stream or search fails; only the control platform's stream takes the process down. */
  onError?: (platform: ChatPlatform, error: unknown) => void;
}

/**
 * One channel over several chat platforms (design: DESIGN-SLACK.md 5.1, 9).
 * Conversations and messages go to the platform they live on; everything
 * owner-facing — cards, answers in the bot chat, owner messages, card actions
 * and reactions on cards — belongs to the one control platform, and the same
 * events from any other are dropped, so the owner's instruction sources stay
 * as R2 lists them. The owner's IDs on other platforms are mapped to the
 * kernel's owner ID on the way in, so "is this the owner" needs no change
 * anywhere else.
 */
export class RoutedChannel implements Channel {
  readonly #o: RoutedChannelOptions;

  constructor(options: RoutedChannelOptions) {
    this.#o = options;
  }

  get userLogin(): Channel['userLogin'] {
    return this.#o.lark?.userLogin;
  }

  async *events(signal: AbortSignal): AsyncIterable<ChannelEvent> {
    const sources = this.#channels().map(([platform, channel]) => [platform, channel.events(signal)[Symbol.asyncIterator]()] as const);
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
        const platform = sources[step.index]?.[0] ?? this.#control;
        if (!step.ok) {
          pending.delete(step.index);
          this.#o.onError?.(platform, step.error);
          // Without the owner's controls Jarvis must not go on; any other platform's failure leaves the rest running.
          if (platform === this.#control) throw step.error;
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
    const channel = this.#at(this.#control);
    if (channel.sendOwnerFile === undefined) throw new DeliveryRejectedError('the control platform cannot send files');
    return await channel.sendOwnerFile(input);
  }

  async addReaction(input: Parameters<Channel['addReaction']>[0]): Promise<{ reactionId: string }> {
    return await this.#at(input.asBot === true ? this.#control : this.#o.platformOfMessage(input.messageId)).addReaction(input);
  }

  async removeReaction(input: Parameters<Channel['removeReaction']>[0]): Promise<void> {
    await this.#at(input.asBot === true ? this.#control : this.#o.platformOfMessage(input.messageId)).removeReaction(input);
  }

  async ownerChat(signal: AbortSignal): Promise<string | null> {
    return await this.#at(this.#control).ownerChat?.(signal) ?? null;
  }

  async replyToOwner(input: Parameters<Channel['replyToOwner']>[0]): Promise<{ messageId: string }> {
    return await this.#at(this.#control).replyToOwner(input);
  }

  async sendOwnerCard(input: { card: OwnerCard; idempotencyKey: string; signal: AbortSignal }): Promise<{ messageId: string }> {
    return await this.#at(this.#control).sendOwnerCard(input);
  }

  async updateOwnerCard(input: { messageId: string; card: OwnerCard; signal: AbortSignal }): Promise<void> {
    await this.#at(this.#control).updateOwnerCard(input);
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
    const channels = this.#channels();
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

  get #control(): ChatPlatform {
    return this.#o.control ?? 'lark';
  }

  #channels(): [ChatPlatform, Channel][] {
    return Object.entries({ lark: this.#o.lark, ...this.#o.others })
      .flatMap(([platform, channel]) => (channel === undefined ? [] : [[platform as ChatPlatform, channel] as [ChatPlatform, Channel]]));
  }

  /** The channel for a platform; a platform not set up means nothing is sent (an error, never another platform). */
  #at(platform: ChatPlatform): Channel {
    const channel = platform === 'lark' ? this.#o.lark : this.#o.others?.[platform];
    if (channel === undefined) throw new Error(`${platform} is not set up`);
    return channel;
  }

  /** What the kernel gets from a platform: owner-facing events only from the control platform, the owner known by one ID. */
  #accept(platform: ChatPlatform, event: ChannelEvent): ChannelEvent | null {
    if (platform !== this.#control && event.type !== 'message') return null;
    if (event.type === 'message' || event.type === 'owner_message') return { ...event, message: this.#asOwner(event.message) };
    if (event.type === 'card_action') return { ...event, action: { ...event.action, operatorId: this.#ownerId(event.action.operatorId) } };
    return { ...event, reaction: { ...event.reaction, operatorId: this.#ownerId(event.reaction.operatorId) } };
  }

  #ownerId(id: string): string {
    return this.#o.ownerAliases?.get(id) ?? id;
  }

  #asOwner(message: Message): Message {
    const aliases = this.#o.ownerAliases;
    if (aliases === undefined || aliases.size === 0) return message;
    return {
      ...message,
      senderId: this.#ownerId(message.senderId),
      mentions: message.mentions.map((mention) => ({ ...mention, id: this.#ownerId(mention.id) })),
    };
  }
}
