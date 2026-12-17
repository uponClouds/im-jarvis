import { CapabilityUserError, eraseCapability } from '@im-jarvis/kernel';
import type { Capability } from '@im-jarvis/kernel';
import { Type } from 'typebox';
import { SlackApiError } from './api.ts';
import type { SlackCalls } from './channel.ts';
import { slackText } from './normalize.ts';

/**
 * Read-only Slack workspace search & thread capabilities powered by the owner's
 * existing `SLACK_USER_TOKEN` (no extra MCP server or OAuth client needed).
 *
 * Security invariants:
 * - Strictly L0 read-only (`readOnly: true`, `taints: true` — external workspace data taints the turn, R2).
 * - Granted to Owner DM tasks only (`ownerGrant`), never exposed to colleague chats (Rule 10).
 */

export const slackWorkspaceCapabilityNames = [
  'slack.users.search',
  'slack.channels.list',
  'slack.messages.search',
  'slack.thread.read',
  'slack.files.search',
] as const;

const slackChannelIdRule = /^[CDG][A-Z0-9]{2,20}$/u;
const slackTsRule = /^\d{9,12}\.\d{3,9}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatSlackTs(ts: string | number | undefined, timeZone: string): string {
  const sec = typeof ts === 'number' ? ts : Number(ts);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(sec * 1_000));
  } catch {
    return new Date(sec * 1_000).toISOString();
  }
}

function wrapSlackError(error: unknown, scopeHint?: string): never {
  if (error instanceof CapabilityUserError) throw error;
  if (error instanceof SlackApiError) {
    if (error.code === 'missing_scope' && scopeHint !== undefined) {
      throw new CapabilityUserError(`Slack 权限不足（missing_scope）：需要在 Slack App 的 User Token Scopes 添加 ${scopeHint} 并重新安装应用以更新 SLACK_USER_TOKEN。`);
    }
    throw new CapabilityUserError(`Slack 接口调用失败（${error.code}）`);
  }
  throw new CapabilityUserError(`Slack 请求失败：${error instanceof Error ? error.message : String(error)}`);
}

const searchUsersParams = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 120, description: '按姓名、显示名、用户名、头衔或邮箱前缀模糊匹配 Slack 成员（不区分大小写）' }),
  include_deleted: Type.Optional(Type.Boolean({ description: '是否包含已停用成员（默认 false）' })),
}, { additionalProperties: false });

const listChannelsParams = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: '按频道名或主题关键词过滤（省略则列出前若干个已加入频道）' })),
}, { additionalProperties: false });

const searchMessagesParams = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 300, description: 'Slack 全文搜索关键词（支持 in:#频道名、from:@某人、after:YYYY-MM-DD 等语法）' }),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: '返回条数（1–20，默认 10）' })),
  sort: Type.Optional(Type.Union([Type.Literal('timestamp'), Type.Literal('score')], { description: '排序方式：timestamp（按时间，默认）或 score（按相关度）' })),
}, { additionalProperties: false });

const readThreadParams = Type.Object({
  channel_id: Type.String({ minLength: 3, maxLength: 24, description: 'Slack 频道或私聊 ID（如 C0... / D0... / G0...）' }),
  thread_ts: Type.String({ minLength: 10, maxLength: 24, description: '线程根消息的 ts（如 1765900000.000100）' }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: '最多返回条数（1–50，默认 30）' })),
}, { additionalProperties: false });

const searchFilesParams = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 300, description: '搜索 Slack 文件与 Canvas 的关键词' }),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: '返回条数（1–20，默认 10）' })),
}, { additionalProperties: false });

