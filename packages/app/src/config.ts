import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { capabilityToolName, isValidForgeId, isValidRepoName, isValidRepoPattern, matchRepo, WatchedConversations } from '@im-jarvis/kernel';
import type { AllP2pRule, ChatPlatform, ForgeKind, Mode, WatchedConversation } from '@im-jarvis/kernel';
import { oauthKeychainVar } from '@im-jarvis/hub';
import type { ExternalMcpServerConfig, ExternalMcpToolPolicy } from '@im-jarvis/hub';

/** One configured code hosting instance (`forges:` or migrated from legacy `github:`). */
export interface ForgeConfig {
  id: string;
  type: ForgeKind;
  label: string;
  host: string;
  ghPath?: string;
  tokenEnv?: string;
  repos: string[];
  autoDraftRepos: string[];
  allowMergeRepos: string[];
  watchMs: number;
}

const brainThinkingLevels = ['off', 'low', 'medium', 'high', 'max'] as const;
export type BrainThinking = (typeof brainThinkingLevels)[number];

export interface JarvisConfig {
  /** `timeZone`: IANA name for follow-up times; null means this machine's zone. */
  /** `playbookFile`: the owner's playbook (where to find what); null means `playbook.md` next to the config file. */
  /** `slackUserId`: the owner on Slack, known to the kernel by `openId` (DESIGN-SLACK.md 5.1). */
  owner: { openId: string; slackUserId: string | null; name: string; aliases: string[]; profile: string; timeZone: string | null; playbookFile: string | null };
  mode: Mode;
  reportAllDecisions: boolean;
  /**
   * `routerModel`: the model that routes new messages to matters (5.1); the brain's model unless set, null when `off`.
   * `thinking`: how hard the brain thinks, raised to a level the model has. `reviewDrafts`: check a draft before its card.
   */
  brain: { model: string; maxTurns: number; timeoutMs: number; routerModel: string | null; thinking: BrainThinking; reviewDrafts: boolean };
  /** Where the owner's controls are: cards, notices and the bot chat (DESIGN-SLACK.md 9). One platform at a time. */
  control: { platform: ChatPlatform };
  /** `reactions`: answer questions with 👍 (needs the reaction event enabled in the Lark console). */
  lark: { enabled: boolean; cliPath: string; profile?: string; pollIntervalMs: number; reactions: boolean };
  /** Listed conversations, plus every private chat when a `'*'` p2p entry is present. */
  conversations: WatchedConversations;
  /** `ackEmoji`: a «got it» reaction on colleagues' requests until answered; null means off. */
  reply: { mark: string; approvalTtlMs: number; autoConfidenceThreshold: number; ownerActiveWindowMs: number; ackEmoji: string | null };
  retentionMs: number;
  /** Group handling: follow-ups after someone addresses the owner, and quiet periods (general + direct @owner). */
  groups: { followUpMs: number; debounceMs: number; directDebounceMs: number };
  /** Hand-off (托管): how long another agent minds a conversation when the owner names no duration. */
  handoff: { defaultMs: number };
  /** Files a worker delivers with a reply (DESIGN-FILES.md): the largest one taken. */
  attachments: { maxBytes: number };
  /** Topic seeds, loaded into the state store at start when a topic of that name is missing. */
  topics: { name: string; description?: string; conversations: string[]; repos: string[]; keywords: string[] }[];
  /** Unaddressed group messages that touch a topic, reported together; 0 means off. */
  digest: { intervalMs: number };
  /** Running as a launchd service (7.4): variables `jarvis run` fills from the Keychain when missing. */
  service: { keychainEnv: string[] };
  /** Slack (DESIGN-SLACK.md); its tokens are SLACK_USER_TOKEN and SLACK_APP_TOKEN from the Keychain, and SLACK_BOT_TOKEN for the controls. */
  slack: { enabled: boolean; replyMark: string; ackEmoji: string | null };
  /** Condition waits (M7): URLs a wait may check (exact, or prefixes ending in `/`), and how often. */
  probes: { httpUrls: string[]; intervalMs: number };
  /** Daily log files: `dir` null means `<state dir>/logs`. */
  log: { dir: string | null; retentionDays: number };
  codex: {
    enabled: boolean;
    binary: string;
    authFile: string | null;
    timeoutMs: number;
    /** Sandboxed runs only; null means Codex's own default. */
    model: string | null;
    reasoningEffort: string | null;
    allowFakeIp: boolean;
    egressHosts: string[] | null;
    packageRegistries: string[];
    /** Extra room for tasks the owner gives in the bot chat; still sandboxed, credentials still hidden. */
    ownerTrusted: { toolPaths: string[]; egressHosts: string[]; localRepos: Record<string, string> };
    /**
     * R5 exception (M8): the owner's own delegations, and a colleague's the owner
     * approves on a card, run in the owner's full environment (local checkouts
     * from `ownerTrusted.localRepos`). Off by default.
     */
    fullEnvironment: boolean;
    /**
     * R4 as amended (owner's request): the brain approves local actions it
     * judges harmless, within a daily limit; some always go to the owner. Off by default.
     */
    autoApprove: boolean;
    /** Delegations per 24 hours; null is unlimited. */
    dailyLimit: number | null;
  };
  /**
   * The owner's Claude Code sessions as read-only context for the brain
   * (`projectsDir` null: ~/.claude/projects). Off by default; replies that
   * used it need the owner's approval.
   */
  workContext: { enabled: boolean; projectsDir: string; codexSessionsDir: string; days: number };
  /** The worker that starts fresh work when the owner named none and no session fits (`workers.default`). */
  defaultWorker: 'codex' | 'claude' | 'antigravity';
  /** Maximum delegations per task (`workers.max_delegations`, default 5). */
  maxDelegations: number;
  /** Check Codex and Claude Code for updates once a week and offer them on cards (the update runs only on the owner's yes). */
  updateCheck: boolean;
  /**
   * Claude Code as a worker in the owner's environment (R5 exception, like
   * Codex's full environment): continuing the owner's sessions, or fresh when
   * named. Off by default.
   */
  claude: {
    enabled: boolean; binary: string; timeoutMs: number; model: string | null; reasoningEffort: string | null; dailyLimit: number;
    /** Like Codex's: the brain may approve this assistant's harmless local actions (R4 as amended). */
    autoApprove: boolean;
  };
  /**
   * Antigravity's CLI (`agy`) as a worker in the owner's environment (R5
   * exception, like Claude; owner's approval, 2026-12-08): the owner's
   * conversations are only read, never written. Off by default.
   */
  antigravity: {
    enabled: boolean; binary: string; timeoutMs: number; model: string | null; reasoningEffort: string | null; dailyLimit: number;
    autoApprove: boolean;
  };
  /** `watchMs`: how often GitHub is polled as a source (M7); 0 is off. Legacy shortcut mirrored into `forges`. */
  github: { ghPath: string; repos: string[]; autoDraftRepos: string[]; allowMergeRepos: string[]; watchMs: number };
  /** All configured code hosting instances (from `forges:` or migrated from legacy `github:`). */
  forges: ForgeConfig[];
  /** Local checkouts independent of any specific code forge (`local_repos` / `workers.local_repos`). */
  localRepos: Record<string, string>;
  /** Optional directory containing declarative `workflows/*.yaml`; null defaults to `<configDir>/workflows`. */
  workflowsDir: string | null;
  /** External allowlisted MCP servers mounted into Capability Hub (default empty). */
  mcpServers: ExternalMcpServerConfig[];
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Reader {
  readonly errors: string[] = [];

  section(parent: Raw, key: string, required = false): Raw {
    const value = parent[key];
    if (value === undefined && !required) return {};
    if (!isRecord(value)) {
      this.errors.push(`${key} 必须是对象`);
      return {};
    }
    return value;
  }

  string(parent: Raw, key: string, path: string, fallback?: string): string {
    const value = parent[key];
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value !== 'string' || value.trim().length === 0) {
      this.errors.push(`${path} 必须是非空字符串`);
      return '';
    }
    return value.trim();
  }

