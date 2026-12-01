import type { ConversationKind, Message } from './types.ts';

/** The chat platforms Jarvis reads and answers on. */
export const chatPlatforms = ['lark', 'slack'] as const;
export type ChatPlatform = (typeof chatPlatforms)[number];

/**
 * The thread a message belongs to (6.1): a private chat as a whole, a group
 * topic, or on a group's main timeline the sender in that group. The key
 * starts with the platform (`lark:`, `slack:`).
 */
export function threadKey(message: Pick<Message, 'conversationId' | 'threadId' | 'senderId'>, kind: ConversationKind, platform: ChatPlatform = 'lark'): string {
  if (kind === 'p2p') return `${platform}:${message.conversationId}`;
  if (message.threadId !== null) return `${platform}:${message.conversationId}#${message.threadId}`;
  return `${platform}:${message.conversationId}@${message.senderId}`;
}

export interface ParsedThreadKey {
  platform: ChatPlatform;
  conversationId: string;
  threadId: string | null;
  personId: string | null;
}

/** A chat thread key in its parts; null for other keys (GitHub, owner work). */
export function parseThreadKey(key: string): ParsedThreadKey | null {
  const match = /^(lark|slack):([^#@]+)(?:#(.+)|@(.+))?$/u.exec(key);
  if (match === null) return null;
  return { platform: match[1] as ChatPlatform, conversationId: match[2] ?? '', threadId: match[3] ?? null, personId: match[4] ?? null };
}

/** The conversation a chat thread key belongs to, or null for other keys. */
export function conversationOfKey(key: string): string | null {
  return parseThreadKey(key)?.conversationId ?? null;
}
