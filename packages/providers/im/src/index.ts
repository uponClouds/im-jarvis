import { createHash } from 'node:crypto';
import { CapabilityUserError, findConversation, redact } from '@im-jarvis/kernel';
import type { Capability, Message, NamedConversation } from '@im-jarvis/kernel';
import { Type } from 'typebox';

export type HistorySource = (conversationId: string, sinceMs: number, limit: number) => Message[];
export type RemoteHistorySource = (input: { conversationId: string; sinceMs: number; signal: AbortSignal }) => Promise<Message[]>;

function formatTime(ms: number, timeZone?: string): string {
  if (timeZone === undefined) return new Date(ms).toISOString();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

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

function toEntries(messages: readonly Message[], ownerId: string, maxChars: number, timeZone?: string) {
  return messages
    .filter((message) => !message.recalled && message.text !== null)
    .map((message) => ({
      sender: message.senderName ?? '未知成员',
      role: message.senderId === ownerId ? 'owner' : message.senderIsBot ? 'bot' : 'member',
      at: formatTime(message.createdAt, timeZone),
      text: [...(message.text ?? '')].slice(0, maxChars).join(''),
      ...((message.images ?? []).length === 0 ? {} : { images: (message.images ?? []).map((key) => imageRef(message.id, key)) }),
    }));
}

/** A watched conversation as owner-task capabilities see it; the ID never leaves the provider. */
export type ConversationEntry = NamedConversation;

const noParameters = Type.Object({}, { additionalProperties: false });

/** `im.conversations.list`: the watched conversations, by name and platform. Owner tasks only. */
export function imConversationsCapability(options: { conversations: () => ConversationEntry[] }): Capability<typeof noParameters> {
  return {
    name: 'im.conversations.list',
    description: '列出 Jarvis 监听的全部会话（名称、类型与所属渠道）。',
    parameters: noParameters,
    readOnly: true,
    risk: () => 0,
    targets: () => ['conversations'],
    async execute() {
      return options.conversations().map((entry) => ({ name: entry.name, kind: entry.kind, platform: entry.platform ?? 'lark' }));
    },
  };
}

const platformParameter = Type.Optional(Type.Union([Type.Literal('lark'), Type.Literal('slack')], {
  description: '限定渠道（lark 飞书 / slack）；跨渠道同名会话或主人指明了渠道时填写',
}));

const conversationReadParameters = Type.Object(
  {
    conversation: Type.String({ minLength: 1, maxLength: 100, description: '会话名称；可写名称中能唯一确定会话的一部分，或带渠道前缀如 Slack · 名称' }),
    platform: platformParameter,
    days: Type.Integer({ minimum: 1, maximum: 30, description: '向前读取的天数（1–30）' }),
    limit: Type.Integer({ minimum: 1, maximum: 100, description: '最多返回的消息条数（1–100）' }),
  },
  { additionalProperties: false },
);

async function readWithFallback(options: {
  conversationId: string;
  sinceMs: number;
  limit: number;
  signal: AbortSignal;
  source: HistorySource;
  remote?: RemoteHistorySource;
  onFetched?: (messages: readonly Message[]) => void;
}): Promise<Message[]> {
  const local = options.source(options.conversationId, options.sinceMs, options.limit);
  const oldestLocal = local.reduce((min, m) => Math.min(min, m.createdAt), Number.POSITIVE_INFINITY);
  const needsRemote = options.remote !== undefined
    && (local.length === 0 || (local.length < options.limit && oldestLocal > options.sinceMs + 3_600_000));
  if (!needsRemote || options.remote === undefined) return local;

  let fetched: Message[];
  try {
    fetched = await options.remote({ conversationId: options.conversationId, sinceMs: options.sinceMs, signal: options.signal });
  } catch (error) {
    if (local.length > 0) return local;
    const reason = [...String(redact(error instanceof Error ? error.message : String(error)))].slice(0, 200).join('');
    throw new CapabilityUserError(`拉取远端聊天记录失败：${reason}`);
  }
  const localIds = new Set(local.map((m) => m.id));
  const fresh = fetched.filter((m) => !localIds.has(m.id));
  if (fresh.length > 0) options.onFetched?.(fresh);
  const merged = new Map<string, Message>();
  for (const m of fetched) merged.set(m.id, m);
  for (const m of local) merged.set(m.id, m);
  return [...merged.values()]
    .filter((m) => m.createdAt >= options.sinceMs)
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(-options.limit);
}

/**
 * `im.conversation.read`: recent messages of any watched conversation, picked
 * by name (and optionally platform). Owner tasks only: what it returns is for the owner's eyes.
 */
export function imConversationReadCapability(options: {
  conversations: () => ConversationEntry[];
  source: HistorySource;
  remote?: RemoteHistorySource;
  onFetched?: (messages: readonly Message[]) => void;
  ownerId: string;
  now: () => number;
  maxCharsPerMessage?: number;
  timeZone?: string | (() => string | undefined);
}): Capability<typeof conversationReadParameters> {
  const maxChars = options.maxCharsPerMessage ?? 1_000;
  const tz = () => (typeof options.timeZone === 'function' ? options.timeZone() : options.timeZone);
  const resolve = (query: string, platform?: 'lark' | 'slack'): ConversationEntry => {
    const found = findConversation(options.conversations(), query, platform);
    if (!found.ok) throw new CapabilityUserError(found.reason);
    return found.entry;
  };
  return {
    name: 'im.conversation.read',
    description: '按会话名称（可选限定渠道）读取任一监听会话最近 1–30 天的聊天记录（只读，本地没有时自动向飞书/Slack 补拉）。',
    parameters: conversationReadParameters,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [args.platform === undefined ? `conversation:${args.conversation}` : `conversation:${args.platform}:${args.conversation}`],
    async execute(args, ctx) {
      const entry = resolve(args.conversation, args.platform);
      const since = options.now() - args.days * 86_400_000;
      const messages = await readWithFallback({
        conversationId: entry.id,
        sinceMs: since,
        limit: args.limit,
        signal: ctx.signal,
        source: options.source,
        ...(options.remote === undefined ? {} : { remote: options.remote }),
        ...(options.onFetched === undefined ? {} : { onFetched: options.onFetched }),
      });
      return toEntries(messages, options.ownerId, maxChars, tz());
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
  timeZone?: string | (() => string | undefined);
}): Capability<typeof historyParameters> {
  const maxChars = options.maxCharsPerMessage ?? 1_000;
  const tz = () => (typeof options.timeZone === 'function' ? options.timeZone() : options.timeZone);
  return {
    name: 'im.history.read',
    description: '读取当前会话更早的聊天记录（只读，仅限当前会话）。上下文不足时使用。',
    parameters: historyParameters,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (_args, ctx) => [`conversation:${ctx.conversationId}`],
    async execute(args, ctx) {
      const since = options.now() - args.days * 86_400_000;
      return toEntries(options.source(ctx.conversationId, since, args.limit), options.ownerId, maxChars, tz());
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
  remote?: RemoteHistorySource;
  onFetched?: (messages: readonly Message[]) => void;
  ownerId: string;
  now: () => number;
  maxCharsPerMessage?: number;
  timeZone?: string | (() => string | undefined);
}): Capability<typeof conversationReadParameters> {
  const maxChars = options.maxCharsPerMessage ?? 1_000;
  const tz = () => (typeof options.timeZone === 'function' ? options.timeZone() : options.timeZone);
  return {
    name: 'im.granted.read',
    description: '读取主人已允许这件事读取的会话（见 <readable>）最近 1–30 天的聊天记录（只读）。',
    parameters: conversationReadParameters,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [args.platform === undefined ? `conversation:${args.conversation}` : `conversation:${args.platform}:${args.conversation}`],
    async execute(args, ctx) {
      const allowed = new Set(ctx.readable ?? []);
      const found = findConversation(options.conversations().filter((entry) => allowed.has(entry.id)), args.conversation, args.platform);
      if (!found.ok) throw new CapabilityUserError(`主人没有允许这件事读取「${args.conversation.trim()}」`);
      const since = options.now() - args.days * 86_400_000;
      const messages = await readWithFallback({
        conversationId: found.entry.id,
        sinceMs: since,
        limit: args.limit,
        signal: ctx.signal,
        source: options.source,
        ...(options.remote === undefined ? {} : { remote: options.remote }),
        ...(options.onFetched === undefined ? {} : { onFetched: options.onFetched }),
      });
      return toEntries(messages, options.ownerId, maxChars, tz());
    },
  };
}

const conversationImageParameters = Type.Object({
  conversation: Type.String({ minLength: 1, maxLength: 100, description: '会话名称（可写能唯一确定的一部分，或带渠道前缀）' }),
  platform: platformParameter,
  image: Type.String({ minLength: 4, maxLength: 20, description: 'im_conversation_read 结果里 images 中的一个引用，例如 img-1a2b3c4d5e' }),
  days: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, default: 7, description: '在最近几天的消息里找这张图（默认 7）' })),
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
    readOnly: true,
    taints: true,
    returnsImage: true,
    risk: () => 0,
    targets: (args) => [args.platform === undefined ? `conversation:${args.conversation}` : `conversation:${args.platform}:${args.conversation}`],
    async execute(args, ctx) {
      const found = findConversation(options.conversations(), args.conversation, args.platform);
      if (!found.ok) throw new CapabilityUserError(found.reason);
      const since = options.now() - (args.days ?? 7) * 86_400_000;
      for (const message of options.source(found.entry.id, since, 500)) {
        if (message.recalled) continue;
        const imageKey = (message.images ?? []).find((key) => imageRef(message.id, key) === args.image);
        if (imageKey === undefined) continue;
        const image = await options.download({ messageId: message.id, imageKey, signal: ctx.signal });
        return { $image: image, from: message.senderName ?? '未知成员' };
      }
      throw new CapabilityUserError(`找不到图片 ${args.image}：请先用 im_conversation_read 读取，再用结果里的引用`);
    },
  };
}
