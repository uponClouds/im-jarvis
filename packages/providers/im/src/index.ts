import { createHash } from 'node:crypto';
import { findConversation } from '@im-jarvis/kernel';
import type { Capability, Message, NamedConversation } from '@im-jarvis/kernel';
import { Type } from 'typebox';

export type HistorySource = (conversationId: string, sinceMs: number, limit: number) => Message[];

const historyParameters = Type.Object(
  {
    days: Type.Integer({ minimum: 1, maximum: 7, description: '向前读取的天数（1–7）' }),
    limit: Type.Integer({ minimum: 1, maximum: 100, description: '最多返回的消息条数（1–100）' }),
  },
  { additionalProperties: false },
);

/** A stable reference to one image of a message; the platform keys never leave the provider. */
export function imageRef(messageId: string, imageKey: string): string {
  return `img-${createHash('sha256').update(`${messageId}\u0000${imageKey}`).digest('hex').slice(0, 10)}`;
}

function toEntries(messages: readonly Message[], ownerId: string, maxChars: number) {
  return messages
    .filter((message) => !message.recalled && message.text !== null)
    .map((message) => ({
      sender: message.senderName ?? '未知成员',
      role: message.senderId === ownerId ? 'owner' : message.senderIsBot ? 'bot' : 'member',
      at: new Date(message.createdAt).toISOString(),
      text: [...(message.text ?? '')].slice(0, maxChars).join(''),
      ...((message.images ?? []).length === 0 ? {} : { images: (message.images ?? []).map((key) => imageRef(message.id, key)) }),
    }));
}

/** A watched conversation as owner-task capabilities see it; the ID never leaves the provider. */
export type ConversationEntry = NamedConversation;

const noParameters = Type.Object({}, { additionalProperties: false });

/** `im.conversations.list`: the watched conversations, by name. Owner tasks only. */
export function imConversationsCapability(options: { conversations: () => ConversationEntry[] }): Capability<typeof noParameters> {
  return {
    name: 'im.conversations.list',
    description: '列出 Jarvis 监听的全部会话（名称与类型）。',
    parameters: noParameters,
    risk: () => 0,
    targets: () => ['conversations'],
    async execute() {
      return options.conversations().map((entry) => ({ name: entry.name, kind: entry.kind }));
    },
  };
}

const conversationReadParameters = Type.Object(
  {
    conversation: Type.String({ minLength: 1, maxLength: 100, description: '会话名称；可写名称中能唯一确定会话的一部分' }),
    days: Type.Integer({ minimum: 1, maximum: 7, description: '向前读取的天数（1–7）' }),
    limit: Type.Integer({ minimum: 1, maximum: 100, description: '最多返回的消息条数（1–100）' }),
  },
  { additionalProperties: false },
);

/**
 * `im.conversation.read`: recent messages of any watched conversation, picked
 * by name. Owner tasks only: what it returns is for the owner's eyes.
 */
export function imConversationReadCapability(options: {
  conversations: () => ConversationEntry[];
  source: HistorySource;
  ownerId: string;
  now: () => number;
  maxCharsPerMessage?: number;
}): Capability<typeof conversationReadParameters> {
  const maxChars = options.maxCharsPerMessage ?? 1_000;
  const resolve = (query: string): ConversationEntry => {
    const found = findConversation(options.conversations(), query);
    if (!found.ok) throw new Error(found.reason);
    return found.entry;
  };
  return {
    name: 'im.conversation.read',
    description: '按会话名称读取任一监听会话最近的聊天记录（只读）。',
    parameters: conversationReadParameters,
    risk: () => 0,
    targets: (args) => [`conversation:${args.conversation}`],
    async execute(args) {
      const entry = resolve(args.conversation);
      const since = options.now() - args.days * 86_400_000;
      return toEntries(options.source(entry.id, since, args.limit), options.ownerId, maxChars);
    },
  };
}

/**
 * `im.history.read`: older messages of the task's own conversation. There is
 * no conversation argument, so the brain cannot read other chats.
 */
