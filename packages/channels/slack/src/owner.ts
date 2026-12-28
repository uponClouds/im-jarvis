import { OwnerCardExpiredError } from '@im-jarvis/kernel';
import type { OwnerCard } from '@im-jarvis/kernel';
import { SlackApiError } from './api.ts';
import { cardText, markdownBlocks, renderOwnerCard } from './blocks.ts';
import type { SlackCalls } from './channel.ts';
import { slackEmoji } from './emoji.ts';
import { escapeSlack } from './mrkdwn.ts';
import { messageIdOf } from './normalize.ts';

export interface SlackOwnerChatOptions {
  /** The Web API with the bot token: everything here is sent and read as the bot. */
  api: SlackCalls;
  /** The owner's Slack member ID. */
  ownerId: string;
  /** Remembers the chat's ID and what was sent under which key. */
  state: { get(key: string): string | null; set(key: string, value: string): void };
  warn?: (event: string, data: Record<string, unknown>) => void;
}

const chatKey = 'slack.owner_chat';
const sentKey = 'slack.owner_sent';
/** Keys remembered, so a retry (also after a restart) does not send a second copy. */
const maxSent = 200;
/** Slack's answers that mean this message can never be edited again. */
const goneCodes = new Set(['message_not_found', 'cant_update_message', 'edit_window_closed', 'channel_not_found']);

/**
 * The owner's private chat with the bot on Slack: the owner's control surface
 * when `control.platform` is `slack` (DESIGN-SLACK.md 9).
 */
export class SlackOwnerChat {
  readonly #o: SlackOwnerChatOptions;
  #opened: string | null = null;

  constructor(options: SlackOwnerChatOptions) {
    this.#o = options;
  }

  /** Reads as the bot, which sees this chat and no other. */
  get api(): SlackCalls {
    return this.#o.api;
  }

  /** The chat's ID as far as known, without asking Slack. */
  get known(): string | null {
    return this.#opened ?? this.#o.state.get(chatKey);
  }

