import { looksLikeCredential, secretPatterns } from '@im-jarvis/kernel';
import type { AllP2pRule, Logger } from '@im-jarvis/kernel';
import type { JarvisConfig } from './config.ts';
import { parseConfig } from './config.ts';

export interface ConfigChanges {
  /** Config paths that take effect without a restart. */
  live: string[];
  /** Config paths that keep their startup value until Jarvis restarts. */
  restart: string[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function conversationsShape(config: JarvisConfig): unknown {
  return { listed: [...config.conversations.listed], allP2p: config.conversations.allP2p, slackAllP2p: config.conversations.slackAllP2p, unnamed: config.conversations.unnamed() };
}

/**
 * Settings wired into the brain, channel, sandbox or hub at startup are
 * restart-only; the rest is read by the engine and channel as they run.
 */
export function configChanges(running: JarvisConfig, next: JarvisConfig): ConfigChanges {
  const live: [string, unknown, unknown][] = [
    ['owner.name', running.owner.name, next.owner.name],
    ['owner.aliases', running.owner.aliases, next.owner.aliases],
    ['owner.profile', running.owner.profile, next.owner.profile],
    ['owner.time_zone', running.owner.timeZone, next.owner.timeZone],
    ['mode', running.mode, next.mode],
    ['report_all_decisions', running.reportAllDecisions, next.reportAllDecisions],
    ['conversations', conversationsShape(running), conversationsShape(next)],
    ['reply.mark', running.reply.mark, next.reply.mark],
    ['reply.approval_ttl_minutes', running.reply.approvalTtlMs, next.reply.approvalTtlMs],
    ['reply.auto_confidence_threshold', running.reply.autoConfidenceThreshold, next.reply.autoConfidenceThreshold],
    ['reply.owner_active_minutes', running.reply.ownerActiveWindowMs, next.reply.ownerActiveWindowMs],
    ['reply.ack_reaction', running.reply.ackEmoji, next.reply.ackEmoji],
    ['slack.ack_emoji', running.slack.ackEmoji, next.slack.ackEmoji],
    ['retention_days', running.retentionMs, next.retentionMs],
    ['groups', running.groups, next.groups],
    ['handoff', running.handoff, next.handoff],
    ['attachments', running.attachments, next.attachments],
    ['digest', running.digest, next.digest],
    ['workers.max_delegations', running.maxDelegations, next.maxDelegations],
    ['mcp_servers', running.mcpServers, next.mcpServers],
    ['service', running.service, next.service],
  ];
  const restart: [string, unknown, unknown][] = [
    ['owner.open_id', running.owner.openId, next.owner.openId],
    ['owner.slack_user_id', running.owner.slackUserId, next.owner.slackUserId],
    ['owner.playbook_file', running.owner.playbookFile, next.owner.playbookFile],
    ['brain', running.brain, next.brain],
    ['control.platform', running.control.platform, next.control.platform],
    ['lark', running.lark, next.lark],
    ['slack', { enabled: running.slack.enabled, replyMark: running.slack.replyMark }, { enabled: next.slack.enabled, replyMark: next.slack.replyMark }],
    ['workers.codex', running.codex, next.codex],
    ['github', running.github, next.github],
    ['log', running.log, next.log],
    // Seeds load at start only; topics themselves are confirmed through cards.
    ['topics', running.topics, next.topics],
    // The HTTP check is wired in at start.
    ['probes', running.probes, next.probes],
    ['work_context', running.workContext, next.workContext],
    ['workers.claude', running.claude, next.claude],
    ['workers.antigravity', running.antigravity, next.antigravity],
    ['workers.default', running.defaultWorker, next.defaultWorker],
    ['workers.update_check', running.updateCheck, next.updateCheck],
  ];
  const changed = (entries: [string, unknown, unknown][]) => entries.filter(([, a, b]) => !same(a, b)).map(([path]) => path);
  return { live: changed(live), restart: changed(restart) };
}

/** `next` with every restart-only setting kept at its running value. */
function withRunningRestartSettings(running: JarvisConfig, next: JarvisConfig): JarvisConfig {
  return {
    ...next,
    owner: {
      ...next.owner,
      openId: running.owner.openId,
      slackUserId: running.owner.slackUserId,
      playbookFile: running.owner.playbookFile,
    },
    brain: running.brain,
    control: running.control,
    lark: running.lark,
    slack: { ...running.slack, ackEmoji: next.slack.ackEmoji },
    codex: running.codex,
    claude: running.claude,
    antigravity: running.antigravity,
    defaultWorker: running.defaultWorker,
    updateCheck: running.updateCheck,
    workContext: running.workContext,
    github: running.github,
    log: running.log,
    topics: running.topics,
    probes: running.probes,
  };
}

const scrubSecrets = (value: string): string => {
  let out = value;
  for (const pattern of secretPatterns) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    out = out.replace(new RegExp(pattern.source, flags), '[已脱敏]');
  }
  return looksLikeCredential(out) ? '[已隐藏]' : out;
};

const clip = (value: string, max = 80): string => {
  const single = scrubSecrets(value).replace(/\s+/gu, ' ').trim();
  if (single.length === 0) return '（空）';
  const chars = [...single];
  return chars.length <= max ? single : `${chars.slice(0, max).join('')}…`;
};

const quote = (value: string, max = 80): string => {
  const text = clip(value, max);
  return text === '（空）' ? text : `「${text}」`;
};

const code = (value: string | null | undefined, empty = '默认'): string => {
  if (value === null || value === undefined || value.trim() === '') return empty;
  return `\`${clip(value, 60)}\``;
};

const onOff = (value: boolean): string => (value ? '开' : '关');

const minutes = (ms: number): string => `${Math.round(ms / 60_000)} 分钟`;
const seconds = (ms: number): string => `${Math.round(ms / 1_000)} 秒`;
const hours = (ms: number): string => `${Math.round(ms / 3_600_000)} 小时`;
const days = (ms: number): string => `${Math.round(ms / 86_400_000)} 天`;
const megabytes = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`;

const diffList = (before: readonly string[], after: readonly string[], maxItems = 5): string => {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const added = after.filter((item) => !beforeSet.has(item)).map((item) => clip(item, 40));
  const removed = before.filter((item) => !afterSet.has(item)).map((item) => clip(item, 40));
  const summarize = (verb: string, items: string[]) => (
    items.length <= maxItems
      ? `${verb} ${items.join('、')}`
      : `${verb} ${items.slice(0, maxItems).join('、')} 等 ${items.length} 项`
  );
  const parts: string[] = [];
  if (added.length > 0) parts.push(summarize('新增', added));
  if (removed.length > 0) parts.push(summarize('移除', removed));
  return parts.length > 0 ? parts.join('；') : `${before.length} 项 → ${after.length} 项`;
};

const p2pRuleLabel = (rule: AllP2pRule | null): string => {
  if (rule === null) return '关';
  return rule.mode === undefined ? '开' : `开（${rule.mode}）`;
};

function describeConversations(running: JarvisConfig, next: JarvisConfig): string {
  const before = running.conversations;
  const after = next.conversations;
  const parts: string[] = [];
  const nameOf = (id: string, primary: JarvisConfig['conversations'], fallback: JarvisConfig['conversations']): string => (
    clip(primary.listed.get(id)?.name ?? fallback.listed.get(id)?.name ?? id, 30)
  );
  const added: string[] = [];
  const removed: string[] = [];
  const updated: string[] = [];
  for (const [id, entry] of after.listed) {
    const prev = before.listed.get(id);
    if (prev === undefined) added.push(nameOf(id, after, before));
    else if (!same(prev, entry)) updated.push(nameOf(id, after, before));
  }
  for (const id of before.listed.keys()) {
    if (!after.listed.has(id)) removed.push(nameOf(id, before, after));
  }
  const listPart = (verb: string, items: string[]) => (
    items.length <= 4 ? `${verb} ${items.join('、')}` : `${verb} ${items.slice(0, 4).join('、')} 等 ${items.length} 个`
  );
  if (added.length > 0) parts.push(listPart('新增', added));
  if (removed.length > 0) parts.push(listPart('移除', removed));
  if (updated.length > 0) parts.push(listPart('更新', updated));
  if (!same(before.allP2p, after.allP2p)) parts.push(`飞书全部私聊：${p2pRuleLabel(before.allP2p)} → ${p2pRuleLabel(after.allP2p)}`);
  if (!same(before.slackAllP2p, after.slackAllP2p)) parts.push(`Slack 全部私聊：${p2pRuleLabel(before.slackAllP2p)} → ${p2pRuleLabel(after.slackAllP2p)}`);
  return parts.length > 0 ? parts.join('；') : '已更新';
}

function describeMcpServers(running: JarvisConfig['mcpServers'], next: JarvisConfig['mcpServers']): string {
  const beforeMap = new Map(running.map((server) => [server.id, server]));
  const afterMap = new Map(next.map((server) => [server.id, server]));
  const added: string[] = [];
  const removed: string[] = [];
  const updated: string[] = [];
  for (const [id, server] of afterMap) {
    const prev = beforeMap.get(id);
    const count = Object.keys(server.tools).length;
    if (prev === undefined) added.push(`新增 ${clip(id, 30)}（${count} 个工具）`);
    else if (!same(prev, server)) {
      const prevCount = Object.keys(prev.tools).length;
      updated.push(prevCount === count ? `更新 ${clip(id, 30)}` : `更新 ${clip(id, 30)}（工具 ${prevCount} → ${count}）`);
    }
  }
  for (const id of beforeMap.keys()) {
    if (!afterMap.has(id)) removed.push(`移除 ${clip(id, 30)}`);
  }
  const parts = [...added, ...removed, ...updated];
  return parts.length > 0 ? parts.join('；') : '已更新';
}

function describeFields(entries: [string, unknown, unknown, (v: never) => string][]): string {
  const parts: string[] = [];
  for (const [label, a, b, format] of entries) {
    if (!same(a, b)) parts.push(`${label} ${format(a as never)} → ${format(b as never)}`);
  }
  return parts.length > 0 ? parts.join('；') : '已更新';
}

const optChange = (before: string | null | undefined, after: string | null | undefined): string => {
  const hasBefore = before !== null && before !== undefined && before.trim() !== '';
  const hasAfter = after !== null && after !== undefined && after.trim() !== '';
  if (!hasBefore && hasAfter) return '已设置';
  if (hasBefore && !hasAfter) return '已清空';
  return '已变更';
};

function describeWorker(
  before: { enabled: boolean; autoApprove: boolean; model: string | null; reasoningEffort: string | null; timeoutMs: number; dailyLimit: number | null; fullEnvironment?: boolean; binary: string },
  after: { enabled: boolean; autoApprove: boolean; model: string | null; reasoningEffort: string | null; timeoutMs: number; dailyLimit: number | null; fullEnvironment?: boolean; binary: string },
): string {
  const limitText = (n: number | null) => (n === null ? '不限' : `${n} 次`);
  return describeFields([
    ['启用', before.enabled, after.enabled, onOff],
    ...('fullEnvironment' in before ? [['完整环境', Boolean(before.fullEnvironment), Boolean(after.fullEnvironment), onOff] as [string, unknown, unknown, (v: never) => string]] : []),
    ['自动审批', before.autoApprove, after.autoApprove, onOff],
    ['模型', before.model, after.model, (v: string | null) => code(v)],
    ['思考强度', before.reasoningEffort, after.reasoningEffort, (v: string | null) => code(v)],
    ['超时', before.timeoutMs, after.timeoutMs, minutes],
    ['每日上限', before.dailyLimit, after.dailyLimit, limitText],
    ['程序', before.binary, after.binary, (v: string) => code(v)],
  ]);
}

function describeSettingChange(path: string, running: JarvisConfig, next: JarvisConfig): [label: string, detail: string] {
  switch (path) {
    case 'owner.name':
      return ['你的名字', `${quote(running.owner.name, 40)} → ${quote(next.owner.name, 40)}`];
    case 'owner.aliases':
      return ['别名', diffList(running.owner.aliases, next.owner.aliases)];
    case 'owner.profile':
      return ['你的简介', `${quote(running.owner.profile)} → ${quote(next.owner.profile)}`];
    case 'owner.time_zone':
      return ['时区', `${code(running.owner.timeZone, '本机默认')} → ${code(next.owner.timeZone, '本机默认')}`];
    case 'owner.open_id':
      return ['飞书 open_id', optChange(running.owner.openId, next.owner.openId)];
    case 'owner.slack_user_id':
      return ['Slack 成员 ID', optChange(running.owner.slackUserId, next.owner.slackUserId)];
    case 'owner.playbook_file':
      return ['手册文件', optChange(running.owner.playbookFile, next.owner.playbookFile)];
    case 'mode':
      return ['全局模式', `${code(running.mode)} → ${code(next.mode)}`];
    case 'report_all_decisions':
      return ['每个决策都告诉你', `${onOff(running.reportAllDecisions)} → ${onOff(next.reportAllDecisions)}`];
    case 'conversations':
      return ['监听会话', describeConversations(running, next)];
    case 'reply.mark':
      return ['飞书代发标识', `${quote(running.reply.mark, 40)} → ${quote(next.reply.mark, 40)}`];
    case 'reply.approval_ttl_minutes':
      return ['审批卡片有效期', `${minutes(running.reply.approvalTtlMs)} → ${minutes(next.reply.approvalTtlMs)}`];
    case 'reply.auto_confidence_threshold':
      return ['自动发送把握下限', `${running.reply.autoConfidenceThreshold} → ${next.reply.autoConfidenceThreshold}`];
    case 'reply.owner_active_minutes':
      return ['发言后暂停自动发送', `${minutes(running.reply.ownerActiveWindowMs)} → ${minutes(next.reply.ownerActiveWindowMs)}`];
    case 'reply.ack_reaction':
      return ['飞书收到表情', `${code(running.reply.ackEmoji, '关')} → ${code(next.reply.ackEmoji, '关')}`];
    case 'slack.ack_emoji':
      return ['Slack 收到表情', `${code(running.slack.ackEmoji, '关')} → ${code(next.slack.ackEmoji, '关')}`];
    case 'retention_days':
      return ['记录保留天数', `${days(running.retentionMs)} → ${days(next.retentionMs)}`];
    case 'groups':
      return ['群聊设置', describeFields([
        ['补充时间窗', running.groups.followUpMs, next.groups.followUpMs, minutes],
        ['群消息等待', running.groups.debounceMs, next.groups.debounceMs, seconds],
        ['直接 @ 等待', running.groups.directDebounceMs, next.groups.directDebounceMs, seconds],
      ])];
    case 'handoff':
      return ['托管默认时长', `${hours(running.handoff.defaultMs)} → ${hours(next.handoff.defaultMs)}`];
    case 'attachments':
      return ['附件大小上限', `${megabytes(running.attachments.maxBytes)} → ${megabytes(next.attachments.maxBytes)}`];
    case 'digest': {
      const fmt = (ms: number) => (ms === 0 ? '关' : minutes(ms));
      return ['话题汇总间隔', `${fmt(running.digest.intervalMs)} → ${fmt(next.digest.intervalMs)}`];
    }
    case 'workers.max_delegations':
      return ['单任务最多委派', `${running.maxDelegations} 次 → ${next.maxDelegations} 次`];
    case 'mcp_servers':
      return ['外部 MCP 服务器', describeMcpServers(running.mcpServers, next.mcpServers)];
    case 'service':
      return ['钥匙串环境变量', diffList(running.service.keychainEnv, next.service.keychainEnv)];
    case 'brain':
      return ['大脑', describeFields([
        ['模型', running.brain.model, next.brain.model, (v: string) => code(v)],
        ['路由模型', running.brain.routerModel, next.brain.routerModel, (v: string | null) => code(v, '关闭')],
        ['每轮最多步数', running.brain.maxTurns, next.brain.maxTurns, (v: number) => `${v} 步`],
        ['每轮超时', running.brain.timeoutMs, next.brain.timeoutMs, seconds],
        ['思考强度', running.brain.thinking, next.brain.thinking, (v: string) => code(v)],
        ['草稿自查', running.brain.reviewDrafts, next.brain.reviewDrafts, onOff],
      ])];
    case 'control.platform':
      return ['审批与通知的位置', `${code(running.control.platform)} → ${code(next.control.platform)}`];
    case 'lark':
      return ['飞书', describeFields([
        ['启用', running.lark.enabled, next.lark.enabled, onOff],
        ['轮询间隔', running.lark.pollIntervalMs, next.lark.pollIntervalMs, seconds],
        ['👍 回答选项', running.lark.reactions, next.lark.reactions, onOff],
        ['profile', running.lark.profile ?? null, next.lark.profile ?? null, (v: string | null) => code(v)],
        ['程序', running.lark.cliPath, next.lark.cliPath, (v: string) => code(v)],
      ])];
    case 'slack':
      return ['Slack', describeFields([
        ['启用', running.slack.enabled, next.slack.enabled, onOff],
        ['代发标识', running.slack.replyMark, next.slack.replyMark, (v: string) => quote(v, 40)],
      ])];
    case 'workers.codex':
      return ['Codex', describeWorker(running.codex, next.codex)];
    case 'workers.claude':
      return ['Claude', describeWorker(running.claude, next.claude)];
    case 'workers.antigravity':
      return ['Antigravity', describeWorker(running.antigravity, next.antigravity)];
    case 'workers.default':
      return ['默认助手', `${code(running.defaultWorker)} → ${code(next.defaultWorker)}`];
    case 'workers.update_check':
      return ['每周检查更新', `${onOff(running.updateCheck)} → ${onOff(next.updateCheck)}`];
    case 'github':
      return ['GitHub', describeFields([
        ['监控间隔', running.github.watchMs, next.github.watchMs, (ms: number) => (ms === 0 ? '关' : minutes(ms))],
        ['仓库', running.github.repos, next.github.repos, (v: string[]) => `${v.length} 个`],
        ['自动草稿 PR', running.github.autoDraftRepos, next.github.autoDraftRepos, (v: string[]) => `${v.length} 个`],
        ['允许合并', running.github.allowMergeRepos, next.github.allowMergeRepos, (v: string[]) => `${v.length} 个`],
      ])];
    case 'log':
      return ['日志', describeFields([
        ['保留天数', running.log.retentionDays, next.log.retentionDays, (v: number) => `${v} 天`],
        ['目录', running.log.dir, next.log.dir, (v: string | null) => (v === null ? '默认' : '自定义')],
      ])];
    case 'topics':
      return ['话题预设', diffList(running.topics.map((t) => t.name), next.topics.map((t) => t.name))];
    case 'probes':
      return ['状态探测', describeFields([
        ['间隔', running.probes.intervalMs, next.probes.intervalMs, minutes],
        ['地址', running.probes.httpUrls, next.probes.httpUrls, (v: string[]) => `${v.length} 个`],
      ])];
    case 'work_context':
      return ['本机工作上下文', describeFields([
        ['启用', running.workContext.enabled, next.workContext.enabled, onOff],
        ['回溯天数', running.workContext.days, next.workContext.days, (v: number) => `${v} 天`],
      ])];
    default:
      return [path, '已更新'];
  }
}

const maxBulletsPerSection = 20;

/** Formats human-readable before/after config reload lines for the owner's notice card. */
export function formatConfigChangeLines(running: JarvisConfig, next: JarvisConfig, changes: ConfigChanges): string[] {
  const section = (heading: string, paths: readonly string[]): string | null => {
    if (paths.length === 0) return null;
    const shown = paths.slice(0, maxBulletsPerSection).map((path) => {
      const [label, detail] = describeSettingChange(path, running, next);
      return `- **${label}**（\`${path}\`）：${detail}`;
    });
    if (paths.length > maxBulletsPerSection) shown.push(`- …共 ${paths.length} 项变更`);
    return `**${heading}**\n${shown.join('\n')}`;
  };
  return [
    section('已生效', changes.live),
    section('需重启 Jarvis 才生效', changes.restart),
  ].filter((line): line is string => line !== null);
}