  number(parent: Raw, key: string, path: string, fallback: number, min: number, max: number): number {
    const value = parent[key] ?? fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      this.errors.push(`${path} 必须是 ${min}–${max} 之间的数字`);
      return fallback;
    }
    return value;
  }

  boolean(parent: Raw, key: string, path: string, fallback: boolean): boolean {
    const value = parent[key] ?? fallback;
    if (typeof value !== 'boolean') {
      this.errors.push(`${path} 必须是 true 或 false`);
      return fallback;
    }
    return value;
  }

  mode(value: unknown, path: string): Mode | undefined {
    if (value === undefined) return undefined;
    if (value === 'ask' || value === 'auto') return value;
    this.errors.push(`${path} 只能是 ask 或 auto`);
    return undefined;
  }
}

const minute = 60_000;

/** Parses and validates the YAML config. Defaults are the safe ones (INV: default deny). */
export function parseConfig(text: string, options: { home?: string } = {}): JarvisConfig {
  const home = options.home ?? process.env.HOME ?? homedir();
  let raw: unknown;
  try {
    raw = parse(text) as unknown;
  } catch (error) {
    throw new ConfigError(`配置不是合法的 YAML：${String(error)}`);
  }
  if (!isRecord(raw)) throw new ConfigError('配置必须是 YAML 对象');
  const r = new Reader();

  const owner = r.section(raw, 'owner', true);
  const aliasesRaw = owner.aliases ?? [];
  const aliases = Array.isArray(aliasesRaw) && aliasesRaw.every((alias) => typeof alias === 'string')
    ? (aliasesRaw as string[]).map((alias) => alias.trim()).filter((alias) => alias.length > 0)
    : (r.errors.push('owner.aliases 必须是字符串列表'), []);
  const profile = owner.profile ?? '';
  if (typeof profile !== 'string') r.errors.push('owner.profile 必须是字符串');
  if (owner.playbook_file !== undefined && (typeof owner.playbook_file !== 'string' || !owner.playbook_file.startsWith('/'))) {
    r.errors.push('owner.playbook_file 必须是绝对路径');
  }
  const timeZoneRaw = owner.time_zone;
  let timeZone: string | null = null;
  if (timeZoneRaw !== undefined) {
    try {
      if (typeof timeZoneRaw !== 'string' || timeZoneRaw.trim().length === 0) throw new RangeError('empty');
      // Intl throws on names it does not know, so only real IANA zones pass.
      timeZone = new Intl.DateTimeFormat('en-US', { timeZone: timeZoneRaw.trim() }).resolvedOptions().timeZone;
    } catch {
      r.errors.push('owner.time_zone 必须是 IANA 时区名，例如 Asia/Shanghai');
    }
  }

  const brain = r.section(raw, 'brain');
  const codex = r.section(r.section(raw, 'workers'), 'codex');
  const github = r.section(raw, 'github');
  const stringList = (value: unknown, path: string, pattern: RegExp, hint: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && pattern.test(item))) {
      r.errors.push(`${path} 必须是${hint}列表`);
      return [];
    }
    return value as string[];
  };
  const egress = codex.egress_hosts === undefined ? null : stringList(codex.egress_hosts, 'workers.codex.egress_hosts', /^[a-z0-9.-]+\.[a-z]{2,}$/u, '域名');
  const trustedRaw = r.section(codex, 'owner_trusted');
  const domain = /^[a-z0-9.-]+\.[a-z]{2,}$/u;
  const toolPaths = stringList(trustedRaw.tool_paths, 'workers.codex.owner_trusted.tool_paths', /^\/[^\0\r\n"]*$/u, '绝对路径');
  for (const path of toolPaths) {
    const normal = path.replace(/\/+$/u, '') || '/';
    // Inside or above the home directory would expose the owner's files to the sandbox.
    if (normal === '/' || home === normal || home.startsWith(`${normal}/`) || normal.startsWith(`${home}/`)) {
      r.errors.push(`workers.codex.owner_trusted.tool_paths 不能是家目录或包含家目录：${path}`);
    }
  }
  const trustedEgress = stringList(trustedRaw.egress_hosts, 'workers.codex.owner_trusted.egress_hosts', domain, '域名');
  // Local checkouts serve all workers and do not require any forge config:
  // top-level `local_repos` > `workers.local_repos` > legacy `workers.codex.owner_trusted.local_repos`.
  const localRepos: Record<string, string> = {};
  const topLocalRepos = raw.local_repos;
  const sharedRepos = r.section(raw, 'workers').local_repos;
  const [reposRaw, reposPath] = topLocalRepos !== undefined
    ? [topLocalRepos, 'local_repos']
    : sharedRepos !== undefined
      ? [sharedRepos, 'workers.local_repos']
      : [trustedRaw.local_repos, 'workers.codex.owner_trusted.local_repos'];
  if (reposRaw !== undefined) {
    if (!isRecord(reposRaw)) {
      r.errors.push(`${reposPath} 必须是「仓库路径: 绝对路径」的映射`);
    } else {
      for (const [repo, path] of Object.entries(reposRaw)) {
        if (!isValidRepoName(repo)) r.errors.push(`${reposPath}.${repo} 不是有效的仓库路径（如 owner/repo 或 group/sub/repo）`);
        else if (typeof path !== 'string' || !path.startsWith('/')) r.errors.push(`${reposPath}.${repo} 必须是绝对路径`);
        else localRepos[repo] = path;
      }
    }
  }
  const optionalName = (key: string, pattern: RegExp, hint: string): string | null => {
    const value = codex[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !pattern.test(value.trim())) {
      r.errors.push(`workers.codex.${key} ${hint}`);
      return null;
    }
    return value.trim();
  };
  const codexModel = optionalName('model', /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/u, '必须是模型名（字母、数字和 ._:/-）');
  const codexEffort = optionalName('reasoning_effort', /^[a-z][a-z_-]{0,19}$/u, '必须是思考强度名，例如 low、medium、high');
  const authFile = codex.auth_file;
  if (authFile !== undefined && (typeof authFile !== 'string' || !authFile.startsWith('/'))) r.errors.push('workers.codex.auth_file 必须是绝对路径');
  const lark = r.section(raw, 'lark');
  const reply = r.section(raw, 'reply');
  const groups = r.section(raw, 'groups');
  const topics: JarvisConfig['topics'] = [];
  if (raw.topics !== undefined) {
    if (!Array.isArray(raw.topics)) {
      r.errors.push('topics 必须是列表');
    } else {
      raw.topics.forEach((item: unknown, index: number) => {
        const path = `topics[${index}]`;
        if (!isRecord(item)) {
          r.errors.push(`${path} 必须是对象`);
          return;
        }
        const name = r.string(item, 'name', `${path}.name`);
        if (topics.some((topic) => topic.name === name)) r.errors.push(`${path}.name 重复：${name}`);
        const list = (key: string) => {
          const value = item[key] ?? [];
          if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && entry.trim().length > 0)) {
            r.errors.push(`${path}.${key} 必须是非空字符串列表`);
            return [];
          }
          return (value as string[]).map((entry) => entry.trim());
        };
        const description = item.description === undefined ? undefined : r.string(item, 'description', `${path}.description`);
        topics.push({ name, ...(description === undefined ? {} : { description }), conversations: list('conversations'), repos: list('repos'), keywords: list('keywords') });
      });
    }
  }
  const digest = r.section(raw, 'digest');
  const handoff = r.section(raw, 'handoff');
  const attachments = r.section(raw, 'attachments');
  const probes = r.section(raw, 'probes');
  const service = r.section(raw, 'service');
  const work = r.section(raw, 'work_context');
  const projectsDirRaw = work.projects_dir;
  if (projectsDirRaw !== undefined && (typeof projectsDirRaw !== 'string' || !projectsDirRaw.startsWith('/'))) r.errors.push('work_context.projects_dir 必须是绝对路径');
  const codexDirRaw = work.codex_sessions_dir;
  if (codexDirRaw !== undefined && (typeof codexDirRaw !== 'string' || !codexDirRaw.startsWith('/'))) r.errors.push('work_context.codex_sessions_dir 必须是绝对路径');
  const claudeWorker = r.section(r.section(raw, 'workers'), 'claude');
  if (r.section(raw, 'brain').router !== undefined && typeof r.section(raw, 'brain').router !== 'boolean') r.errors.push('brain.router 必须是 true 或 false');
  const thinkingRaw = brain.thinking === false ? 'off' : brain.thinking ?? 'low';
  const thinking = brainThinkingLevels.find((level) => level === thinkingRaw);
  if (thinking === undefined) r.errors.push(`brain.thinking 只能是 ${brainThinkingLevels.join('、')}`);
  const defaultWorkerRaw = r.section(raw, 'workers').default ?? 'codex';
  if (defaultWorkerRaw !== 'codex' && defaultWorkerRaw !== 'claude' && defaultWorkerRaw !== 'antigravity') r.errors.push('workers.default 只能是 codex、claude 或 antigravity');
  const agyWorker = r.section(r.section(raw, 'workers'), 'antigravity');
  const agyModel = agyWorker.model;
  if (agyModel !== undefined && (typeof agyModel !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/u.test(agyModel))) r.errors.push('workers.antigravity.model 必须是模型名');
  const agyEffort = agyWorker.reasoning_effort;
  if (agyEffort !== undefined && (typeof agyEffort !== 'string' || !/^(?:low|medium|high|xhigh|max)$/u.test(agyEffort))) r.errors.push('workers.antigravity.reasoning_effort 只能是 low、medium、high、xhigh、max');
  const claudeModel = claudeWorker.model;
  if (claudeModel !== undefined && (typeof claudeModel !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/u.test(claudeModel))) r.errors.push('workers.claude.model 必须是模型名');
  const claudeEffort = claudeWorker.reasoning_effort;
  if (claudeEffort !== undefined && (typeof claudeEffort !== 'string' || !/^(?:low|medium|high|xhigh|max)$/u.test(claudeEffort))) r.errors.push('workers.claude.reasoning_effort 只能是 low、medium、high、xhigh、max');
  const log = r.section(raw, 'log');
  const logDir = log.dir;
  if (logDir !== undefined && (typeof logDir !== 'string' || !logDir.startsWith('/'))) r.errors.push('log.dir 必须是绝对路径');
  const workflowsDirRaw = raw.workflows_dir;
  if (workflowsDirRaw !== undefined && (typeof workflowsDirRaw !== 'string' || !workflowsDirRaw.startsWith('/'))) r.errors.push('workflows_dir 必须是绝对路径');

  const slackSection = r.section(raw, 'slack');
  const slackEnabled = r.boolean(slackSection, 'enabled', 'slack.enabled', false);
  // The colleagues must be able to tell a reply was sent for the owner: the mark can change, never vanish.
  const slackReplyMark = slackSection.reply_mark === undefined ? "_— Gentle's Agent 代发_" : String(slackSection.reply_mark).trim();
  if (slackReplyMark === '') r.errors.push('slack.reply_mark 不能为空：代发的消息必须带标识');
  const slackRaw = owner.slack_user_id;
  if (slackRaw !== undefined && (typeof slackRaw !== 'string' || !/^[UW][A-Z0-9]{2,20}$/u.test(slackRaw))) r.errors.push('owner.slack_user_id 必须是 Slack 成员 ID（U 或 W 开头）');
  const slackUserId = typeof slackRaw === 'string' && /^[UW][A-Z0-9]{2,20}$/u.test(slackRaw) ? slackRaw : null;
  const controlRaw = r.section(raw, 'control').platform ?? 'lark';
  if (controlRaw !== 'lark' && controlRaw !== 'slack') r.errors.push('control.platform 只能是 lark 或 slack');
  const controlPlatform: ChatPlatform = controlRaw === 'slack' ? 'slack' : 'lark';
  const larkEnabled = r.boolean(lark, 'enabled', 'lark.enabled', true);
  if (controlPlatform === 'slack') {
    if (!slackEnabled) r.errors.push('control.platform 为 slack 时必须开启 slack.enabled');
    if (slackUserId === null) r.errors.push('control.platform 为 slack 时必须填 owner.slack_user_id：Jarvis 靠它认出你');
  } else if (!larkEnabled) {
    r.errors.push('lark.enabled 为 false 前，先把 control.platform 设为 slack：否则 Jarvis 没有地方发审批卡片');
  }
  const conversations = new Map<string, WatchedConversation>();
  const unnamed = new Set<string>();
  let allP2p: AllP2pRule | null = null;
  let slackAllP2p: AllP2pRule | null = null;
  const list = raw.conversations ?? [];
  if (!Array.isArray(list)) {
    r.errors.push('conversations 必须是列表');
  } else {
    list.forEach((item, index) => {
      const path = `conversations[${index}]`;
      if (!isRecord(item)) {
        r.errors.push(`${path} 必须是对象`);
        return;
      }
      const platform = item.platform ?? 'lark';
      if (platform !== 'lark' && platform !== 'slack') r.errors.push(`${path}.platform 只能是 lark 或 slack`);
      if (item.id === '*') {
        // Wildcard: every private chat on that platform, discovered as it becomes active.
        const slack = platform === 'slack';
        if (item.kind !== 'p2p') r.errors.push(`${path}：通配条目只支持 kind: p2p，群聊需要逐个列出`);
        if ((slack ? slackAllP2p : allP2p) !== null) r.errors.push(`${path}：每个平台只能有一条通配条目`);
        for (const key of ['name', 'test_bots']) if (item[key] !== undefined) r.errors.push(`${path}：通配条目不能设置 ${key}`);
        const exclude = item.exclude ?? [];
        if (!Array.isArray(exclude) || !exclude.every((value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value))) {
          r.errors.push(`${path}.exclude 必须是会话 ID 列表`);
        }
        const mode = r.mode(item.mode, `${path}.mode`);
        const rule: AllP2pRule = {
          ...(mode === undefined ? {} : { mode }),
          exclude: Array.isArray(exclude) ? exclude.filter((value): value is string => typeof value === 'string') : [],
        };
        if (slack) slackAllP2p = rule;
        else allP2p = rule;
        return;
      }
      if (item.exclude !== undefined) r.errors.push(`${path}.exclude 只能用于通配条目`);
      const id = r.string(item, 'id', `${path}.id`);
      const kind = item.kind;
      if (kind !== 'p2p' && kind !== 'group') r.errors.push(`${path}.kind 只能是 p2p 或 group`);
      const mode = r.mode(item.mode, `${path}.mode`);
      if (conversations.has(id)) r.errors.push(`${path}.id 重复`);
      const testBots = item.test_bots ?? [];
      if (!Array.isArray(testBots) || !testBots.every((bot) => typeof bot === 'string' && /^cli_[A-Za-z0-9]+$/u.test(bot))) {
        r.errors.push(`${path}.test_bots 必须是 App ID 列表（cli_ 开头）`);
      } else if (testBots.length > 0 && kind !== 'group') {
        r.errors.push(`${path}.test_bots 只能用于群聊`);
      }
      const bots = Array.isArray(testBots) ? testBots.filter((bot): bot is string => typeof bot === 'string') : [];
      if (item.name === undefined) unnamed.add(id);
      conversations.set(id, {
        kind: kind === 'group' ? 'group' : 'p2p',
        // Without a name, a placeholder shows until the channel looks up the real one.
        name: r.string(item, 'name', `${path}.name`, kind === 'group' ? '群聊' : '私聊'),
        ...(platform === 'slack' ? { platform: 'slack' as const } : {}),
        ...(mode === undefined ? {} : { mode }),
        ...(bots.length === 0 ? {} : { testBots: bots }),
      });
    });
  }

  const larkProfile = lark.profile;
  if (larkProfile !== undefined && (typeof larkProfile !== 'string' || larkProfile.length === 0)) r.errors.push('lark.profile 必须是非空字符串');

  const config: JarvisConfig = {
    owner: {
      openId: r.string(owner, 'open_id', 'owner.open_id'),
      slackUserId,
      name: r.string(owner, 'name', 'owner.name'),
      aliases,
      profile: typeof profile === 'string' ? profile : '',
      timeZone,
      playbookFile: typeof owner.playbook_file === 'string' && owner.playbook_file.startsWith('/') ? owner.playbook_file : null,
    },
    mode: r.mode(raw.mode ?? 'ask', 'mode') ?? 'ask',
    reportAllDecisions: r.boolean(raw, 'report_all_decisions', 'report_all_decisions', false),
    brain: {
      model: r.string(brain, 'model', 'brain.model', 'deepseek/deepseek-flash'),
      maxTurns: r.number(brain, 'max_turns', 'brain.max_turns', 6, 1, 20),
      timeoutMs: r.number(brain, 'timeout_seconds', 'brain.timeout_seconds', 120, 10, 900) * 1_000,
      thinking: thinking ?? 'low',
      reviewDrafts: r.boolean(brain, 'review_drafts', 'brain.review_drafts', true),
      // Every new batch of messages is routed to its matter (design: matters and asks), so the router is on by
      // default with the brain's model; `off` turns it off and messages then follow the conversation rules.
      routerModel: brain.router === false || brain.router_model === 'off' ? null : brain.router_model === undefined || brain.router_model === null ? r.string(brain, 'model', 'brain.model', 'deepseek/deepseek-flash') : r.string(brain, 'router_model', 'brain.router_model'),
    },
    control: { platform: controlPlatform },
    lark: {
      enabled: larkEnabled,
      cliPath: r.string(lark, 'cli_path', 'lark.cli_path', 'lark-cli'),
      ...(typeof larkProfile === 'string' && larkProfile.length > 0 ? { profile: larkProfile } : {}),
      pollIntervalMs: r.number(lark, 'poll_interval_seconds', 'lark.poll_interval_seconds', 30, 5, 600) * 1_000,
      reactions: r.boolean(lark, 'reactions', 'lark.reactions', false),
    },
    conversations: new WatchedConversations(conversations, allP2p, unnamed, slackAllP2p),
    reply: {
      mark: r.string(reply, 'mark', 'reply.mark', 'Agent Reply'),
      approvalTtlMs: r.number(reply, 'approval_ttl_minutes', 'reply.approval_ttl_minutes', 60, 1, 24 * 60) * minute,
      autoConfidenceThreshold: r.number(reply, 'auto_confidence_threshold', 'reply.auto_confidence_threshold', 0.85, 0.5, 1),
      ownerActiveWindowMs: r.number(reply, 'owner_active_minutes', 'reply.owner_active_minutes', 15, 0, 24 * 60) * minute,
      ackEmoji: r.boolean(reply, 'ack_reaction', 'reply.ack_reaction', false) ? r.string(reply, 'ack_emoji', 'reply.ack_emoji', 'Get') : null,
    },
    retentionMs: r.number(raw, 'retention_days', 'retention_days', 7, 1, 90) * 24 * 60 * minute,
    topics,
    digest: { intervalMs: r.number(digest, 'interval_minutes', 'digest.interval_minutes', 120, 0, 24 * 60) * minute },
    service: {
      // With Slack on, its two tokens come from the Keychain as well (names only are ever logged).
      keychainEnv: [...new Set([
        ...(service.keychain_env === undefined
          ? ['DEEPSEEK_API_KEY']
          : stringList(service.keychain_env, 'service.keychain_env', /^[A-Z][A-Z0-9_]{0,63}$/u, '环境变量名')),
        ...(slackEnabled ? ['SLACK_USER_TOKEN', 'SLACK_APP_TOKEN'] : []),
        ...(controlPlatform === 'slack' ? ['SLACK_BOT_TOKEN'] : []),
      ])],
    },
    slack: {
      enabled: slackEnabled,
      replyMark: slackReplyMark,
      ackEmoji: r.boolean(reply, 'ack_reaction', 'reply.ack_reaction', false) ? r.string(slackSection, 'ack_emoji', 'slack.ack_emoji', 'eyes') : null,
    },
    probes: {
      httpUrls: stringList(probes.http_urls, 'probes.http_urls', /^https?:\/\/[^\s@]+$/u, ' http(s) 地址（不含账号密码）'),
      intervalMs: r.number(probes, 'interval_minutes', 'probes.interval_minutes', 2, 1, 60) * minute,
    },
    log: {
      dir: typeof logDir === 'string' && logDir.startsWith('/') ? logDir : null,
      retentionDays: r.number(log, 'retention_days', 'log.retention_days', 7, 1, 90),
    },
    groups: {
      followUpMs: r.number(groups, 'follow_up_minutes', 'groups.follow_up_minutes', 15, 1, 120) * minute,
      debounceMs: r.number(groups, 'debounce_seconds', 'groups.debounce_seconds', 30, 0, 600) * 1_000,
      directDebounceMs: r.number(groups, 'direct_debounce_seconds', 'groups.direct_debounce_seconds', 5, 0, 600) * 1_000,
    },
    handoff: { defaultMs: r.number(handoff, 'default_hours', 'handoff.default_hours', 6, 1, 168) * 3_600_000 },
    attachments: { maxBytes: r.number(attachments, 'max_mb', 'attachments.max_mb', 50, 1, 1024) * 1024 * 1024 },
    codex: {
      enabled: r.boolean(codex, 'enabled', 'workers.codex.enabled', false),
      binary: r.string(codex, 'binary', 'workers.codex.binary', 'codex'),
      authFile: typeof authFile === 'string' && authFile.startsWith('/') ? authFile : null,
      timeoutMs: r.number(codex, 'timeout_minutes', 'workers.codex.timeout_minutes', 15, 1, 120) * minute,
      model: codexModel,
      reasoningEffort: codexEffort,
      allowFakeIp: r.boolean(codex, 'allow_fake_ip', 'workers.codex.allow_fake_ip', false),
      egressHosts: egress,
      ownerTrusted: { toolPaths, egressHosts: trustedEgress, localRepos },
      fullEnvironment: r.boolean(codex, 'full_environment', 'workers.codex.full_environment', false),
      autoApprove: r.boolean(codex, 'auto_approve', 'workers.codex.auto_approve', false),
      dailyLimit: codex.daily_limit === undefined ? null : r.number(codex, 'daily_limit', 'workers.codex.daily_limit', 50, 1, 1000),
      packageRegistries: codex.package_registries === undefined
        ? ['registry.npmjs.org']
        : stringList(codex.package_registries, 'workers.codex.package_registries', /^[a-z0-9.-]+\.[a-z]{2,}$/u, '域名'),
    },
    defaultWorker: defaultWorkerRaw === 'claude' || defaultWorkerRaw === 'antigravity' ? defaultWorkerRaw : 'codex',
    maxDelegations: r.number(r.section(raw, 'workers'), 'max_delegations', 'workers.max_delegations', 5, 1, 10),
    updateCheck: r.boolean(r.section(raw, 'workers'), 'update_check', 'workers.update_check', true),
    claude: {
      enabled: r.boolean(claudeWorker, 'enabled', 'workers.claude.enabled', false),
      binary: r.string(claudeWorker, 'binary', 'workers.claude.binary', 'claude'),
      timeoutMs: r.number(claudeWorker, 'timeout_minutes', 'workers.claude.timeout_minutes', 20, 1, 120) * minute,
      model: typeof claudeModel === 'string' ? claudeModel : null,
      reasoningEffort: typeof claudeEffort === 'string' && /^(?:low|medium|high|xhigh|max)$/u.test(claudeEffort) ? claudeEffort : null,
      dailyLimit: r.number(claudeWorker, 'daily_limit', 'workers.claude.daily_limit', 30, 1, 500),
      autoApprove: r.boolean(claudeWorker, 'auto_approve', 'workers.claude.auto_approve', false),
    },
    antigravity: {
      enabled: r.boolean(agyWorker, 'enabled', 'workers.antigravity.enabled', false),
      binary: r.string(agyWorker, 'binary', 'workers.antigravity.binary', 'agy'),
      timeoutMs: r.number(agyWorker, 'timeout_minutes', 'workers.antigravity.timeout_minutes', 20, 1, 120) * minute,
      model: typeof agyModel === 'string' ? agyModel : null,
      reasoningEffort: typeof agyEffort === 'string' && /^(?:low|medium|high|xhigh|max)$/u.test(agyEffort) ? agyEffort : null,
      dailyLimit: r.number(agyWorker, 'daily_limit', 'workers.antigravity.daily_limit', 30, 1, 500),
      autoApprove: r.boolean(agyWorker, 'auto_approve', 'workers.antigravity.auto_approve', false),
    },
    workContext: {
      enabled: r.boolean(work, 'enabled', 'work_context.enabled', false),
      projectsDir: typeof projectsDirRaw === 'string' && projectsDirRaw.startsWith('/') ? projectsDirRaw : join(home, '.claude', 'projects'),
      codexSessionsDir: typeof codexDirRaw === 'string' && codexDirRaw.startsWith('/') ? codexDirRaw : join(home, '.codex', 'sessions'),
      days: r.number(work, 'days', 'work_context.days', 14, 1, 30),
    },
    github: {
      ghPath: r.string(github, 'gh_path', 'github.gh_path', 'gh'),
      repos: stringList(github.repos, 'github.repos', /^[A-Za-z0-9_.-]{1,100}\/(?:[A-Za-z0-9_.-]{1,100}|\*)$/u, ' owner/repo 或 owner/* '),
      autoDraftRepos: stringList(github.auto_draft_repos, 'github.auto_draft_repos', /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u, ' owner/repo '),
      allowMergeRepos: stringList(github.allow_merge_repos, 'github.allow_merge_repos', /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u, ' owner/repo '),
      watchMs: r.number(github, 'watch_minutes', 'github.watch_minutes', 0, 0, 24 * 60) * minute,
    },
    forges: [],
    localRepos,
    workflowsDir: typeof workflowsDirRaw === 'string' && workflowsDirRaw.startsWith('/') ? workflowsDirRaw : null,
    mcpServers: [],
  };
  const knownGithub = { has: (repo: string) => matchRepo(config.github.repos, repo) !== null };
  if (config.github.watchMs > 0 && config.github.watchMs < 2 * minute) r.errors.push('github.watch_minutes 至少为 2（0 表示不监视）');
  if (config.github.watchMs > 0 && config.github.repos.length === 0) r.errors.push('github.watch_minutes 需要先在 github.repos 里列出仓库');
  for (const repo of config.github.autoDraftRepos) {
    if (!knownGithub.has(repo)) r.errors.push(`github.auto_draft_repos 中的 ${repo} 不在 github.repos 里`);
  }
  for (const repo of config.github.allowMergeRepos) {
    if (!knownGithub.has(repo)) r.errors.push(`github.allow_merge_repos 中的 ${repo} 不在 github.repos 里`);
  }

  // Parse platform-neutral `forges:` array, or synthesize one from legacy `github:` when absent.
  const forgesRaw = raw.forges;
  if (forgesRaw !== undefined) {
    if (!Array.isArray(forgesRaw)) {
      r.errors.push('forges 必须是列表');
    } else {
      const seenIds = new Set<string>();
      forgesRaw.forEach((item: unknown, index: number) => {
        const path = `forges[${index}]`;
        if (!isRecord(item)) {
          r.errors.push(`${path} 必须是对象`);
          return;
        }
        const id = r.string(item, 'id', `${path}.id`);
        if (id !== '' && !isValidForgeId(id)) r.errors.push(`${path}.id 只能包含小写字母、数字、-、_（1–32 字）`);
        if (seenIds.has(id)) r.errors.push(`${path}.id 重复：${id}`);
        seenIds.add(id);
        const typeRaw = item.type;
        if (typeRaw !== 'github' && typeRaw !== 'gitlab') {
          r.errors.push(`${path}.type 只能是 github 或 gitlab`);
          return;
        }
        const defaultHost = typeRaw === 'gitlab' ? 'gitlab.com' : 'github.com';
        const host = r.string(item, 'host', `${path}.host`, defaultHost);
        if (host !== '' && !/^[a-z0-9.-]+\.[a-z]{2,}(?::\d{1,5})?$/iu.test(host)) r.errors.push(`${path}.host 必须是有效域名`);
        const label = r.string(item, 'label', `${path}.label`, typeRaw === 'gitlab' ? 'GitLab' : 'GitHub');
        const checkList = (value: unknown, fieldPath: string, validator: (v: string) => boolean, hint: string): string[] => {
          if (value === undefined) return [];
          if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && validator(entry))) {
            r.errors.push(`${fieldPath} 必须是${hint}列表`);
            return [];
          }
          return (value as string[]).map((entry) => entry.trim());
        };
        const repos = checkList(item.repos, `${path}.repos`, isValidRepoPattern, '仓库路径或通配（如 owner/repo、org/*、group/**）');
        const autoDraftRepos = checkList(item.auto_draft_repos, `${path}.auto_draft_repos`, isValidRepoName, '仓库路径');
        const allowMergeRepos = checkList(item.allow_merge_repos, `${path}.allow_merge_repos`, isValidRepoName, '仓库路径');
        const watchMs = r.number(item, 'watch_minutes', `${path}.watch_minutes`, 0, 0, 24 * 60) * minute;
        if (watchMs > 0 && watchMs < 2 * minute) r.errors.push(`${path}.watch_minutes 至少为 2（0 表示不监视）`);
        if (watchMs > 0 && repos.length === 0) r.errors.push(`${path}.watch_minutes 需要先在 ${path}.repos 里列出仓库`);
        for (const repo of autoDraftRepos) {
          if (matchRepo(repos, repo) === null) r.errors.push(`${path}.auto_draft_repos 中的 ${repo} 不在 ${path}.repos 里`);
        }
        for (const repo of allowMergeRepos) {
          if (matchRepo(repos, repo) === null) r.errors.push(`${path}.allow_merge_repos 中的 ${repo} 不在 ${path}.repos 里`);
        }
        const entry: ForgeConfig = {
          id,
          type: typeRaw,
          label,
          host,
          ...(typeRaw === 'github' ? { ghPath: r.string(item, 'gh_path', `${path}.gh_path`, 'gh') } : {}),
          ...(typeRaw === 'gitlab' ? { tokenEnv: r.string(item, 'token_env', `${path}.token_env`, 'GITLAB_TOKEN') } : {}),
          repos,
          autoDraftRepos,
          allowMergeRepos,
          watchMs,
        };
        config.forges.push(entry);
      });
    }
    if (config.github.repos.length > 0 && config.forges.some((f) => f.id === 'github')) {
      r.errors.push('不要同时配置 github.repos 和 id 为 github 的 forges 条目，请只保留一处');
    } else if (config.github.repos.length > 0) {
      config.forges.push({
        id: 'github',
        type: 'github',
        label: 'GitHub',
        host: 'github.com',
        ghPath: config.github.ghPath,
        repos: config.github.repos,
        autoDraftRepos: config.github.autoDraftRepos,
        allowMergeRepos: config.github.allowMergeRepos,
        watchMs: config.github.watchMs,
      });
    }
  } else if (config.github.repos.length > 0) {
    config.forges.push({
      id: 'github',
      type: 'github',
      label: 'GitHub',
      host: 'github.com',
      ghPath: config.github.ghPath,
      repos: config.github.repos,
      autoDraftRepos: config.github.autoDraftRepos,
      allowMergeRepos: config.github.allowMergeRepos,
      watchMs: config.github.watchMs,
    });
  }

  // Parse external allowlisted MCP servers mounted into Capability Hub (default empty, Rule 10).
  const mcpRaw = raw.mcp_servers;
  if (mcpRaw !== undefined) {
    if (!Array.isArray(mcpRaw)) {
      r.errors.push('mcp_servers 必须是列表');
    } else {
      const seenMcpIds = new Set<string>();
      const seenMappedToolNames = new Set<string>();
      const envNameRule = /^[A-Z_][A-Z0-9_]{0,63}$/u;
      const toolNameRule = /^[A-Za-z0-9_.-]{1,64}$/u;
      mcpRaw.forEach((item: unknown, index: number) => {
        const path = `mcp_servers[${index}]`;
        if (!isRecord(item)) {
          r.errors.push(`${path} 必须是对象`);
          return;
        }
        const id = r.string(item, 'id', `${path}.id`);
        if (id !== '' && !isValidForgeId(id)) r.errors.push(`${path}.id 只能包含小写字母、数字、-、_（1–32 字）`);
        if (seenMcpIds.has(id)) r.errors.push(`${path}.id 重复：${id}`);
        seenMcpIds.add(id);

        const transportType = item.transport ?? (item.url !== undefined ? 'http' : 'stdio');
        let transport: ExternalMcpServerConfig['transport'] | null = null;
        if (transportType === 'stdio') {
          if (item.auth !== undefined) r.errors.push(`${path}.auth 仅适用于 http 传输`);
          const command = r.string(item, 'command', `${path}.command`);
          const argsRaw = item.args ?? [];
          if (!Array.isArray(argsRaw) || !argsRaw.every((a) => typeof a === 'string')) {
            r.errors.push(`${path}.args 必须是字符串列表`);
          }
          const envKeys = stringList(item.env_keys, `${path}.env_keys`, envNameRule, '环境变量名');
          transport = {
            transport: 'stdio',
            command,
            args: Array.isArray(argsRaw) ? argsRaw.filter((a): a is string => typeof a === 'string') : [],
            envKeys,
          };
        } else if (transportType === 'http') {
          const url = r.string(item, 'url', `${path}.url`);
          try {
            const parsed = new URL(url);
            if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
              r.errors.push(`${path}.url 必须是 http(s) 地址且不含账号密码`);
            }
          } catch {
            r.errors.push(`${path}.url 必须是有效的 http(s) 地址`);
          }
          const headersEnv: Record<string, string> = {};
          if (item.headers_env !== undefined) {
            if (!isRecord(item.headers_env)) {
              r.errors.push(`${path}.headers_env 必须是「Header 名: 环境变量名」的映射`);
            } else {
              for (const [header, envVar] of Object.entries(item.headers_env)) {
                if (!/^[A-Za-z0-9-]{1,64}$/u.test(header) || typeof envVar !== 'string' || !envNameRule.test(envVar)) {
                  r.errors.push(`${path}.headers_env.${header} 必须是合法环境变量名`);
                } else {
                  headersEnv[header] = envVar;
                }
              }
            }
          }
          let oauthEnvKey: string | undefined;
          if (item.auth !== undefined) {
            if (item.auth !== 'oauth') {
              r.errors.push(`${path}.auth 目前只支持 oauth`);
            } else if (id !== '') {
              oauthEnvKey = oauthKeychainVar(id);
              if (!config.service.keychainEnv.includes(oauthEnvKey)) {
                config.service.keychainEnv.push(oauthEnvKey);
              }
            }
          }
          transport = {
            transport: 'http',
            url,
            headersEnv,
            ...(oauthEnvKey === undefined ? {} : { oauthEnvKey }),
          };
        } else {
          r.errors.push(`${path}.transport 只能是 stdio 或 http`);
        }

        const tools: Record<string, ExternalMcpToolPolicy> = {};
        if (!isRecord(item.tools) || Object.keys(item.tools).length === 0) {
          r.errors.push(`${path}.tools 必须显式列出至少一个允许暴露的工具及风险等级（未声明不暴露）`);
        } else {
          for (const [toolName, policyRaw] of Object.entries(item.tools)) {
            if (!toolNameRule.test(toolName)) {
              r.errors.push(`${path}.tools.${toolName} 不是合法工具名`);
              continue;
            }
            if (id !== '') {
              const mappedName = capabilityToolName(`mcp.${id}.${toolName}`);
              if (mappedName.length > 64) {
                r.errors.push(`${path}.tools.${toolName} 映射后的模型工具名「${mappedName}」超过 64 字符上限`);
                continue;
              }
              if (seenMappedToolNames.has(mappedName)) {
                r.errors.push(`${path}.tools.${toolName} 映射后的模型工具名「${mappedName}」与其他 MCP 工具冲突`);
                continue;
              }
              seenMappedToolNames.add(mappedName);
            }
            if (!isRecord(policyRaw)) {
              r.errors.push(`${path}.tools.${toolName} 必须是对象（需声明 risk: 0 | 1 | 2）`);
              continue;
            }
            const risk = policyRaw.risk;
            if (risk !== 0 && risk !== 1 && risk !== 2) {
              r.errors.push(`${path}.tools.${toolName}.risk 必须显式声明为 0、1 或 2（不允许 L3 或省略）`);
              continue;
            }
            const scopeRaw = policyRaw.scope ?? 'owner';
            if (scopeRaw !== 'owner' && scopeRaw !== 'all') {
              r.errors.push(`${path}.tools.${toolName}.scope 只能是 owner 或 all`);
              continue;
            }
            if (policyRaw.taints !== undefined && typeof policyRaw.taints !== 'boolean') {
              r.errors.push(`${path}.tools.${toolName}.taints 必须是布尔值`);
              continue;
            }
            const taints = policyRaw.taints;
            const description = typeof policyRaw.description === 'string' && policyRaw.description.trim() !== ''
              ? policyRaw.description.trim()
              : undefined;
            tools[toolName] = {
              risk,
              scope: scopeRaw,
              ...(taints === undefined ? {} : { taints }),
              ...(description === undefined ? {} : { description }),
            };
          }
        }
        const timeoutMs = r.number(item, 'timeout_seconds', `${path}.timeout_seconds`, 30, 1, 120) * 1_000;
        if (transport !== null && id !== '') {
          config.mcpServers.push({ id, transport, tools, timeoutMs });
        }
      });
    }
  }
  if (r.errors.length > 0) throw new ConfigError(`配置有误：\n- ${r.errors.join('\n- ')}`);
  return config;
}
