import type { Capability, Message } from '@im-jarvis/kernel';
import { Type } from 'typebox';

export type HistorySource = (conversationId: string, sinceMs: number, limit: number) => Message[];

const historyParameters = Type.Object(
  {
    days: Type.Integer({ minimum: 1, maximum: 7, description: '向前读取的天数（1–7）' }),
    limit: Type.Integer({ minimum: 1, maximum: 100, description: '最多返回的消息条数（1–100）' }),
  },
  { additionalProperties: false },
);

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
      return options.source(ctx.conversationId, since, args.limit)
        .filter((message) => !message.recalled && message.text !== null)
        .map((message) => ({
          sender: message.senderName ?? '未知成员',
          role: message.senderId === options.ownerId ? 'owner' : message.senderIsBot ? 'bot' : 'member',
          at: new Date(message.createdAt).toISOString(),
          text: [...(message.text ?? '')].slice(0, maxChars).join(''),
        }));
    },
  };
}