export interface ConfigReloaderOptions {
  /** The file content the running config was parsed from. */
  text: string;
  read: () => string;
  running: () => JarvisConfig;
  apply: (next: JarvisConfig, changes: ConfigChanges) => void | Promise<void>;
  notify: (title: string, lines: string[], tone: 'success' | 'warning' | 'danger') => Promise<void>;
  audit: (type: string, data: Record<string, unknown>) => void;
  log: Logger;
  parse?: (text: string) => JarvisConfig;
}

/**
 * Re-reads the config file on each `check()`. A valid new version applies its
 * live settings at once; an invalid one leaves the running config untouched.
 * Either way the owner hears about it once per version of the file.
 */
export class ConfigReloader {
  readonly #o: ConfigReloaderOptions;
  #text: string;
  #unreadable = false;

  constructor(options: ConfigReloaderOptions) {
    this.#o = options;
    this.#text = options.text;
  }

  async check(): Promise<void> {
    let text: string;
    try {
      text = this.#o.read();
    } catch (error) {
      if (!this.#unreadable) this.#o.log.warn('config.unreadable', { error: String(error instanceof Error ? error.message : error) });
      this.#unreadable = true;
      return;
    }
    this.#unreadable = false;
    if (text === this.#text) return;
    this.#text = text;

    let parsed: JarvisConfig;
    try {
      parsed = (this.#o.parse ?? parseConfig)(text);
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error);
      this.#o.log.warn('config.rejected', { error: message });
      this.#o.audit('config.rejected', {});
      await this.#o.notify('配置未生效', ['新的配置文件有误，Jarvis 继续使用当前配置。', message], 'danger');
      return;
    }

    const running = this.#o.running();
    const changes = configChanges(running, parsed);
    if (changes.live.length === 0 && changes.restart.length === 0) return;
    if (changes.live.length > 0) {
      const next = withRunningRestartSettings(running, parsed);
      next.conversations.inherit(running.conversations);
      await this.#o.apply(next, changes);
    }
    this.#o.audit('config.reloaded', { live: changes.live, restart: changes.restart });
    this.#o.log.info('config.reloaded', { live: changes.live, restart: changes.restart });
    const lines = formatConfigChangeLines(running, parsed, changes);
    await this.#o.notify('配置已更新', lines, changes.restart.length === 0 ? 'success' : 'warning');
  }
}
