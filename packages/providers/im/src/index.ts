import type { Capability, ConversationKind, Message } from '@im-jarvis/kernel';
import { Type } from 'typebox';

export type HistorySource = (conversationId: string, sinceMs: number, limit: number) => Message[];

const historyParameters = Type.Object(
  {
    days: Type.Integer({ minimum: 1, maximum: 7, description: '向前读取的天数（1–7）' }),
    limit: Type.Integer({ minimum: 1, maximum: 100, description: '最多返回的消息条数（1–100）' }),
  },
  { additionalProperties: false },
);

function toEntries(messages: readonly Message[], ownerId: string, maxChars: number) {
  return messages
    .filter((message) => !message.recalled && message.text !== null)
    .map((message) => ({
      sender: message.senderName ?? '未知成员',
      role: message.senderId === ownerId ? 'owner' : message.senderIsBot ? 'bot' : 'member',
      at: new Date(message.createdAt).toISOString(),
      text: [...(message.text ?? '')].slice(0, maxChars).join(''),
    }));
}

/** A watched conversation as owner-task capabilities see it; the ID never leaves the provider. */
export interface ConversationEntry {
  id: string;
  name: string;
  kind: ConversationKind;
}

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
    const all = options.conversations();
    const wanted = query.trim().toLocaleLowerCase();
    const exact = all.filter((entry) => entry.name.toLocaleLowerCase() === wanted);
    const matches = exact.length > 0 ? exact : all.filter((entry) => entry.name.toLocaleLowerCase().includes(wanted));
    const names = (entries: ConversationEntry[]) => entries.map((entry) => entry.name).join('、');
    if (matches.length === 1 && matches[0] !== undefined) return matches[0];
    if (matches.length === 0) throw new Error(`找不到会话「${query}」，可用的有：${names(all) || '（无）'}`);
    throw new Error(`有多个会话匹配「${query}」：${names(matches)}，请写得更具体`);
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
