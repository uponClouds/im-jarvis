import type {
  LarkHistoryPage,
  LarkMention,
  LarkMessagePath,
  NormalizedLarkMessage,
} from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  const milliseconds = parsed < 100_000_000_000 ? parsed * 1_000 : parsed;
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

function messageContent(raw: Record<string, unknown>): unknown {
  if (isRecord(raw.body) && typeof raw.body.content === 'string') {
    return raw.body.content;
  }
  return raw.content;
}

function decodedContent(raw: Record<string, unknown>): unknown {
  const content = messageContent(raw);
  if (typeof content !== 'string') return undefined;
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return content;
  }
}

function normalizedText(
  messageType: string,
  raw: Record<string, unknown>,
): string | null {
  const content = decodedContent(raw);
  if (messageType === 'post' && isRecord(content)) {
    const locale = Array.isArray(content.content) ? content :
      [content.zh_cn, content.en_us, ...Object.values(content)].find((value) =>
        isRecord(value) && Array.isArray(value.content));
    if (!isRecord(locale) || !Array.isArray(locale.content)) return null;
    const lines: string[] = typeof locale.title === 'string' ? [locale.title.slice(0, 4_000)] : [];
    let remaining = 16_000;
    for (const row of locale.content.slice(0, 100)) {
      if (!Array.isArray(row) || remaining <= 0) continue;
      const line = row.slice(0, 100).map((element: unknown) => {
        if (!isRecord(element)) return '';
        if (element.tag === 'at') {
          return `@${typeof element.user_name === 'string' ? element.user_name.slice(0, 128) : '某位成员'}`;
        }
        return ['text', 'md', 'a', 'code_block'].includes(String(element.tag)) && typeof element.text === 'string'
          ? element.text.slice(0, 4_000) : '';
      }).join('').slice(0, remaining);
      remaining -= line.length;
      if (line.length > 0) lines.push(line);
    }
    return lines.join('\n').slice(0, 16_000) || null;
  }
  if (messageType !== 'text') return null;
  if (isRecord(content) && typeof content.text === 'string') {
    return content.text;
  }
  return typeof content === 'string' ? content : null;
}

function normalizedMentions(value: unknown): LarkMention[] {
  if (!Array.isArray(value)) return [];
  const mentions: LarkMention[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = nonemptyString(item.id);
    const key = nonemptyString(item.key);
    if (id === undefined || key === undefined) continue;
    const name = nonemptyString(item.name);
    mentions.push(name === undefined ? { id, key } : { id, key, name });
  }
  return mentions;
}

function reference(
  raw: Record<string, unknown>,
  primary: string,
  fallback?: string,
): string | null {
  return (
    nonemptyString(raw[primary]) ??
    (fallback === undefined ? undefined : nonemptyString(raw[fallback])) ??
    null
  );
}

function normalizeMessage(
  raw: unknown,
  via: LarkMessagePath,
): NormalizedLarkMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const messageId = nonemptyString(raw.message_id);
  const conversationId = nonemptyString(raw.chat_id);
  const messageType = nonemptyString(raw.msg_type);
  const timestamp = parseTimestampMs(raw.create_time);
  if (
    messageId === undefined ||
    conversationId === undefined ||
    messageType === undefined ||
    timestamp === undefined ||
    !isRecord(raw.sender)
  ) {
    return undefined;
  }
  const senderId = nonemptyString(raw.sender.id);
  if (senderId === undefined) return undefined;
  const senderType = nonemptyString(raw.sender.sender_type);
  const senderTenant = nonemptyString(raw.sender.tenant_key) ?? null;
  const editedAt = parseTimestampMs(raw.update_time) ?? null;
  const recalledAt =
    parseTimestampMs(raw.recalled_at) ??
    parseTimestampMs(raw.delete_time) ??
    (raw.deleted === true ? editedAt ?? timestamp : null);
  const normalized: NormalizedLarkMessage = {
    platform: 'lark',
    messageId,
    conversationId,
    messageType,
    senderId,
    senderIsBot: senderType === 'app' || senderType === 'bot',
    senderTenant,
    text: recalledAt === null ? normalizedText(messageType, raw) : null,
    mentions: normalizedMentions(raw.mentions),
    parentId: reference(raw, 'parent_id', 'reply_to'),
    rootId: reference(raw, 'root_id'),
    threadId: reference(raw, 'thread_id'),
    timestamp,
    editedAt,
    recalledAt,
    via,
  };
  if (messageType === 'image') {
    const content = decodedContent(raw);
    if (isRecord(content)) {
      const key = nonemptyString(content.image_key);
      if (key !== undefined) normalized.image = { key };
    }
  }
  return normalized;
}

export function parseHistoryPage(
  stdout: string,
  via: LarkMessagePath,
): LarkHistoryPage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('lark-cli returned invalid JSON');
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) {
    throw new Error('lark-cli history request failed');
  }
  const rawMessages = Array.isArray(parsed.data.items)
    ? parsed.data.items
    : parsed.data.messages;
  if (!Array.isArray(rawMessages)) {
    throw new Error('lark-cli history response shape changed');
  }
  const messages: NormalizedLarkMessage[] = [];
  let rejectedCount = 0;
  for (const raw of rawMessages) {
    const normalized = normalizeMessage(raw, via);
    if (normalized === undefined) {
      rejectedCount += 1;
    } else {
      messages.push(normalized);
    }
  }
  const hasMore = parsed.data.has_more === true;
  const nextPageToken = nonemptyString(parsed.data.page_token);
  if (hasMore && nextPageToken === undefined) {
    throw new Error('lark-cli pagination invalid');
  }
  return {
    messages,
    rejectedCount,
    hasMore,
    ...(nextPageToken === undefined ? {} : { nextPageToken }),
  };
}
