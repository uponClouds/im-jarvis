import type { CapabilityHub, Channel, ChannelEvent, Message, OwnerCard, UserLogin } from './types.ts';
import type { LearnedPlaybook, PlaybookEdit, PlaybookNote } from './playbook.ts';

/** Synthetic message factory for tests. */
export function makeMessage(overrides: Partial<Message> & Pick<Message, 'id'>): Message {
  return {
    conversationId: 'oc_test_dm',
    senderId: 'ou_test_colleague',
    senderName: '同事甲',
    senderIsBot: false,
    text: '你好',
    mentions: [],
    parentId: null,
    rootId: null,
    threadId: null,
    createdAt: 1_000,
    recalled: false,
    ...overrides,
  };
}


export interface SentReply {
  conversationId: string;
  text: string;
  replyToMessageId?: string;
  inThread?: boolean;
  mentions?: string[];
  idempotencyKey: string;
}

/** In-memory channel that records everything Jarvis sends. */
/** Lark (lark-cli) refuses idempotency keys longer than this; the fake enforces it so tests catch it. */
export const maxIdempotencyKeyLength = 50;

function checkKey(key: string): void {
  if (key.length > maxIdempotencyKeyLength) throw new Error(`idempotency key exceeds ${maxIdempotencyKeyLength} characters (got ${key.length})`);
}

export class FakeChannel implements Channel {
  readonly replies: SentReply[] = [];
  readonly cards: { messageId: string; card: OwnerCard }[] = [];
  readonly updates: { messageId: string; card: OwnerCard }[] = [];
  readonly ownerReplies: { text: string; replyToMessageId: string; idempotencyKey: string }[] = [];
  readonly reactions: { op: 'add' | 'remove'; messageId: string; emoji?: string; reactionId?: string; asBot?: boolean }[] = [];
  historyMessages: Message[] = [];
  replyError: Error | null = null;
  userLogin?: UserLogin;
  #counter = 0;

  async *events(): AsyncIterable<ChannelEvent> {
    // Tests drive the engine directly.
  }

  async reply(input: { conversationId: string; text: string; replyToMessageId?: string; inThread?: boolean; mentions?: string[]; idempotencyKey: string }) {
    checkKey(input.idempotencyKey);
    if (this.replyError !== null) throw this.replyError;
    this.replies.push({
      conversationId: input.conversationId,
      text: input.text,
      idempotencyKey: input.idempotencyKey,
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
      ...(input.inThread === true ? { inThread: true } : {}),
      ...(input.mentions === undefined || input.mentions.length === 0 ? {} : { mentions: input.mentions }),
    });
    return { messageId: `om_reply_${this.replies.length}` };
  }

  readonly files: { conversationId: string; afterMessageId: string; inThread: boolean; name: string; data: string; idempotencyKey: string }[] = [];
  readonly ownerFiles: { name: string; data: string; idempotencyKey: string }[] = [];
  /** Set to make `sendFile` fail for files of this name. */
  fileErrors = new Map<string, Error>();

  async sendFile(input: { conversationId: string; afterMessageId: string; inThread: boolean; name: string; data: Buffer; idempotencyKey: string }) {
    checkKey(input.idempotencyKey);
    const error = this.fileErrors.get(input.name);
    if (error !== undefined) throw error;
    this.files.push({ conversationId: input.conversationId, afterMessageId: input.afterMessageId, inThread: input.inThread, name: input.name, data: input.data.toString(), idempotencyKey: input.idempotencyKey });
    return { messageId: `om_file_${this.files.length}` };
  }

  async sendOwnerFile(input: { name: string; data: Buffer; idempotencyKey: string }) {
    checkKey(input.idempotencyKey);
    this.ownerFiles.push({ name: input.name, data: input.data.toString(), idempotencyKey: input.idempotencyKey });
    return { messageId: `om_owner_file_${this.ownerFiles.length}` };
  }