export function imHistoryCapability(options: {
  source: HistorySource;
  ownerId: string;
  now: () => number;
  maxCharsPerMessage?: number;
}): Capability<typeof historyParameters> {
  const maxChars = options.maxCharsPerMessage ?? 1_000;
  return {
    name: 'im.history.read',
    description: '读取当前会话更早的聊天记录（只读，仅限当前会话）。上下文不足时使用。',
    parameters: historyParameters,
    risk: () => 0,
    targets: (_args, ctx) => [`conversation:${ctx.conversationId}`],
    async execute(args, ctx) {
      const since = options.now() - args.days * 86_400_000;
      return toEntries(options.source(ctx.conversationId, since, args.limit), options.ownerId, maxChars);
    },
  };
}

/**
 * `im.granted.read`: a conversation the owner allowed this task to read on a
 * card (`ctx.readable`), picked by name. Granted to a colleague task only after
 * that approval; any other conversation is refused without naming the rest.
 */
export function imGrantedReadCapability(options: {
  conversations: () => ConversationEntry[];
  source: HistorySource;
  ownerId: string;
  now: () => number;
  maxCharsPerMessage?: number;
}): Capability<typeof conversationReadParameters> {
  const maxChars = options.maxCharsPerMessage ?? 1_000;
  return {
    name: 'im.granted.read',
    description: '读取主人已允许这件事读取的会话（见 <readable>）最近的聊天记录（只读）。',
    parameters: conversationReadParameters,
    risk: () => 0,
    targets: (args) => [`conversation:${args.conversation}`],
    async execute(args, ctx) {
      const allowed = new Set(ctx.readable ?? []);
      const found = findConversation(options.conversations().filter((entry) => allowed.has(entry.id)), args.conversation);
      if (!found.ok) throw new Error(`主人没有允许这件事读取「${args.conversation.trim()}」`);
      const since = options.now() - args.days * 86_400_000;
      return toEntries(options.source(found.entry.id, since, args.limit), options.ownerId, maxChars);
    },
  };
}

const conversationImageParameters = Type.Object({
  conversation: Type.String({ minLength: 1, maxLength: 100, description: '会话名称（可写能唯一确定的一部分）' }),
  image: Type.String({ minLength: 4, maxLength: 20, description: 'im_conversation_read 结果里 images 中的一个引用，例如 img-1a2b3c4d5e' }),
  days: Type.Integer({ minimum: 1, maximum: 30, default: 7, description: '在最近几天的消息里找这张图' }),
}, { additionalProperties: false });

/**
 * `im.conversation.image`: one image of a watched conversation, for the brain
 * to look at (owner tasks only, like `im.conversation.read`). The result's
 * `$image` is handed to the model as an image, not as text.
 */
export function imConversationImageCapability(options: {
  conversations: () => ConversationEntry[];
  source: HistorySource;
  now: () => number;
  download: (input: { messageId: string; imageKey: string; signal: AbortSignal }) => Promise<{ mimeType: string; data: string }>;
}): Capability<typeof conversationImageParameters> {
  return {
    name: 'im.conversation.image',
    description: '查看某个监听会话里的一张图片（先用 im_conversation_read 拿到 images 里的引用）。只读。',
    parameters: conversationImageParameters,
    risk: () => 0,
    targets: (args) => [`conversation:${args.conversation}`],
    async execute(args, ctx) {
      const found = findConversation(options.conversations(), args.conversation);
      if (!found.ok) throw new Error(found.reason);
      const since = options.now() - args.days * 86_400_000;
      for (const message of options.source(found.entry.id, since, 500)) {
        if (message.recalled) continue;
        const imageKey = (message.images ?? []).find((key) => imageRef(message.id, key) === args.image);
        if (imageKey === undefined) continue;
        const image = await options.download({ messageId: message.id, imageKey, signal: ctx.signal });
        return { $image: image, from: message.senderName ?? '未知成员' };
      }
      throw new Error(`找不到图片 ${args.image}：请先用 im_conversation_read 读取，再用结果里的引用`);
    },
  };
}
