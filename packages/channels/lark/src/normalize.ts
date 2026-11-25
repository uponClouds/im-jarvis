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

/** Text of a merged forward until its child messages are fetched. */
export const mergeForwardPlaceholder = '[合并转发]';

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
      if (element.tag === 'img') return '[图片]';
      return ['text', 'md', 'a', 'code_block'].includes(String(element.tag)) && typeof element.text === 'string' ? element.text : '';
    }).join('');
    if (line.length > 0) lines.push(line);
  }
  return lines.join('\n').slice(0, maxText) || null;
}

const entities: Readonly<Record<string, string>> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&amp;': '&' };

/**
 * Some Lark clients send text messages as HTML paragraphs (`<p>…</p>`).
 * Only text wrapped that way as a whole is converted; anything else is literal.
 */
function htmlParagraphs(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('<p>') || !trimmed.endsWith('</p>')) return text;
  return trimmed
    .slice(3, -4)
    .split(/<\/p>\s*<p>/u)
    .join('\n')
    .replace(/<br\s*\/?>/gu, '\n')
    .replace(/&(?:lt|gt|quot|#39|nbsp|amp);/gu, (entity) => entities[entity] ?? entity);
}

/** Replaces Lark's `@_user_1` placeholders with display names. */
function withMentionNames(text: string, mentions: readonly { key: string; name?: string }[]): string {
  let result = text;
  for (const mention of mentions) result = result.split(mention.key).join(`@${mention.name ?? '成员'}`);
  return result;
}

function parseNestedJson(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed.length < 2 || !((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/** True when card text holds nothing but placeholders such as [图片]. */
export function isPlaceholderOnly(text: string): boolean {
  return text.replace(/\[(?:图片|卡片|卡片消息|文件)\]/gu, '').trim().length === 0;
}

const shapeValueKeys = new Set(['tag', 'type', 'schema', 'template', 'mode', 'msg_type']);

/**
 * The structure of a card without its content: keys, tag names and string
 * lengths only. Logged when a card cannot be read, to learn its format.
 */
export function cardShape(content: unknown, maxChars = 1_500): string {
  const sketch = (node: unknown, key: string, depth: number): string => {
    if (depth > 12) return '…';
    if (typeof node === 'string') {
      const nested = parseNestedJson(node);
      if (nested !== undefined) return `json(${sketch(nested, key, depth + 1)})`;
      return shapeValueKeys.has(key) && /^[a-z0-9][a-z0-9_.]{0,24}$/u.test(node) ? node : `<${[...node].length}>`;
    }
    if (Array.isArray(node)) return node.length === 0 ? '[]' : `[${node.length}×${sketch(node[0], key, depth + 1)}]`;
    if (isRecord(node)) return `{${Object.entries(node).map(([k, v]) => `${k}:${sketch(v, k, depth + 1)}`).join(',')}}`;
    return node === null ? 'null' : typeof node;
  };
  return sketch(content, '', 0).slice(0, maxChars);
}

const skippedCardKeys = new Set(['value', 'behaviors', 'url', 'multi_url', 'href', 'icon', 'img_key', 'image_key', 'config', 'confirm', 'style', 'template']);
const textTags = new Set(['text', 'plain_text', 'lark_md', 'markdown', 'md', 'a', 'note', 'div']);

/**
 * Readable text of an interactive card, whatever the shape (Card 1.0, 2.0, or
 * the simplified form the history API returns): titles, text, markdown,
 * link text and @mentions, in document order. Callback values, URLs and
 * styling are skipped.
 */
const collapseMarker = /^[▲▼▶►◀◄▸▾▴▹]\s*(?:more|less|展开|收起|更多|折叠|展开更多)?$/iu;

/**
 * Card text without rendering leftovers: `<card …>` wrappers (a title kept
 * as a line) and lines that are only a collapse arrow.
 */
export function tidyCardText(text: string): string {
  const lines: string[] = [];
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    const open = /^<card\b([^>]*)>\s*/u.exec(line);
    if (open !== null) {
      const title = /\btitle="([^"]*)"/u.exec(open[1] ?? '')?.[1]?.trim();
      if (title !== undefined && title !== '') lines.push(title);
      line = line.slice(open[0].length);
    }
    line = line.replace(/\s*<\/card>$/u, '').trim();
    if (line === '' || collapseMarker.test(line)) continue;
    lines.push(line);
  }
  return lines.join('\n');
}

export function cardText(content: unknown): string {
  const lines: string[] = [];
  const push = (text: unknown) => {
    if (typeof text !== 'string') return;
    const trimmed = text.trim();
    if (trimmed.length > 0 && lines.at(-1) !== trimmed) lines.push(trimmed);
  };
  const walk = (node: unknown, depth: number): void => {
    if (depth > 30 || lines.length > 500) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (!isRecord(node)) return;
    const tag = typeof node.tag === 'string' ? node.tag : '';
    if (tag === 'at') {
      push(`@${nonempty(node.user_name) ?? nonempty(node.name) ?? '成员'}`);
      return;
    }
    if (tag === 'img' || tag === 'image') {
      push('[图片]');
      return;
    }
    if (textTags.has(tag)) {
      push(typeof node.content === 'string' ? node.content : node.text);
      if (typeof node.text === 'object') walk(node.text, depth + 1);
    }
    for (const [key, value] of Object.entries(node)) {
      if (skippedCardKeys.has(key)) continue;
      if (key === 'title' || key === 'subtitle') {
        if (typeof value === 'string') push(value);
        else walk(value, depth + 1);
        continue;
      }
      if (typeof value === 'string') {
        // Some card formats nest the card itself as a JSON string.
        const nested = parseNestedJson(value);
        if (nested !== undefined) {
          walk(nested, depth + 1);
          continue;
        }
        // Only text-bearing fields; never IDs, tags or keys.
        if ((key === 'content' || key === 'text') && !textTags.has(tag)) push(value);
        continue;
      }
      walk(value, depth + 1);
    }
  };
  walk(content, 0);
  return tidyCardText(lines.join('\n')).slice(0, maxText);
}

const imageKeyPattern = /^img_[A-Za-z0-9_-]{1,200}$/u;

/** Image keys of an image message or of the images inside a rich text post, in order (at most 10). */
function imageKeys(type: string, raw: Record<string, unknown>): string[] {
  const content = decodedContent(raw);
  if (!isRecord(content)) return [];
  const keys: string[] = [];
  if (type === 'image' && typeof content.image_key === 'string') keys.push(content.image_key);
  if (type === 'post') {
    const locale = Array.isArray(content.content)
      ? content
      : [content.zh_cn, content.en_us, ...Object.values(content)].find((value) => isRecord(value) && Array.isArray(value.content));
    const rows = isRecord(locale) && Array.isArray(locale.content) ? locale.content : [];
    for (const row of rows.slice(0, 200)) {
      if (!Array.isArray(row)) continue;
      for (const element of row) if (isRecord(element) && element.tag === 'img' && typeof element.image_key === 'string') keys.push(element.image_key);
    }
  }
  return keys.filter((key) => imageKeyPattern.test(key)).slice(0, 10);
}

function messageText(type: string, raw: Record<string, unknown>, mentions: { key: string; name?: string }[]): string | null {
  const content = decodedContent(raw);
  if (type === 'post') return postText(content);
  if (type === 'text') {
    const text = isRecord(content) && typeof content.text === 'string' ? content.text : typeof content === 'string' ? content : null;
    return text === null ? null : withMentionNames(htmlParagraphs(text), mentions).slice(0, maxText);
  }
  // The children only come from the message detail API; the channel expands this placeholder.
  if (type === 'merge_forward') return mergeForwardPlaceholder;
  if (type === 'image') return '[图片]';
  if (type === 'file') return '[文件]';
  if (type === 'interactive') {
    const text = cardText(content);
    return isPlaceholderOnly(text) ? '[卡片消息]' : `[卡片] ${withMentionNames(text, mentions)}`;
  }
  return null;
}

/**
 * @s written into a card's text: assistants that post cards as a person
 * (`@名字(ou_…)`, as lark-cli renders them, or `<at id=ou_…>名字</at>`).
 * Without them a card meant for someone else would look addressed to no one.
 */
export function cardMentions(text: string): Mention[] {
  const found = new Map<string, Mention>();
  for (const match of text.matchAll(/@([^\s@()（）<>][^@()（）<>\n]{0,40}?)\((ou_[A-Za-z0-9_]{8,64})\)/gu)) {
    const id = match[2] ?? '';
    if (!found.has(id)) found.set(id, { id, name: (match[1] ?? '').trim() });
  }
  for (const match of text.matchAll(/<at\b[^>]*?\b(?:id|user_id|open_id)=["']?(ou_[A-Za-z0-9_]{8,64})["']?[^>]*>([^<]{0,40})<\/at>/gu)) {
    const id = match[1] ?? '';
    const name = (match[2] ?? '').trim();
    if (!found.has(id)) found.set(id, name === '' ? { id } : { id, name });
  }
  return [...found.values()];
}

/** A message's mentions with those written into its card text added (cards only). */
export function withCardMentions(mentions: readonly Mention[], text: string | null): Mention[] {
  if (text === null || !text.startsWith('[卡片] ')) return [...mentions];
  const known = new Set(mentions.map((mention) => mention.id));
  return [...mentions, ...cardMentions(text).filter((mention) => !known.has(mention.id))];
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
  const images = recalled ? [] : imageKeys(type, raw);
  const text = recalled ? null : messageText(type, raw, keyed);
  return {
    id,
    conversationId,
    senderId,
    senderIsBot: senderType === 'app' || senderType === 'bot',
    text,
    mentions: withCardMentions(mentions, text),
    parentId: nonempty(raw.parent_id) ?? null,
    rootId: nonempty(raw.root_id) ?? null,
    threadId: nonempty(raw.thread_id) ?? null,
    createdAt,
    recalled,
    ...(images.length === 0 ? {} : { images }),
  };
}

export interface HistoryPage {
  messages: Message[];
  rejected: number;
  nextPageToken: string | null;
  /** Content-free structure of each card message, by message ID (for diagnostics). */
  cardShapes: Map<string, string>;
}

export function parseHistoryPage(data: Record<string, unknown>): HistoryPage {
  const items = Array.isArray(data.items) ? data.items : Array.isArray(data.messages) ? data.messages : null;
  if (items === null) throw new Error('lark history response shape changed');
  const messages: Message[] = [];
  const cardShapes = new Map<string, string>();
  let rejected = 0;
  for (const item of items) {
    const message = normalizeMessage(item);
    if (message === undefined) {
      rejected += 1;
      continue;
    }
    messages.push(message);
    if (isRecord(item) && item.msg_type === 'interactive') cardShapes.set(message.id, cardShape(decodedContent(item)));
  }
  const token = nonempty(data.page_token);
  if (data.has_more === true && token === undefined) throw new Error('lark history pagination invalid');
  return { messages, rejected, nextPageToken: data.has_more === true ? token ?? null : null, cardShapes };
}