  async addReaction(input: { messageId: string; emoji: string; asBot?: boolean }) {
    this.reactions.push({ op: 'add', messageId: input.messageId, emoji: input.emoji, ...(input.asBot === true ? { asBot: true } : {}) });
    return { reactionId: `r_${this.reactions.length}` };
  }

  async removeReaction(input: { messageId: string; reactionId: string; asBot?: boolean }) {
    this.reactions.push({ op: 'remove', messageId: input.messageId, reactionId: input.reactionId, ...(input.asBot === true ? { asBot: true } : {}) });
  }

  async replyToOwner(input: { text: string; replyToMessageId: string; idempotencyKey: string }) {
    checkKey(input.idempotencyKey);
    this.ownerReplies.push({ text: input.text, replyToMessageId: input.replyToMessageId, idempotencyKey: input.idempotencyKey });
    return { messageId: `om_owner_reply_${this.ownerReplies.length}` };
  }

  async sendOwnerCard(input: { card: OwnerCard; idempotencyKey: string }) {
    checkKey(input.idempotencyKey);
    this.#counter += 1;
    const messageId = `om_card_${this.#counter}`;
    this.cards.push({ messageId, card: input.card });
    return { messageId };
  }

  async updateOwnerCard(input: { messageId: string; card: OwnerCard }) {
    this.updates.push({ messageId: input.messageId, card: input.card });
  }

  async history(input: { conversationId: string; sinceMs: number }) {
    return this.historyMessages.filter((m) => m.conversationId === input.conversationId && m.createdAt >= input.sinceMs);
  }

  /** Set in a test to make images downloadable. */
  downloadImage?: (input: { messageId: string; imageKey: string; signal: AbortSignal }) => Promise<{ mimeType: string; data: string }>;

  /** Group chats `searchGroups` can find, by name. */
  groups: { id: string; name: string; platform?: 'lark' | 'slack' }[] = [];

  async searchGroups(input: { query: string; platform?: 'lark' | 'slack' }) {
    const wanted = input.query.trim().toLocaleLowerCase();
    return this.groups.filter((group) =>
      (input.platform === undefined || (group.platform ?? 'lark') === input.platform)
      && (wanted === '' || group.name.toLocaleLowerCase().includes(wanted)));
  }
}

/** A hub that grants nothing. */
export const emptyHub: CapabilityHub = {
  session: () => ({
    capabilities: [],
    invoke: async () => ({ status: 'denied', reason: 'no capabilities' }),
  }),
  executeApproved: async () => ({ status: 'denied', reason: 'no capabilities' }),
};

/**
 * Synthetic secret-shaped strings, assembled at runtime so the source never
 * contains a literal the private-data scanner would (rightly) flag.
 */
export const fakeSecrets = {
  openAiKey: ['sk', 'abcdefghijklmnopqrstuvwx'].join('-'),
  githubToken: ['ghp', 'abcdefghijklmnopqrstuvwx'].join('_'),
};

/** A learned playbook in memory, numbering notes like the file does. */
export class MemoryLearnedPlaybook implements LearnedPlaybook {
  readonly list: PlaybookNote[] = [];

  notes(): PlaybookNote[] {
    return this.list.map((note) => ({ ...note }));
  }

  async apply(edits: readonly PlaybookEdit[]): Promise<PlaybookNote[]> {
    for (const edit of edits) {
      if (edit.id !== null && !this.list.some((note) => note.id === edit.id)) throw new Error(`no note ${edit.id}`);
    }
    for (const edit of edits) {
      const index = this.list.findIndex((note) => note.id === edit.id);
      if (edit.id === null) {
        const next = Math.max(0, ...this.list.map((note) => Number(note.id.slice(1)))) + 1;
        this.list.push({ id: `n${next}`, text: edit.text ?? '' });
      } else if (edit.text === null) this.list.splice(index, 1);
      else this.list[index] = { id: edit.id, text: edit.text };
    }
    return this.notes();
  }
}
