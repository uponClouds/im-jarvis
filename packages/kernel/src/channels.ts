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
    const pending = new Map<number, Promise<{ index: number; result: IteratorResult<ChannelEvent> }>>();
    const pull = (index: number) => {
      const source = sources[index];
      if (source !== undefined) pending.set(index, source[1].next().then((result) => ({ index, result })));
    };
    sources.forEach((_, index) => pull(index));
    while (pending.size > 0) {
      const { index, result } = await Promise.race(pending.values());
      if (result.done === true) {
        pending.delete(index);
        continue;
      }
      pull(index);
      const event = this.#accept(sources[index]?.[0] ?? 'lark', result.value);
      if (event !== null) yield event;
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
    return await this.#at(this.#o.platformOfMessage(input.messageId)).addReaction(input);
  }

  async removeReaction(input: Parameters<Channel['removeReaction']>[0]): Promise<void> {
    await this.#at(this.#o.platformOfMessage(input.messageId)).removeReaction(input);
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

  async searchGroups(input: { query: string; signal: AbortSignal }): Promise<{ id: string; name: string; platform: ChatPlatform }[]> {
    const channels: [ChatPlatform, Channel][] = [
      ['lark', this.#o.lark],
      ...Object.entries(this.#o.others ?? {}).flatMap(([platform, channel]) => (channel === undefined ? [] : [[platform as ChatPlatform, channel] as [ChatPlatform, Channel]])),
    ];
    // Each result says which platform it is on, so watching it writes the right one.
    const found = await Promise.all(channels.map(async ([platform, channel]) =>
      (channel.searchGroups === undefined ? [] : (await channel.searchGroups(input)).map((group) => ({ id: group.id, name: group.name, platform })))));
    return found.flat();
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
