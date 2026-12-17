import { CapabilityUserError, eraseCapability } from '@im-jarvis/kernel';
import type { Capability } from '@im-jarvis/kernel';
import { Type } from 'typebox';
import { LarkApiError, LarkTransportError } from './cli.ts';
import type { LarkCli } from './cli.ts';

/**
 * Read-only Lark workspace capabilities powered by the owner's already-authenticated `lark-cli`:
 * docs/Wiki search & fetch, calendar agenda, meeting minutes search & detail, and personal tasks.
 *
 * Security invariants:
 * - Strictly L0 read-only (`readOnly: true`, `taints: true` — external workspace data taints the turn, R2).
 * - Granted to Owner DM tasks only (`ownerGrant`), never exposed to colleague chats by default (Rule 10).
 * - Argument arrays only with `--flag=value` formatting (no shell, no flag injection, Rule 6).
 */

export const larkWorkspaceCapabilityNames = [
  'lark.docs.search',
  'lark.docs.fetch',
  'lark.calendar.agenda',
  'lark.minutes.search',
  'lark.minutes.detail',
  'lark.tasks.list',
] as const;

const safeDateRule = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)?$/u;
const safeTokenListRule = /^[A-Za-z0-9_-]{1,128}(?:,[A-Za-z0-9_-]{1,128}){0,9}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wrapLarkError(error: unknown): never {
  if (error instanceof CapabilityUserError) throw error;
  if (error instanceof LarkApiError || error instanceof LarkTransportError) {
    throw new CapabilityUserError(`飞书接口调用失败：${error.message}`);
  }
  throw new CapabilityUserError(`飞书命令执行失败：${error instanceof Error ? error.message : String(error)}`);
}

function assertCleanSingleLine(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === '' || /[\r\n\0]/u.test(trimmed)) {
    throw new CapabilityUserError(`${label} 格式不合法`);
  }
  return trimmed;
}

function assertSafeDate(value: string, label: string): string {
  const trimmed = value.trim();
  if (!safeDateRule.test(trimmed)) {
    throw new CapabilityUserError(`${label} 必须是 YYYY-MM-DD 或 ISO 8601 时间格式`);
  }
  return trimmed;
}

const docsSearchParams = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 200, description: '搜索关键词（可搜云文档、Wiki、电子表格）' }),
  page_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: '返回条数（1–20，默认 10）' })),
}, { additionalProperties: false });

const docsFetchParams = Type.Object({
  doc: Type.String({ minLength: 1, maxLength: 400, description: '飞书云文档 / Wiki 的完整 URL 或 token' }),
  scope: Type.Optional(Type.Union([
    Type.Literal('full'),
    Type.Literal('outline'),
    Type.Literal('keyword'),
  ], { description: '读取范围：full（全文）、outline（大纲标题）、keyword（按关键词检索片段）' })),
  keyword: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: '当 scope=keyword 时要匹配的关键词' })),
}, { additionalProperties: false });

const calendarAgendaParams = Type.Object({
  start: Type.Optional(Type.String({ minLength: 8, maxLength: 40, description: '开始时间（YYYY-MM-DD 或 ISO 8601，省略默认今天开始）' })),
  end: Type.Optional(Type.String({ minLength: 8, maxLength: 40, description: '结束时间（YYYY-MM-DD 或 ISO 8601，省略默认当天结束）' })),
}, { additionalProperties: false });

const minutesSearchParams = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: '按会议标题/内容关键词搜索妙记' })),
  start: Type.Optional(Type.String({ minLength: 8, maxLength: 40, description: '开始日期/时间（YYYY-MM-DD 或 ISO 8601）' })),
  end: Type.Optional(Type.String({ minLength: 8, maxLength: 40, description: '结束日期/时间（YYYY-MM-DD 或 ISO 8601）' })),
  page_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: '返回条数（1–20，默认 10）' })),
}, { additionalProperties: false });

const minutesDetailParams = Type.Object({
  minute_tokens: Type.String({ minLength: 1, maxLength: 400, description: '妙记 token（多个用英文逗号分隔，最多 10 个）' }),
}, { additionalProperties: false });

const tasksListParams = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: '按任务标题筛选关键词' })),
  complete: Type.Optional(Type.Boolean({ description: 'true 只看已完成，false 只看未完成，省略看全部' })),
}, { additionalProperties: false });