  async open(signal: AbortSignal): Promise<string> {
    if (this.#opened !== null) return this.#opened;
    const data = await this.#o.api.call('conversations.open', { users: this.#o.ownerId }, signal);
    const id = (data.channel as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string') throw new Error('slack conversations.open: no channel');
    this.#o.state.set(chatKey, id);
    this.#opened = id;
    return id;
  }

  /**
   * Whether a message in this chat may be passed on. The bot's own are kept as
   * history. The owner's count only as typed by hand in a Slack client (R2):
   * other programs hold tokens that post in the owner's name, and such
   * messages carry an app or bot ID and no client message ID. An edited one is
   * refused too, as an edit does not say who made it.
   */
  accepts(raw: Record<string, unknown>): boolean {
    if (raw.subtype === 'message_changed') return false;
    if (raw.subtype === 'message_deleted') return (raw.previous_message as { user?: unknown } | undefined)?.user === this.#o.ownerId;
    if (raw.user !== this.#o.ownerId) return typeof raw.bot_id === 'string';
    const reason = raw.bot_id !== undefined || raw.app_id !== undefined || raw.bot_profile !== undefined ? 'sent_by_app'
      : typeof raw.client_msg_id !== 'string' ? 'no_client_id'
        : raw.edited !== undefined ? 'edited'
          : null;
    if (reason !== null) this.#o.warn?.('slack.owner_message_unverified', { reason });
    return reason === null;
  }

  async sendCard(input: { card: OwnerCard; idempotencyKey: string; signal: AbortSignal }): Promise<{ messageId: string }> {
    return await this.#post(input.idempotencyKey, { blocks: JSON.stringify(renderOwnerCard(input.card)), text: cardText(input.card) }, input.signal);
  }

  async updateCard(input: { messageId: string; card: OwnerCard; signal: AbortSignal }): Promise<void> {
    const target = messageIdOf(input.messageId);
    if (target === null) throw new OwnerCardExpiredError('not a Slack message');
    try {
      await this.#o.api.call('chat.update', {
        channel: target.channel,
        ts: target.ts,
        blocks: JSON.stringify(renderOwnerCard(input.card)),
        text: cardText(input.card),
      }, input.signal);
    } catch (error) {
      if (error instanceof SlackApiError && goneCodes.has(error.code)) throw new OwnerCardExpiredError(error.message);
      throw error;
    }
  }

  /** An answer to the owner: in the thread they wrote in, else on the main timeline. */
  async reply(input: { text: string; replyToMessageId: string; threadTs: string | null; idempotencyKey: string; signal: AbortSignal }): Promise<{ messageId: string }> {
    const blocks = markdownBlocks(input.text);
    if (blocks.length > 50) throw new Error('the answer is too long for Slack');
    return await this.#post(input.idempotencyKey, {
      blocks: JSON.stringify(blocks),
      text: escapeSlack([...input.text].slice(0, 3_000).join('')),
      ...(input.threadTs === null || messageIdOf(input.replyToMessageId) === null ? {} : { thread_ts: input.threadTs }),
    }, input.signal);
  }

  async sendFile(input: { name: string; data: Buffer; idempotencyKey: string; signal: AbortSignal }): Promise<{ messageId: string }> {
    const saved = this.#sent().find(([key]) => key === input.idempotencyKey);
    if (saved !== undefined) return { messageId: saved[1] };
    const channel = await this.open(input.signal);
    const slot = await this.#o.api.call('files.getUploadURLExternal', { filename: input.name, length: input.data.length }, input.signal);
    if (typeof slot.upload_url !== 'string' || typeof slot.file_id !== 'string') throw new Error('slack gave no upload URL');
    await this.#o.api.upload(slot.upload_url, input.data, input.signal);
    await this.#o.api.call('files.completeUploadExternal', { files: JSON.stringify([{ id: slot.file_id, title: input.name }]), channel_id: channel }, input.signal);
    return this.#remember(input.idempotencyKey, `${channel}/file/${slot.file_id}`);
  }

  async react(input: { messageId: string; emoji: string; signal: AbortSignal }): Promise<{ reactionId: string }> {
    const name = slackEmoji(input.emoji);
    await this.#reaction('reactions.add', input.messageId, name, input.signal);
    return { reactionId: name };
  }

  async unreact(input: { messageId: string; reactionId: string; signal: AbortSignal }): Promise<void> {
    await this.#reaction('reactions.remove', input.messageId, input.reactionId, input.signal);
  }

  /** A word only the owner sees, gone on reload: the submit button was pressed with nothing typed. */
  async askForText(channel: string, signal: AbortSignal): Promise<void> {
    await this.#o.api.call('chat.postEphemeral', { channel, user: this.#o.ownerId, text: '先在卡片的输入框里写上内容，再点这个按钮。' }, signal);
  }

  async #reaction(method: 'reactions.add' | 'reactions.remove', messageId: string, name: string, signal: AbortSignal): Promise<void> {
    const target = messageIdOf(messageId);
    if (target === null) throw new Error('not a Slack message');
    await this.#o.api.call(method, { channel: target.channel, timestamp: target.ts, name }, signal);
  }

  async #post(key: string, message: Record<string, string>, signal: AbortSignal): Promise<{ messageId: string }> {
    const saved = this.#sent().find(([sent]) => sent === key);
    if (saved !== undefined) return { messageId: saved[1] };
    const channel = await this.open(signal);
    const data = await this.#o.api.call('chat.postMessage', { channel, ...message, unfurl_links: false, unfurl_media: false }, signal);
    if (typeof data.ts !== 'string') throw new Error('slack chat.postMessage: no ts');
    return this.#remember(key, `${channel}/${data.ts}`);
  }

  #sent(): [key: string, messageId: string][] {
    const saved = this.#o.state.get(sentKey);
    return saved === null || saved === '' ? [] : JSON.parse(saved) as [string, string][];
  }

  #remember(key: string, messageId: string): { messageId: string } {
    this.#o.state.set(sentKey, JSON.stringify([...this.#sent(), [key, messageId]].slice(-maxSent)));
    return { messageId };
  }
}
