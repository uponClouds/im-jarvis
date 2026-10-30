import type { Mention, Message } from '@im-jarvis/kernel';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Lark timestamps arrive as seconds or milliseconds, as strings or numbers. */
export function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  const ms = parsed < 100_000_000_000 ? parsed * 1_000 : parsed;
  return Number.isSafeInteger(ms) ? ms : undefined;
}

function decodedContent(raw: Record<string, unknown>): unknown {
  const content = isRecord(raw.body) ? raw.body.content : raw.content;
  if (typeof content !== 'string') return undefined;
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return content;
  }
}

const maxText = 16_000;

function postText(content: unknown): string | null {
  if (!isRecord(content)) return null;
  const locale = Array.isArray(content.content)
    ? content
    : [content.zh_cn, content.en_us, ...Object.values(content)].find((value) => isRecord(value) && Array.isArray(value.content));
  if (!isRecord(locale) || !Array.isArray(locale.content)) return null;
  const lines: string[] = typeof locale.title === 'string' && locale.title.length > 0 ? [locale.title] : [];
  for (const row of locale.content.slice(0, 200)) {
    if (!Array.isArray(row)) continue;
    const line = row.map((element: unknown) => {
      if (!isRecord(element)) return '';
      if (element.tag === 'at') return `@${nonempty(element.user_name) ?? '成员'}`;
      return ['text', 'md', 'a', 'code_block'].includes(String(element.tag)) && typeof element.text === 'string' ? element.text : '';
    }).join('');
    if (line.length > 0) lines.push(line);
  }
  return lines.join('\n').slice(0, maxText) || null;
}

/** Replaces Lark's `@_user_1` placeholders with display names. */
function withMentionNames(text: string, mentions: readonly { key: string; name?: string }[]): string {
  let result = text;
  for (const mention of mentions) result = result.split(mention.key).join(`@${mention.name ?? '成员'}`);
  return result;
}

function messageText(type: string, raw: Record<string, unknown>, mentions: { key: string; name?: string }[]): string | null {
  const content = decodedContent(raw);
  if (type === 'post') return postText(content);
  if (type === 'text') {
    const text = isRecord(content) && typeof content.text === 'string' ? content.text : typeof content === 'string' ? content : null;
    return text === null ? null : withMentionNames(text, mentions).slice(0, maxText);
  }
  if (type === 'image') return '[图片]';
  if (type === 'file') return '[文件]';
  if (type === 'interactive') return '[卡片消息]';
  return null;
}

/** Converts one raw Lark message item into a kernel message; undefined if malformed. */
export function normalizeMessage(raw: unknown): Message | undefined {
  if (!isRecord(raw) || !isRecord(raw.sender)) return undefined;
  const id = nonempty(raw.message_id);
  const conversationId = nonempty(raw.chat_id);
  const type = nonempty(raw.msg_type);
  const createdAt = parseTimestampMs(raw.create_time);
  const senderId = nonempty(raw.sender.id);
  if (id === undefined || conversationId === undefined || type === undefined || createdAt === undefined || senderId === undefined) {
    return undefined;
  }
  const rawMentions = Array.isArray(raw.mentions) ? raw.mentions.filter(isRecord) : [];
  const keyed = rawMentions.flatMap((item) => {
    const mentionId = nonempty(item.id) ?? (isRecord(item.id) ? nonempty(item.id.open_id) : undefined);
    const key = nonempty(item.key);
    const name = nonempty(item.name);
    return mentionId === undefined || key === undefined ? [] : [{ id: mentionId, key, ...(name === undefined ? {} : { name }) }];
  });
  const mentions: Mention[] = keyed.map(({ id: mentionId, name }) => (name === undefined ? { id: mentionId } : { id: mentionId, name }));
  const senderType = nonempty(raw.sender.sender_type);
  const recalled = raw.deleted === true;
  return {
    id,
    conversationId,
    senderId,
    senderIsBot: senderType === 'app' || senderType === 'bot',
    text: recalled ? null : messageText(type, raw, keyed),
    mentions,
    parentId: nonempty(raw.parent_id) ?? null,
    rootId: nonempty(raw.root_id) ?? null,
    threadId: nonempty(raw.thread_id) ?? null,
    createdAt,
    recalled,
  };
}

export interface HistoryPage {
  messages: Message[];
  rejected: number;
  nextPageToken: string | null;
}

export function parseHistoryPage(data: Record<string, unknown>): HistoryPage {
  const items = Array.isArray(data.items) ? data.items : Array.isArray(data.messages) ? data.messages : null;
  if (items === null) throw new Error('lark history response shape changed');
  const messages: Message[] = [];
  let rejected = 0;
  for (const item of items) {
    const message = normalizeMessage(item);
    if (message === undefined) rejected += 1;
    else messages.push(message);
  }
  const token = nonempty(data.page_token);
  if (data.has_more === true && token === undefined) throw new Error('lark history pagination invalid');
  return { messages, rejected, nextPageToken: data.has_more === true ? token ?? null : null };
}