export function larkWorkspaceCapabilities(cli: LarkCli): Capability[] {
  const docsSearch: Capability<typeof docsSearchParams> = {
    name: 'lark.docs.search',
    description: '按关键词搜索主人的飞书云文档、Wiki 知识库和电子表格（只读）。',
    parameters: docsSearchParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`lark:docs:search:${args.query.slice(0, 40)}`],
    async execute(args, ctx) {
      const query = assertCleanSingleLine(args.query, 'query');
      const pageSize = args.page_size ?? 10;
      try {
        return await cli.call(
          ['docs', '+search', '--as', 'user', '--format', 'json', `--query=${query}`, `--page-size=${pageSize}`],
          ctx.signal,
        );
      } catch (error) {
        wrapLarkError(error);
      }
    },
  };

  const docsFetch: Capability<typeof docsFetchParams> = {
    name: 'lark.docs.fetch',
    description: '读取指定飞书云文档 / Wiki 的 Markdown 内容或大纲（只读）。',
    parameters: docsFetchParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`lark:docs:fetch:${args.doc.slice(0, 60)}`],
    async execute(args, ctx) {
      const doc = assertCleanSingleLine(args.doc, 'doc');
      const cliArgs = ['docs', '+fetch', '--as', 'user', `--doc=${doc}`, '--doc-format=markdown'];
      if (args.scope !== undefined) cliArgs.push(`--scope=${args.scope}`);
      if (args.keyword !== undefined && args.keyword.trim() !== '') {
        cliArgs.push(`--keyword=${assertCleanSingleLine(args.keyword, 'keyword')}`);
      }
      try {
        const res = await cli.raw(cliArgs, ctx.signal);
        if (isRecord(res.json)) {
          if (res.json.ok === true) return isRecord(res.json.data) ? res.json.data : res.json;
          if (res.json.ok === false && isRecord(res.json.error) && typeof res.json.error.message === 'string') {
            throw new CapabilityUserError(`飞书文档读取失败：${res.json.error.message}`);
          }
          return res.json;
        }
        if (res.failed) {
          throw new CapabilityUserError(`飞书文档读取失败：${res.text.trim().slice(0, 200) || '命令执行失败'}`);
        }
        return { content: res.text.trim() };
      } catch (error) {
        wrapLarkError(error);
      }
    },
  };

  const calendarAgenda: Capability<typeof calendarAgendaParams> = {
    name: 'lark.calendar.agenda',
    description: '查看主人的飞书日历日程（默认今天，可指定起止时间，只读）。',
    parameters: calendarAgendaParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`lark:calendar:${args.start ?? 'today'}`],
    async execute(args, ctx) {
      const cliArgs = ['calendar', '+agenda', '--as', 'user', '--format', 'json'];
      if (args.start !== undefined) cliArgs.push(`--start=${assertSafeDate(args.start, 'start')}`);
      if (args.end !== undefined) cliArgs.push(`--end=${assertSafeDate(args.end, 'end')}`);
      try {
        return await cli.call(cliArgs, ctx.signal);
      } catch (error) {
        wrapLarkError(error);
      }
    },
  };

  const minutesSearch: Capability<typeof minutesSearchParams> = {
    name: 'lark.minutes.search',
    description: '按关键词或时间范围搜索主人的飞书妙记 / 会议记录（只读）。',
    parameters: minutesSearchParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`lark:minutes:search:${(args.query ?? 'recent').slice(0, 40)}`],
    async execute(args, ctx) {
      const cliArgs = ['minutes', '+search', '--as', 'user', '--format', 'json'];
      if (args.query !== undefined && args.query.trim() !== '') {
        cliArgs.push(`--query=${assertCleanSingleLine(args.query, 'query')}`);
      }
      if (args.start !== undefined) cliArgs.push(`--start=${assertSafeDate(args.start, 'start')}`);
      if (args.end !== undefined) cliArgs.push(`--end=${assertSafeDate(args.end, 'end')}`);
      cliArgs.push(`--page-size=${args.page_size ?? 10}`);
      try {
        return await cli.call(cliArgs, ctx.signal);
      } catch (error) {
        wrapLarkError(error);
      }
    },
  };

  const minutesDetail: Capability<typeof minutesDetailParams> = {
    name: 'lark.minutes.detail',
    description: '读取飞书妙记的 AI 总结、待办事项与章节（只读）。',
    parameters: minutesDetailParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`lark:minutes:detail:${args.minute_tokens.slice(0, 40)}`],
    async execute(args, ctx) {
      const tokens = args.minute_tokens.trim();
      if (!safeTokenListRule.test(tokens)) {
        throw new CapabilityUserError('minute_tokens 格式不合法（仅允许字母、数字、-、_，多个用逗号分隔）');
      }
      try {
        return await cli.call(
          ['minutes', '+detail', '--as', 'user', '--format', 'json', `--minute-tokens=${tokens}`, '--summary', '--todo', '--chapter'],
          ctx.signal,
        );
      } catch (error) {
        wrapLarkError(error);
      }
    },
  };

  const tasksList: Capability<typeof tasksListParams> = {
    name: 'lark.tasks.list',
    description: '查看分配给主人的飞书任务列表（只读）。',
    parameters: tasksListParams,
    readOnly: true,
    taints: true,
    risk: () => 0,
    targets: (args) => [`lark:tasks:${(args.query ?? 'mine').slice(0, 40)}`],
    async execute(args, ctx) {
      const cliArgs = ['task', '+get-my-tasks', '--as', 'user', '--format', 'json'];
      if (args.complete !== undefined) cliArgs.push(`--complete=${args.complete ? 'true' : 'false'}`);
      if (args.query !== undefined && args.query.trim() !== '') {
        cliArgs.push(`--query=${assertCleanSingleLine(args.query, 'query')}`);
      }
      try {
        return await cli.call(cliArgs, ctx.signal);
      } catch (error) {
        wrapLarkError(error);
      }
    },
  };

  return [
    eraseCapability(docsSearch),
    eraseCapability(docsFetch),
    eraseCapability(calendarAgenda),
    eraseCapability(minutesSearch),
    eraseCapability(minutesDetail),
    eraseCapability(tasksList),
  ];
}
