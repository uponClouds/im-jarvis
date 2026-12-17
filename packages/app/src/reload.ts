import type { Logger } from '@im-jarvis/kernel';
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
    ['owner.profile', running.owner.profile, next.owner.profile],
    ['owner.playbook_file', running.owner.playbookFile, next.owner.playbookFile],
    ['brain', running.brain, next.brain],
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
      profile: running.owner.profile,
      playbookFile: running.owner.playbookFile,
    },
    brain: running.brain,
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
    const lines = [
      ...(changes.live.length === 0 ? [] : [`已生效：${changes.live.join('、')}`]),
      ...(changes.restart.length === 0 ? [] : [`需重启 Jarvis 才生效：${changes.restart.join('、')}`]),
    ];
    await this.#o.notify('配置已更新', lines, changes.restart.length === 0 ? 'success' : 'warning');
  }
}