export function slackWorkspaceCapabilities(options: {
  api: Pick<SlackCalls, 'call' | 'paginate'>;
  timeZone: () => string;
}): Capability[] {
  const { api, timeZone } = options;

  const usersSearch: Capability<typeof searchUsersParams> = {
    name: 'slack.users.search',
    description: '在 Slack 工作区按姓名 / 显示名 / 用户名 / 邮箱搜索成员（基于 users.list，只需 users:read，只读）。',
    parameters: searchUsersParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`slack:users:${args.query.slice(0, 40)}`],
    async execute(args, ctx) {
      const needle = args.query.trim().toLowerCase();
      if (needle === '') throw new CapabilityUserError('搜索关键词不能为空');
      const includeDeleted = args.include_deleted === true;
      const matches: Record<string, unknown>[] = [];
      let scanned = 0;
      try {
        for await (const raw of api.paginate('users.list', { limit: 200 }, 'members', ctx.signal)) {
          if (!isRecord(raw)) continue;
          scanned += 1;
          if (!includeDeleted && raw.deleted === true) continue;
          const profile = isRecord(raw.profile) ? raw.profile : {};
          const name = typeof raw.name === 'string' ? raw.name : '';
          const realName = typeof raw.real_name === 'string'
            ? raw.real_name
            : (typeof profile.real_name === 'string' ? profile.real_name : '');
          const displayName = typeof profile.display_name === 'string' ? profile.display_name : '';
          const title = typeof profile.title === 'string' ? profile.title : '';
          const email = typeof profile.email === 'string' ? profile.email : '';
          const haystack = [name, realName, displayName, title, email].join('\n').toLowerCase();
          if (!haystack.includes(needle)) continue;
          matches.push({
            id: typeof raw.id === 'string' ? raw.id : '',
            name,
            real_name: realName,
            display_name: displayName,
            ...(title === '' ? {} : { title }),
            ...(email === '' ? {} : { email }),
            is_bot: raw.is_bot === true,
            ...(raw.deleted === true ? { deleted: true } : {}),
          });
          if (matches.length >= 25) break;
          if (scanned >= 5_000) break;
        }
        return { query: args.query.trim(), scanned, matches };
      } catch (error) {
        wrapSlackError(error, 'users:read');
      }
    },
  };

  const channelsList: Capability<typeof listChannelsParams> = {
    name: 'slack.channels.list',
    description: '列出或按关键词搜索主人已加入的 Slack 频道（公开与私有，只读）。',
    parameters: listChannelsParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`slack:channels:${(args.query ?? 'all').slice(0, 40)}`],
    async execute(args, ctx) {
      const needle = (args.query ?? '').trim().toLowerCase();
      const channels: Record<string, unknown>[] = [];
      let scanned = 0;
      try {
        for await (const raw of api.paginate('users.conversations', { types: 'public_channel,private_channel', exclude_archived: true, limit: 200 }, 'channels', ctx.signal)) {
          if (!isRecord(raw)) continue;
          scanned += 1;
          const name = typeof raw.name === 'string' ? raw.name : '';
          const topic = isRecord(raw.topic) && typeof raw.topic.value === 'string' ? raw.topic.value : '';
          const purpose = isRecord(raw.purpose) && typeof raw.purpose.value === 'string' ? raw.purpose.value : '';
          if (needle !== '' && ![name, topic, purpose].join('\n').toLowerCase().includes(needle)) continue;
          channels.push({
            id: typeof raw.id === 'string' ? raw.id : '',
            name,
            is_private: raw.is_private === true,
            ...(typeof raw.num_members === 'number' ? { num_members: raw.num_members } : {}),
            ...(topic === '' ? {} : { topic: [...topic].slice(0, 120).join('') }),
          });
          if (channels.length >= 40) break;
          if (scanned >= 2_000) break;
        }
        return { scanned, channels };
      } catch (error) {
        wrapSlackError(error, 'channels:read / groups:read');
      }
    },
  };

  const messagesSearch: Capability<typeof searchMessagesParams> = {
    name: 'slack.messages.search',
    description: '跨整个 Slack 工作区全文搜索消息（含未监听频道与历史记录，只读）。',
    parameters: searchMessagesParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`slack:search:${args.query.slice(0, 40)}`],
    async execute(args, ctx) {
      const query = args.query.trim();
      if (query === '') throw new CapabilityUserError('搜索关键词不能为空');
      try {
        const res = await api.call('search.messages', {
          query,
          count: args.count ?? 10,
          sort: args.sort ?? 'timestamp',
          sort_dir: 'desc',
        }, ctx.signal);
        const container = isRecord(res.messages) ? res.messages : {};
        const rawMatches = Array.isArray(container.matches) ? container.matches : [];
        const tz = timeZone();
        const matches = rawMatches.filter(isRecord).slice(0, 20).map((m) => {
          const ch = isRecord(m.channel) ? m.channel : {};
          const rawText = typeof m.text === 'string' ? slackText(m.text, () => undefined) : '';
          const ts = typeof m.ts === 'string' ? m.ts : '';
          return {
            channel: typeof ch.name === 'string' ? ch.name : '',
            channel_id: typeof ch.id === 'string' ? ch.id : '',
            sender: typeof m.username === 'string' && m.username !== '' ? m.username : (typeof m.user === 'string' ? m.user : ''),
            at: formatSlackTs(ts, tz),
            ts,
            text: [...rawText].slice(0, 600).join(''),
            ...(typeof m.permalink === 'string' ? { permalink: m.permalink } : {}),
          };
        });
        return {
          total: typeof container.total === 'number' ? container.total : matches.length,
          matches,
        };
      } catch (error) {
        wrapSlackError(error, 'search:read');
      }
    },
  };

  const threadRead: Capability<typeof readThreadParams> = {
    name: 'slack.thread.read',
    description: '按 channel_id 与 thread_ts 读取指定 Slack 线程的完整回复（常配合 slack_messages_search 使用，只读）。',
    parameters: readThreadParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`slack:thread:${args.channel_id}/${args.thread_ts}`],
    async execute(args, ctx) {
      const channelId = args.channel_id.trim();
      const threadTs = args.thread_ts.trim();
      if (!slackChannelIdRule.test(channelId)) throw new CapabilityUserError('channel_id 格式不对');
      if (!slackTsRule.test(threadTs)) throw new CapabilityUserError('thread_ts 格式不对');
      try {
        const res = await api.call('conversations.replies', {
          channel: channelId,
          ts: threadTs,
          limit: args.limit ?? 30,
        }, ctx.signal);
        const rawMessages = Array.isArray(res.messages) ? res.messages : [];
        const tz = timeZone();
        const messages = rawMessages.filter(isRecord).slice(0, 50).map((m) => {
          const ts = typeof m.ts === 'string' ? m.ts : '';
          const rawText = typeof m.text === 'string' ? slackText(m.text, () => undefined) : '';
          return {
            sender: typeof m.user === 'string' ? m.user : (typeof m.username === 'string' ? m.username : ''),
            at: formatSlackTs(ts, tz),
            ts,
            text: [...rawText].slice(0, 1_000).join(''),
          };
        });
        return { channel_id: channelId, thread_ts: threadTs, messages };
      } catch (error) {
        wrapSlackError(error, 'channels:history / groups:history / im:history');
      }
    },
  };

  const filesSearch: Capability<typeof searchFilesParams> = {
    name: 'slack.files.search',
    description: '跨整个 Slack 工作区搜索文件与 Canvas（只读）。',
    parameters: searchFilesParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`slack:files:${args.query.slice(0, 40)}`],
    async execute(args, ctx) {
      const query = args.query.trim();
      if (query === '') throw new CapabilityUserError('搜索关键词不能为空');
      try {
        const res = await api.call('search.files', {
          query,
          count: args.count ?? 10,
          sort: 'timestamp',
          sort_dir: 'desc',
        }, ctx.signal);
        const container = isRecord(res.files) ? res.files : {};
        const rawMatches = Array.isArray(container.matches) ? container.matches : [];
        const tz = timeZone();
        const matches = rawMatches.filter(isRecord).slice(0, 20).map((f) => ({
          id: typeof f.id === 'string' ? f.id : '',
          title: typeof f.title === 'string' ? f.title : '',
          name: typeof f.name === 'string' ? f.name : '',
          filetype: typeof f.filetype === 'string' ? f.filetype : '',
          sender: typeof f.username === 'string' && f.username !== '' ? f.username : (typeof f.user === 'string' ? f.user : ''),
          created: formatSlackTs(typeof f.created === 'number' ? f.created : undefined, tz),
          ...(typeof f.permalink === 'string' ? { permalink: f.permalink } : {}),
        }));
        return {
          total: typeof container.total === 'number' ? container.total : matches.length,
          matches,
        };
      } catch (error) {
        wrapSlackError(error, 'search:read');
      }
    },
  };

  return [
    eraseCapability(usersSearch),
    eraseCapability(channelsList),
    eraseCapability(messagesSearch),
    eraseCapability(threadRead),
    eraseCapability(filesSearch),
  ];
}
