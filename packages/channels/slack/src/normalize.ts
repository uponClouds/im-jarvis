import type { Mention, Message } from '@im-jarvis/kernel';

type Raw = Record<string, unknown>;
const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** Slack identifies a message by its channel and `ts`; Jarvis by one ID: `<channel>/<ts>`. */
export function messageIdOf(id: string): { channel: string; ts: string } | null {
  const match = /^([CDG][A-Z0-9]+)\/(\d+\.\d+)$/u.exec(id);
  return match === null ? null : { channel: match[1] ?? '', ts: match[2] ?? '' };
}

/**
 * Slack's markup as readable text: `<@U…>` as `@name`, links as their label
 * and address, channel and group references by name, `<!here>` and the like as
 * `@所有人` (what the kernel reads as @all), and the three escaped characters.
 */
export function slackText(text: string, nameOf: (id: string) => string | undefined): string {
  return text
    .replace(/<([^<>]+)>/gu, (_whole, inner: string) => {
      const [target = '', label] = inner.split('|');
      if (target.startsWith('@')) return `@${label ?? nameOf(target.slice(1)) ?? '成员'}`;
      if (target.startsWith('#')) return `#${label ?? target.slice(1)}`;
      if (target === '!here' || target === '!channel' || target === '!everyone') return '@所有人';
      if (target.startsWith('!subteam^')) return label ?? '@群组';
      if (target.startsWith('!')) return label ?? '';
      return label === undefined ? target : `${label} (${target})`;
    })
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&amp;/gu, '&');
}

const kept = new Set([undefined, 'thread_broadcast', 'file_share', 'me_message', 'bot_message']);

/**
 * One Slack message (from an event or a history page) as a kernel message;
 * null for notices (joins, topic changes) and anything malformed. Edits come
 * back as the edited message under the same ID, deletions as recalled.
 */
export function normalizeSlackMessage(raw: Raw, channel: string, nameOf: (id: string) => string | undefined): Message | null {
  const subtype = str(raw.subtype);
  if (subtype === 'message_changed') {
    const inner = raw.message;
    return typeof inner === 'object' && inner !== null ? normalizeSlackMessage({ ...(inner as Raw), subtype: undefined }, channel, nameOf) : null;
  }
  if (subtype === 'message_deleted') {
    const previous = (typeof raw.previous_message === 'object' && raw.previous_message !== null ? raw.previous_message : {}) as Raw;
    const ts = str(raw.deleted_ts) ?? str(previous.ts);
    if (ts === undefined) return null;
    const sender = str(previous.user) ?? str(previous.bot_id) ?? 'unknown';
    return base(channel, ts, previous, sender, str(previous.bot_id) !== undefined, null, [], [], undefined, true);
  }
  if (!kept.has(subtype)) return null;
  const ts = str(raw.ts);
  const bot = str(raw.bot_id) !== undefined || subtype === 'bot_message';
  const sender = str(raw.user) ?? str(raw.bot_id);
  if (ts === undefined || sender === undefined) return null;
  const source = typeof raw.text === 'string' ? raw.text : '';
  const mentions: Mention[] = [];
  for (const match of source.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/gu)) {
    const id = match[1] ?? '';
    if (mentions.some((mention) => mention.id === id)) continue;
    const name = nameOf(id);
    mentions.push(name === undefined ? { id } : { id, name });
  }
  const files = Array.isArray(raw.files) ? raw.files.filter((file): file is Raw => typeof file === 'object' && file !== null) : [];
  const images = files.filter((file) => (str(file.mimetype) ?? '').startsWith('image/')).flatMap((file) => str(file.id) ?? []);
  const placeholders = files.map((file) => ((str(file.mimetype) ?? '').startsWith('image/') ? '[图片]' : '[文件]'));
  const text = [slackText(source, nameOf).trim(), ...placeholders].filter((part) => part !== '').join(' ');
  return base(channel, ts, raw, sender, bot, text === '' ? null : text, mentions, images, nameOf);
}

function base(channel: string, ts: string, raw: Raw, sender: string, bot: boolean, text: string | null, mentions: Mention[], images: string[] = [], nameOf?: (id: string) => string | undefined, recalled = false): Message {
  const threadTs = str(raw.thread_ts);
  const reply = threadTs !== undefined && threadTs !== ts;
  const senderName = bot ? str((raw.bot_profile as Raw | undefined)?.name) ?? str(raw.username) : nameOf?.(sender);
  return {
    id: `${channel}/${ts}`,
    conversationId: channel,
    senderId: sender,
    ...(senderName === undefined ? {} : { senderName }),
    senderIsBot: bot,
    text,
    mentions,
    parentId: reply ? `${channel}/${threadTs}` : null,
    rootId: reply ? `${channel}/${threadTs}` : null,
    threadId: reply ? threadTs : null,
    createdAt: Math.round(Number(ts) * 1_000),
    recalled,
    ...(images.length === 0 ? {} : { images }),
  };
}
