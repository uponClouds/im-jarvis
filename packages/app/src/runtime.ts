import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { resolveModel, PiBrain } from '@im-jarvis/brain';
import { LarkChannel, LarkCli, larkWorkspaceCapabilities, larkWorkspaceCapabilityNames } from '@im-jarvis/channel-lark';
import type { LarkChannelSettings } from '@im-jarvis/channel-lark';
import { messageIdOf, SlackApi, SlackChannel, SlackOwnerChat, slackWorkspaceCapabilities, slackWorkspaceCapabilityNames, SocketMode } from '@im-jarvis/channel-slack';
import {
  buildAuthorizationUrl,
  createMcpTransport,
  discoverOAuthMetadata,
  exchangeOAuthCode,
  externalMcpCapabilities,
  generatePkce,
  Hub,
  oauthKeychainVar,
  registerOAuthClient,
  resolveMcpPreset,
  serializeOAuthTokenBundle,
  startLoopbackOAuthCallback,
} from '@im-jarvis/hub';
import type { McpOAuthTokenBundle, McpToolTransport } from '@im-jarvis/hub';
import {
  AttachmentArchive,
  eraseCapability,
  Engine,
  forgeCapabilities,
  jarvisStatusCapability,
  matchRepo,
  RoutedChannel,
  RoutedForge,
  toolCapabilities,
} from '@im-jarvis/kernel';
import type {
  Brain,
  Capability,
  Channel,
  ConfigEditor,
  EngineConfig,
  ForgePlugin,
  LearnedPlaybook,
  Logger,
  ProposedChange,
  RepoSnapshot,
  Store,
  ToolDeps,
  UpdatableTool,
  Worker,
  WorkflowSpec,
} from '@im-jarvis/kernel';
import { GhCli, GitHubForge } from '@im-jarvis/provider-github';
import { antigravitySessions, claudeSessions, codexSessions, combineSessions, recentTurns, recentWorkProjects, workSearchCapability } from '@im-jarvis/provider-work';
import type { WorkSession } from '@im-jarvis/provider-work';
import { AntigravityWorker, jarvisConversations } from '@im-jarvis/worker-antigravity';
import { ClaudeWorker } from '@im-jarvis/worker-claude';
import { imConversationImageCapability, imConversationReadCapability, imConversationsCapability, imGrantedReadCapability, imHistoryCapability } from '@im-jarvis/provider-im';
import { codexEgressHosts, probeWorkerPath } from '@im-jarvis/sandbox';
import { codexModelSettings, CodexLogin, CodexWorker } from '@im-jarvis/worker-codex';
import type { JarvisConfig } from './config.ts';
import { fileConfigEditor } from './configEdit.ts';
import { cachedWorkerCapabilities } from './capabilitiesCatalog.ts';
import { localGitSnapshot } from './git.ts';
import { learnedPlaybookFile, playbookReader } from './playbook.ts';
import { ConfigReloader } from './reload.ts';
import { fillFromKeychain, writeKeychain } from './service.ts';
import { loadWorkflowsFromDir } from './workflows.ts';

/** Platform-neutral forge capabilities; granted only when at least one forge repo is configured. */
const forgeReadCapabilities = ['forge.issue.read', 'forge.branches.list', 'forge.change.list', 'forge.change.checks'];

function hasForgeRepos(config: JarvisConfig): boolean {
  return config.forges.some((forge) => forge.repos.length > 0);
}

function hasMergeRepos(config: JarvisConfig): boolean {
  return config.forges.some((forge) => forge.allowMergeRepos.length > 0);
}

function configuredRepos(config: JarvisConfig): string[] {
  const counts = new Map<string, number>();
  for (const forge of config.forges) {
    for (const repo of forge.repos) {
      const key = repo.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const out: string[] = [];
  const plainPatterns: string[] = [];
  for (const forge of config.forges) {
    for (const repo of forge.repos) {
      plainPatterns.push(repo);
      out.push((counts.get(repo.toLowerCase()) ?? 0) > 1 ? `${forge.id}:${repo}` : repo);
    }
  }
  for (const localRepo of Object.keys(config.localRepos)) {
    if (matchRepo(plainPatterns, localRepo) === null) out.push(localRepo);
  }
  return out;
}

function forgePollIntervalMs(config: JarvisConfig): number {
  const intervals = config.forges.map((forge) => forge.watchMs).filter((ms) => ms > 0);
  return intervals.length === 0 ? 0 : Math.min(...intervals);
}

/** Builds a `RoutedForge` from configured forges (`github` active; `gitlab` reserved). */
export function createForgeRegistry(config: JarvisConfig, options: { gh?: GhCli; log?: Logger } = {}): RoutedForge<ForgePlugin> | undefined {
  const plugins: ForgePlugin[] = [];
  for (const entry of config.forges) {
    if (entry.repos.length === 0) continue;
    if (entry.type === 'github') {
      const gh = entry.id === 'github' && options.gh !== undefined
        ? options.gh
        : new GhCli({ path: entry.ghPath ?? 'gh', host: entry.host });
      plugins.push(new GitHubForge({
        id: entry.id,
        label: entry.label,
        host: entry.host,
        gh,
        repos: entry.repos,
        autoDraftRepos: entry.autoDraftRepos,
        allowMergeRepos: entry.allowMergeRepos,
      }));
    } else {
      options.log?.warn('forge.plugin_not_installed', { id: entry.id, type: entry.type });
    }
  }
  if (plugins.length === 0) return undefined;
  return new RoutedForge(plugins, {
    ...(options.log === undefined ? {} : { onError: (id, error) => options.log?.warn('forge.notifications_failed', { forge: id, error: String(error) }) }),
  });
}

/** The brain may also ask for `forge.change.ready` (and `forge.change.merge` when allow_merge_repos is set), both always L2. */
export function brainGrant(config: JarvisConfig, extraMcpBrainGrants: readonly string[] = []): string[] {
  return [
    'im.history.read',
    ...(hasForgeRepos(config) ? [...forgeReadCapabilities, 'forge.change.ready', ...(hasMergeRepos(config) ? ['forge.change.merge'] : [])] : []),
    ...workGrant(config),
    ...extraMcpBrainGrants,
  ];
}

/** The owner's Claude Code sessions, only when the owner enabled them. */
const workGrant = (config: JarvisConfig): string[] => (config.workContext.enabled ? ['work.sessions.search'] : []);

/** Resolves a command name against PATH (or returns an absolute path as is). */
export function findExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = command.includes('/') ? [command] : (env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, command));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

/** Owner tasks (private chat with the bot) read across watched conversations; colleague tasks never get these. */
const ownerReadCapabilities = ['im.conversations.list', 'im.conversation.read', 'im.conversation.image', 'jarvis.status'];

export function ownerGrant(config: JarvisConfig, extraMcpOwnerGrants: readonly string[] = []): string[] {
  return [
    ...ownerReadCapabilities,
    ...(config.lark.enabled ? larkWorkspaceCapabilityNames : []),
    ...(config.slack.enabled ? slackWorkspaceCapabilityNames : []),
    ...(hasForgeRepos(config) ? [...forgeReadCapabilities, 'forge.change.ready', ...(hasMergeRepos(config) ? ['forge.change.merge'] : [])] : []),
    ...workGrant(config),
    ...extraMcpOwnerGrants,
  ];
}

export function engineConfig(
  config: JarvisConfig,
  workflows: readonly WorkflowSpec[] = [],
  mcpGrants: { owner?: readonly string[]; brain?: readonly string[] } = {},
): EngineConfig {
  return {
    owner: { id: config.owner.openId, name: config.owner.name, aliases: config.owner.aliases },
    controlPlatform: config.control.platform,
    mode: config.mode,
    conversations: config.conversations,
    reportAllDecisions: config.reportAllDecisions,
    approvalTtlMs: config.reply.approvalTtlMs,
    autoConfidenceThreshold: config.reply.autoConfidenceThreshold,
    ownerActiveWindowMs: config.reply.ownerActiveWindowMs,
    historyWindowMs: 24 * 3_600_000,
    retentionMs: config.retentionMs,
    ...(config.reply.ackEmoji === null ? {} : { ackEmoji: config.reply.ackEmoji }),
    ...(config.slack.ackEmoji === null ? {} : { slackAckEmoji: config.slack.ackEmoji }),
    groupFollowUpMs: config.groups.followUpMs,
    handoffDefaultMs: config.handoff.defaultMs,
    attachmentMaxBytes: config.attachments.maxBytes,
    digestIntervalMs: config.digest.intervalMs,
    groupDebounceMs: config.groups.debounceMs,
    groupDirectDebounceMs: config.groups.directDebounceMs,
    ...(config.owner.timeZone === null ? {} : { timeZone: config.owner.timeZone }),
    maxClarifyRounds: 3,
    replyMark: config.reply.mark,
    brainGrant: brainGrant(config, mcpGrants.brain ?? []),
    // Replies drawing on the owner's own work go to the owner first.
    ...(config.workContext.enabled ? { approvalCapabilities: workGrant(config) } : {}),
    ownerGrant: ownerGrant(config, mcpGrants.owner ?? []),
    concurrency: 2,
    loopBreaker: { maxReplies: 4, windowMs: 10 * 60_000, pauseMs: 30 * 60_000 },
    defaultWorker: config.defaultWorker,
    workerDailyLimits: {
      ...(config.codex.dailyLimit === null ? {} : { codex: config.codex.dailyLimit }),
      ...(config.claude.enabled ? { claude: config.claude.dailyLimit } : {}),
      ...(config.antigravity.enabled ? { antigravity: config.antigravity.dailyLimit } : {}),
    },
    repos: configuredRepos(config),
    ...(forgePollIntervalMs(config) > 0 ? { forgePollMs: forgePollIntervalMs(config), githubPollMs: forgePollIntervalMs(config) } : {}),
    ...(config.codex.enabled && config.codex.fullEnvironment ? { fullEnvironment: true } : {}),
    // Per assistant: the brain approves harmless local actions only where the owner switched it on.
    autoLocal: [
      ...(config.codex.enabled && config.codex.autoApprove ? ['codex'] : []),
      ...(config.claude.enabled && config.claude.autoApprove ? ['claude'] : []),
      ...(config.antigravity.enabled && config.antigravity.autoApprove ? ['antigravity'] : []),
    ],
    probeIntervalMs: config.probes.intervalMs,
    probeUrls: config.probes.httpUrls,
    maxDelegations: config.maxDelegations,
    workerTimeoutMs: config.codex.timeoutMs,
    workerTimeoutsMs: { claude: config.claude.timeoutMs, ...(config.antigravity.enabled ? { antigravity: config.antigravity.timeoutMs } : {}) },
    ...(config.updateCheck && updatableTools(config).length > 0 ? { toolUpdateCheck: true } : {}),
    ...(workflows.length === 0 ? {} : { workflows }),
  };
}

export interface Components {
  store: Store;
  channel: Channel;
  brain: Brain;
  log: Logger;
  workers?: readonly Worker[];
  gh?: GhCli;
  now?: () => number;
  newId?: () => string;
  /** The config in force after reloads; defaults to the config the engine was created with. */
  currentConfig?: () => JarvisConfig;
  /** Writes watched conversations into the config file on the owner's card approval. */
  configEditor?: ConfigEditor;
  /** The owner's playbook, read each round. */
  playbook?: () => string | null;
  /** Notes Jarvis learned, kept next to the playbook. */
  learnedPlaybook?: LearnedPlaybook;
  /** Where workers keep per-work-item state (Antigravity's own conversations are left out of the owner's search). */
  workdirRoot?: string;
  /** Where files workers deliver are taken in and archived (DESIGN-FILES.md); no delivery directory when absent. */
  attachmentRoot?: string;
  /** Loaded declarative workflows (`workflows/*.yaml`), empty when none are configured. */
  workflows?: readonly WorkflowSpec[];
  /** Extra Hub capabilities (e.g. external allowlisted MCP tools) and their grants. */
  externalMcp?: { capabilities: readonly Capability[]; ownerGrants: readonly string[]; brainGrants: readonly string[] };
  /** Internal hook for live hot-reload of external MCP capabilities on the Hub. */
  onHub?: (hub: Hub) => void;
}

function defaultMcpTransportFactory(log: Logger): (serverCfg: JarvisConfig['mcpServers'][number]) => McpToolTransport {
  return (serverCfg) => createMcpTransport(serverCfg, process.env, {
    onOAuthTokenRefreshed: async (envKey: string, bundle: McpOAuthTokenBundle) => {
      const serialized = serializeOAuthTokenBundle(bundle);
      process.env[envKey] = serialized;
      try {
        await writeKeychain(envKey, serialized);
        log.info('mcp.oauth_refreshed', { server: serverCfg.id, envKey });
      } catch (error) {
        log.warn('mcp.oauth_refresh_save_failed', { server: serverCfg.id, envKey, error: String(error) });
      }
    },
  });
}

/**
 * Connects to all configured `mcp_servers` (fault-isolated per server) and
 * collects ONLY explicitly allowlisted tools for Hub registration.
 */
export async function connectExternalMcpServers(
  config: JarvisConfig,
  log: Logger,
  signal: AbortSignal,
  transportFactory?: (serverCfg: JarvisConfig['mcpServers'][number]) => McpToolTransport,
): Promise<{
  capabilities: Capability[];
  ownerGrants: string[];
  brainGrants: string[];
  close: () => Promise<void>;
}> {
  const makeTransport = transportFactory ?? defaultMcpTransportFactory(log);
  const transports: McpToolTransport[] = [];
  const capabilities: Capability[] = [];
  const ownerGrants: string[] = [];
  const brainGrants: string[] = [];
  await Promise.allSettled(config.mcpServers.map(async (serverCfg) => {
    const transport = makeTransport(serverCfg);
    try {
      const loaded = await externalMcpCapabilities(serverCfg, transport, signal);
      transports.push(transport);
      capabilities.push(...loaded.capabilities);
      ownerGrants.push(...loaded.ownerGrants);
      brainGrants.push(...loaded.brainGrants);
      if (loaded.missingTools.length > 0) {
        log.warn('mcp.missing_tools', { server: serverCfg.id, missing: loaded.missingTools });
      }
      log.info('mcp.connected', { server: serverCfg.id, tools: loaded.capabilities.length });
    } catch (error) {
      await transport.close().catch(() => undefined);
      log.warn('mcp.connect_failed', { server: serverCfg.id, error: String(error) });
    }
  }));
  return {
    capabilities,
    ownerGrants,
    brainGrants,
    close: async () => {
      await Promise.allSettled(transports.map((t) => t.close()));
    },
  };
}

/** Wires the kernel to its plugins. The only place that knows every package. */
export function createEngine(config: JarvisConfig, components: Components): Engine {
  const { store, log } = components;
  const now = components.now ?? Date.now;
  const current = () => components.currentConfig?.() ?? config;
  const timeZone = () => current().owner.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const capabilities: Capability[] = [
    eraseCapability(imHistoryCapability({
      source: (conversationId, sinceMs, limit) => store.recentMessages(conversationId, sinceMs, limit),
      ownerId: config.owner.openId,
      now,
      timeZone,
    })),
  ];
  // The owner's Claude Code and Codex sessions (and Antigravity's, when it works for Jarvis),
  // for the brain's search and the kernel's check of a delegation's session.
  const workSessions: (sinceMs: number) => WorkSession[] = combineSessions(
    claudeSessions(config.workContext.projectsDir),
    codexSessions(config.workContext.codexSessionsDir),
    ...(config.antigravity.enabled ? [antigravitySessionSource(components.workdirRoot)] : []),
  );
  const directory = () => current().conversations.entries().map(([id, conversation]) => ({
    id,
    name: conversation.name,
    kind: conversation.kind,
    platform: conversation.platform ?? 'lark',
  }));
  // Weekly update offers (granted to the kernel's check only; the update itself is L2).
  if (config.updateCheck && updatableTools(config).length > 0) capabilities.push(...toolCapabilities(updatableTools(config), toolDeps()).map((capability) => eraseCapability(capability)));
  const remoteHistory = async (input: { conversationId: string; sinceMs: number; signal: AbortSignal }) =>
    await components.channel.history(input);
  const cacheHistory = (messages: readonly { id: string }[]) => {
    const receivedAt = now();
    for (const message of messages) {
      if (store.getMessage(message.id) === null) store.upsertMessage(message as Parameters<Store['upsertMessage']>[0], receivedAt, false);
    }
  };
  capabilities.push(
    eraseCapability(imConversationsCapability({ conversations: directory })),
    eraseCapability(imConversationReadCapability({
      conversations: directory,
      source: (conversationId, sinceMs, limit) => store.recentMessages(conversationId, sinceMs, limit),
      remote: remoteHistory,
      onFetched: cacheHistory,
      ownerId: config.owner.openId,
      now,
      timeZone,
    })),
    ...(components.channel.downloadImage === undefined ? [] : [eraseCapability(imConversationImageCapability({
      conversations: directory,
      source: (conversationId, sinceMs, limit) => store.recentMessages(conversationId, sinceMs, limit),
      now,
      download: async (input) => await (components.channel.downloadImage?.(input) ?? Promise.reject(new Error('no image download'))),
    }))]),
    // Granted by the kernel only to a task the owner allowed on a card, and only for those conversations.
    eraseCapability(imGrantedReadCapability({
      conversations: directory,
      source: (conversationId, sinceMs, limit) => store.recentMessages(conversationId, sinceMs, limit),
      remote: remoteHistory,
      onFetched: cacheHistory,
      ownerId: config.owner.openId,
      now,
      timeZone,
    })),
    ...(config.workContext.enabled
      ? [eraseCapability(workSearchCapability({ sessions: workSessions, now, maxDays: config.workContext.days, timeZone }))]
      : []),
    eraseCapability(jarvisStatusCapability({
      store,
      mode: () => current().mode,
      label: (conversationId) => {
        const conversation = current().conversations.get(conversationId);
        if (conversation === undefined) return '你与 Jarvis 的私聊';
        return conversation.platform === 'slack' ? `Slack · ${conversation.name}` : conversation.name;
      },
      now,
    })),
    ...(config.lark.enabled
      ? larkWorkspaceCapabilities(new LarkCli({
        path: config.lark.cliPath,
        ...(config.lark.profile === null ? {} : { profile: config.lark.profile }),
      }))
      : []),
    ...(config.slack.enabled && typeof process.env.SLACK_USER_TOKEN === 'string' && process.env.SLACK_USER_TOKEN.trim() !== ''
      ? slackWorkspaceCapabilities({ api: new SlackApi({ token: process.env.SLACK_USER_TOKEN }), timeZone })
      : []),
  );
  const forge = createForgeRegistry(config, { ...(components.gh === undefined ? {} : { gh: components.gh }), log });
  if (forge !== undefined) {
    capabilities.push(...forgeCapabilities({
      forge,
      changes: (id) => {
        const stored = store.getChange(id);
        return stored === null ? null : { contentHash: stored.contentHash, change: stored.payload as ProposedChange };
      },
    }));
  }
  if (components.externalMcp !== undefined) {
    capabilities.push(...components.externalMcp.capabilities);
  }
  const hub = new Hub({
    capabilities,
    mode: (ctx) => current().conversations.get(ctx.conversationId)?.mode ?? current().mode,
    audit: (type, taskId, data) => store.audit(type, taskId, data, now()),
  });
  components.onHub?.(hub);
  let cachedProjects: { at: number; names: string[] } | null = null;
  const recentProjects = (): readonly string[] => {
    const t = now();
    if (cachedProjects !== null && t - cachedProjects.at < 60_000) return cachedProjects.names;
    const names = recentWorkProjects(workSessions(t - config.workContext.days * 86_400_000));
    cachedProjects = { at: t, names };
    return names;
  };
  return new Engine({
    store,
    channel: components.channel,
    brain: components.brain,
    hub,
    ...(components.workers === undefined ? {} : { workers: components.workers }),
    ...(config.workContext.enabled ? {
      workSessions: {
        find: (id: string) => {
          const session = workSessions(now() - config.workContext.days * 86_400_000).find((candidate) => candidate.id === id);
          return session === undefined ? null : { source: session.source, cwd: session.cwd, title: session.title };
        },
        recentProjects,
      },
    } : {}),
    ...(forge === undefined ? {} : { forge }),
    ...(components.attachmentRoot === undefined ? {} : { attachments: new AttachmentArchive(components.attachmentRoot) }),
    ...(components.configEditor === undefined ? {} : { configEditor: components.configEditor }),
    probeMcp: async (target, signal) => {
      const transport = createMcpTransport({
        id: 'probe',
        transport: target.transport === 'stdio'
          ? { transport: 'stdio', command: target.command ?? '', args: target.args ?? [], envKeys: target.envKeys ?? [] }
          : { transport: 'http', url: target.url ?? '', headersEnv: target.headersEnv ?? {} },
        tools: {},
        timeoutMs: target.timeoutMs,
      });
      try {
        return await transport.listTools(signal);
      } finally {
        await transport.close().catch(() => undefined);
      }
    },
    mcpOnboarding: {
      resolvePreset: (nameOrId) => {
        const preset = resolveMcpPreset(nameOrId);
        return preset === null ? null : { id: preset.id, label: preset.label, url: preset.url };
      },
      startOAuth: async ({ id, url, wwwAuthenticate, signal }) => {
        const meta = await discoverOAuthMetadata(url, wwwAuthenticate, signal);
        if (meta.registrationEndpoint === undefined) {
          throw new Error('该 MCP 授权服务器未提供动态客户端注册（registration_endpoint），暂不支持零配置 OAuth');
        }
        const state = randomBytes(24).toString('base64url');
        const pkce = generatePkce();
        const callback = await startLoopbackOAuthCallback({ expectedState: state, ttlMs: 5 * 60_000, signal });
        let reg: { clientId: string; clientSecret?: string };
        try {
          reg = await registerOAuthClient(meta.registrationEndpoint, callback.redirectUri, signal);
        } catch (error) {
          callback.close();
          throw error;
        }
        const scope = meta.scopesSupported !== undefined && meta.scopesSupported.length > 0
          ? meta.scopesSupported.join(' ')
          : undefined;
        const authorizationUrl = buildAuthorizationUrl({
          authorizationEndpoint: meta.authorizationEndpoint,
          clientId: reg.clientId,
          redirectUri: callback.redirectUri,
          state,
          codeChallenge: pkce.codeChallenge,
          resource: meta.resource,
          ...(scope === undefined ? {} : { scope }),
        });
        return {
          authorizationUrl,
          cancel: () => callback.close(),
          waitForCompletion: async () => {
            const code = await callback.waitForCode;
            const bundle = await exchangeOAuthCode({
              tokenEndpoint: meta.tokenEndpoint,
              clientId: reg.clientId,
              ...(reg.clientSecret === undefined ? {} : { clientSecret: reg.clientSecret }),
              code,
              redirectUri: callback.redirectUri,
              codeVerifier: pkce.codeVerifier,
              resource: meta.resource,
              signal,
            });
            const probeTransport = createMcpTransport({
              id,
              transport: { transport: 'http', url, headersEnv: {} },
              tools: {},
              timeoutMs: 20_000,
            }, process.env, { oauthToken: bundle });
            let tools: { name: string; description?: string }[];
            try {
              tools = await probeTransport.listTools(AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
            } finally {
              await probeTransport.close().catch(() => undefined);
            }
            const envKey = oauthKeychainVar(id);
            return {
              tools,
              saveToken: async () => {
                const serialized = serializeOAuthTokenBundle(bundle);
                await writeKeychain(envKey, serialized);
                process.env[envKey] = serialized;
              },
            };
          },
        };
      },
    },
    ...(components.playbook === undefined ? {} : { playbook: components.playbook }),
    ...(components.learnedPlaybook === undefined ? {} : { learnedPlaybook: components.learnedPlaybook }),
    workerCapabilities: cachedWorkerCapabilities(() => {
      const cfg = current();
      return {
        home: process.env.HOME ?? homedir(),
        claudeEnabled: cfg.claude.enabled,
        codexFullEnv: cfg.codex.enabled && cfg.codex.fullEnvironment,
        antigravityEnabled: cfg.antigravity.enabled,
      };
    }, 5 * 60_000, now),
    ...(config.probes.httpUrls.length === 0 ? {} : { http: { status: async (url: string, signal: AbortSignal) => await httpStatus(url, signal) } }),
    config: engineConfig(
      config,
      components.workflows ?? [],
      components.externalMcp === undefined ? {} : { owner: components.externalMcp.ownerGrants, brain: components.externalMcp.brainGrants },
    ),
    now,
    newId: components.newId ?? randomUUID,
    log,
  });
}

/** The Lark channel settings that follow config reloads. */
export function larkChannelSettings(config: JarvisConfig): LarkChannelSettings {
  // Lark reads, searches and names only its own conversations; the others belong to their platform's channel.
  const lark = [...config.conversations.listed].filter(([, entry]) => (entry.platform ?? 'lark') === 'lark');
  const isLark = new Set(lark.map(([conversationId]) => conversationId));
  const unnamed = config.conversations.unnamed().filter((conversationId) => isLark.has(conversationId));
  return {
    conversations: lark.map(([conversationId]) => conversationId),
    replyMark: config.reply.mark,
    ...(config.conversations.allP2p === null
      ? {}
      : { allP2p: { onDiscovered: (conversationId: string, name: string) => config.conversations.discover(conversationId, name) } }),
    ...(unnamed.length === 0
      ? {}
      : { unnamed: { conversationIds: unnamed, onNamed: (conversationId: string, name: string) => config.conversations.name(conversationId, name) } }),
    // Topic replies that @ the owner are found by search; groups only, private chats have no topics to miss.
    atMeSearch: { conversationIds: lark.filter(([, entry]) => entry.kind === 'group').map(([conversationId]) => conversationId) },
  };
}

/**
 * One GET for a condition wait, on a URL the owner allowlisted: the status
 * code only (redirects not followed, body discarded), or null when unreachable.
 */
export async function httpStatus(url: string, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<number | null> {
  try {
    const response = await fetcher(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  } catch {
    return null;
  }
}

/**
 * The kernel's one channel over every chat platform (DESIGN-SLACK.md 5.1):
 * Lark unless switched off (null), Slack once it is set up. Routing follows
 * the current config, so a reload that moves or adds conversations takes
 * effect at once; the owner's Slack ID is known to the kernel by their Lark
 * ID. The owner's chat with the bot is in no list, so Slack's own ID shapes
 * decide where the config does not.
 */
export function routedChannel(lark: Channel | null, store: Store, config: () => JarvisConfig, slack?: Channel | null, log?: Logger): RoutedChannel {
  const platformOf = (conversationId: string) => config().conversations.get(conversationId)?.platform ?? (/^[CDG][A-Z0-9]{6,}$/u.test(conversationId) ? 'slack' : 'lark');
  const slackOwner = config().owner.slackUserId;
  return new RoutedChannel({
    ...(lark === null ? {} : { lark }),
    ...(slack === undefined || slack === null ? {} : { others: { slack } }),
    control: config().control.platform,
    platformOf,
    platformOfMessage: (messageId) => {
      // A Slack message ID carries its channel; Lark's never have a slash.
      if (messageIdOf(messageId) !== null) return 'slack';
      const message = store.getMessage(messageId);
      return message === null || messageId.startsWith('om_') ? 'lark' : platformOf(message.conversationId);
    },
    ownerAliases: new Map(slackOwner === null ? [] : [[slackOwner, config().owner.openId]]),
    ...(log === undefined ? {} : { onError: (platform, error) => log.error('channel.platform_failed', { platform, error: String(error) }) }),
  });
}

/**
 * The owner's chat with the bot on Slack (DESIGN-SLACK.md 9), when the
 * controls are there and the bot token is in the environment; otherwise null.
 */
export function createSlackOwnerChat(config: JarvisConfig, store: Store, log: Logger, env: NodeJS.ProcessEnv = process.env): SlackOwnerChat | null {
  const ownerId = config.owner.slackUserId;
  if (config.control.platform !== 'slack' || ownerId === null) return null;
  const token = env.SLACK_BOT_TOKEN;
  if (token === undefined || token === '') {
    log.error('slack.bot_token_missing', {});
    return null;
  }
  return new SlackOwnerChat({
    api: new SlackApi({ token }),
    ownerId,
    state: { get: (key) => store.getSetting(key), set: (key, value) => store.setSetting(key, value) },
    warn: (event, data) => log.warn(event, data),
  });
}

/**
 * The Slack channel (DESIGN-SLACK.md 5.2) when Slack is switched on and both
 * tokens are in the environment (filled from the Keychain); otherwise null,
 * and Lark runs on alone. Tokens never reach a log: errors carry Slack's codes.
 */
export function createSlackChannel(
  config: JarvisConfig,
  store: Store,
  log: Logger,
  current: () => JarvisConfig,
  env: NodeJS.ProcessEnv = process.env,
): SlackChannel | null {
  if (!config.slack.enabled) return null;
  const userToken = env.SLACK_USER_TOKEN;
  const appToken = env.SLACK_APP_TOKEN;
  if (userToken === undefined || userToken === '' || appToken === undefined || appToken === '') {
    log.error('slack.tokens_missing', {});
    return null;
  }
  const app = new SlackApi({ token: appToken });
  const warn = (event: string, data: Record<string, unknown>) => log.warn(event, data);
  const owner = createSlackOwnerChat(config, store, log, env);
  return new SlackChannel({
    api: new SlackApi({ token: userToken }),
    ...(owner === null ? {} : { owner }),
    socket: new SocketMode({
      openConnection: async (signal) => {
        const data = await app.call('apps.connections.open', {}, signal);
        if (typeof data.url !== 'string') throw new Error('slack apps.connections.open: no url');
        return data.url;
      },
      warn,
    }),
    watched: () => current().conversations.entries().filter(([, conversation]) => conversation.platform === 'slack').map(([id]) => id),
    cursors: { get: (key) => store.getSetting(key), set: (key, value) => store.setSetting(key, value) },
    now: Date.now,
    warn,
    info: (event, data) => log.info(event, data),
    replyMark: config.slack.replyMark,
    threadOf: (messageId) => store.getMessage(messageId)?.threadId ?? null,
    // Every Slack DM, when the config has `{ id: '*', kind: p2p, platform: slack }` (read afresh, so a reload applies).
    dms: {
      enabled: () => current().conversations.slackAllP2p !== null,
      discover: (conversationId, name) => current().conversations.discover(conversationId, name, 'slack'),
    },
  });
}

/** What a Slack reply looks like, in Markdown as the brain writes it. */
const slackSample = [
  '这是一条**测试消息**，用来看 Jarvis 在 Slack 上回复的样子。',
  '',
  '## 格式示例',
  '- 列表项：PR 已合入，*斜体*与~~删除线~~',
  '- 链接：[Slack 文档](https://docs.slack.dev)',
  '- 代码：`pnpm check`',
].join('\n');

/**
 * `jarvis slack-test`: the sample reply, sent exactly as Jarvis sends replies,
 * to the owner's own DM with themself (only they see it). Returns that DM.
 */
export async function postSlackSample(
  api: { paginate(method: string, params: Record<string, string | number | boolean | undefined>, key: string, signal: AbortSignal): AsyncIterable<unknown> },
  channel: { reply(input: { conversationId: string; text: string; idempotencyKey: string; signal: AbortSignal }): Promise<{ messageId: string }> },
  ownerSlackId: string,
  signal: AbortSignal,
): Promise<string> {
  let self: string | null = null;
  for await (const item of api.paginate('users.conversations', { types: 'im', limit: 200 }, 'channels', signal)) {
    const dm = item as { id?: unknown; user?: unknown };
    if (dm.user === ownerSlackId && typeof dm.id === 'string') {
      self = dm.id;
      break;
    }
  }
  if (self === null) throw new Error('没有找到你和自己的 Slack 私聊：在 Slack 里给自己发一条消息后再试');
  await channel.reply({ conversationId: self, text: slackSample, idempotencyKey: randomUUID(), signal });
  return self;
}

export function createLarkChannel(config: JarvisConfig, store: Store, log: Logger): LarkChannel {
  return new LarkChannel({
    cli: new LarkCli({ path: config.lark.cliPath, ...(config.lark.profile === undefined ? {} : { profile: config.lark.profile }) }),
    ownerId: config.owner.openId,
    ...larkChannelSettings(config),
    cursors: { get: (key) => store.getSetting(key), set: (key, value) => store.setSetting(key, value) },
    now: Date.now,
    pollIntervalMs: config.lark.pollIntervalMs,
    reactions: config.lark.reactions,
    warn: (event, data) => log.warn(event, data),
  });
}

/** Where agy keeps its conversation indexes: the desktop app's and the CLI's. */
export function antigravityIndexes(home = process.env.HOME ?? homedir()): string[] {
  return [join(home, '.gemini', 'antigravity', 'conversation_summaries.db'), join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')];
}

/** The owner's Antigravity conversations (read-only), without those Jarvis keeps for its own work. */
export function antigravitySessionSource(workdirRoot?: string, home?: string): (sinceMs: number) => WorkSession[] {
  return antigravitySessions({
    databases: antigravityIndexes(home),
    exclude: () => (workdirRoot === undefined ? new Set<string>() : jarvisConversations(workdirRoot)),
  });
}

/** A conversation's title and latest turns, to start Antigravity's work with (agy cannot open the owner's conversation). */
export function antigravityBackground(sessions: (sinceMs: number) => WorkSession[]): (id: string) => { title: string | null; turns: string } | null {
  return (id) => {
    const session = sessions(0).find((candidate) => candidate.id === id);
    return session === undefined ? null : { title: session.title, turns: recentTurns(session) };
  };
}

function snapshotViaForge(forge: RoutedForge<ForgePlugin>): (repo: string, dir: string, signal: AbortSignal) => Promise<RepoSnapshot> {
  return async (repo, dir, signal) => {
    const resolved = forge.resolveRepo(repo);
    if (resolved.status !== 'ok') throw new Error(`repository not allowed: ${repo}`);
    return await resolved.forge.snapshotRepo({ repo: resolved.repo, dir, signal });
  };
}

/** agy with the owner's own setup and login (the CLI's own, never read here); the owner's conversations are only read. */
export function createAntigravityWorker(config: JarvisConfig, workdirRoot?: string): AntigravityWorker {
  const binary = findExecutable(config.antigravity.binary, { ...process.env, PATH: `${process.env.PATH ?? ''}:${join(process.env.HOME ?? homedir(), '.local', 'bin')}` });
  if (binary === null) throw new Error(`找不到 agy（${config.antigravity.binary}）`);
  const forge = createForgeRegistry(config);
  return new AntigravityWorker({
    binary,
    timeoutMs: config.antigravity.timeoutMs,
    ...(config.antigravity.model === null ? {} : { model: config.antigravity.model }),
    ...(config.antigravity.reasoningEffort === null ? {} : { effort: config.antigravity.reasoningEffort }),
    ...(workdirRoot === undefined ? {} : { workdirRoot }),
    background: antigravityBackground(antigravitySessionSource(workdirRoot)),
    localRepos: config.localRepos,
    ...(forge === undefined ? {} : { snapshot: async (repo: string, dir: string, signal: AbortSignal) => { await snapshotViaForge(forge)(repo, dir, signal); } }),
  });
}

/** Claude Code with the owner's own setup (settings, MCP servers, plugins, login: the CLI's own, never read here). */
export function createClaudeWorker(config: JarvisConfig, workdirRoot?: string): ClaudeWorker {
  const binary = findExecutable(config.claude.binary, { ...process.env, PATH: `${process.env.PATH ?? ''}:${join(process.env.HOME ?? homedir(), '.local', 'bin')}` });
  if (binary === null) throw new Error(`找不到 claude（${config.claude.binary}）`);
  const forge = createForgeRegistry(config);
  return new ClaudeWorker({
    claudeBinary: binary,
    projectsDir: config.workContext.projectsDir,
    timeoutMs: config.claude.timeoutMs,
    ...(config.claude.model === null ? {} : { model: config.claude.model }),
    ...(config.claude.reasoningEffort === null ? {} : { reasoningEffort: config.claude.reasoningEffort }),
    // The owner's chosen model, read here too (that key only), so a fork keeps it even where the CLI's default differs.
    localModel: () => {
      try {
        const settings = JSON.parse(readFileSync(join(process.env.HOME ?? homedir(), '.claude', 'settings.json'), 'utf8')) as { model?: unknown };
        return typeof settings.model === 'string' ? settings.model : undefined;
      } catch {
        return undefined;
      }
    },
    ...(workdirRoot === undefined ? {} : { workdirRoot }),
    // Fresh work: the owner's local checkout first, else a clone of an allowlisted repository.
    localRepos: config.localRepos,
    ...(forge === undefined ? {} : { snapshot: async (repo: string, dir: string, signal: AbortSignal) => { await snapshotViaForge(forge)(repo, dir, signal); } }),
  });
}

/** The Codex worker: sandboxed, or with the owner's own Codex setup in the full environment. */
export function createCodexWorker(config: JarvisConfig, log: Logger, store: Store, workdirRoot?: string): CodexWorker {
  const binary = findExecutable(config.codex.binary);
  if (binary === null) throw new Error(`找不到 codex（${config.codex.binary}）`);
  const home = process.env.HOME ?? homedir();
  const forge = createForgeRegistry(config, { log });
  const authFile = config.codex.authFile ?? join(home, '.codex', 'auth.json');
  // The owner's own Codex client settings sit next to its login; only model and effort are read.
  const localCodexConfig = join(dirname(authFile), 'config.toml');
  return new CodexWorker({
    codexBinary: binary,
    login: new CodexLogin(authFile),
    localModelSettings: () => {
      try {
        return codexModelSettings(readFileSync(localCodexConfig, 'utf8'));
      } catch {
        return {};
      }
    },
    egressHosts: config.codex.egressHosts ?? [...codexEgressHosts],
    allowFakeIp: config.codex.allowFakeIp,
    ownerHome: home,
    probeScript: probeWorkerPath,
    snapshot: forge !== undefined
      ? snapshotViaForge(forge)
      : async (repo) => { throw new Error(`未配置任何代码托管平台，无法远程克隆 ${repo}（可在 local_repos 配置本地路径）`); },
    // Only for tasks the owner gives in the bot chat; empty unless configured.
    ownerTrusted: config.codex.ownerTrusted,
    localSnapshot: async (repo, source, dir, signal) => await localGitSnapshot({ repo, source, dir, signal }),
    timeoutMs: config.codex.timeoutMs,
    ...(config.codex.model === null ? {} : { model: config.codex.model }),
    ...(config.codex.reasoningEffort === null ? {} : { reasoningEffort: config.codex.reasoningEffort }),
    packageRegistries: config.codex.packageRegistries,
    // Each ticket's clone and Codex thread, kept between delegations (M5.4).
    ...(workdirRoot === undefined ? {} : { workdirRoot }),
    // R5 exception (M8): the owner's own Codex setup, for runs the owner gave or approved.
    ...(config.codex.fullEnvironment ? { fullEnvironment: { localRepos: config.localRepos } } : {}),
    warn: (event, data) => log.warn(event, data),
    onSelfTest: (report) => {
      store.audit('sandbox.selftest', null, { passed: report.passed, failed: report.checks.filter((c) => !c.ok).map((c) => c.id) }, Date.now());
      if (!report.passed) log.warn('sandbox.selftest_failed', { failed: report.checks.filter((c) => !c.ok).map((c) => c.id) });
    },
  });
}

export function createBrain(config: JarvisConfig, currentConfig: () => JarvisConfig = () => config): Brain {
  const { model, streamFn } = resolveModel(config.brain.model);
  const router = config.brain.routerModel === null ? undefined : resolveModel(config.brain.routerModel);
  return new PiBrain({
    model,
    streamFn,
    ...(router === undefined ? {} : { router: { model: router.model, streamFn: router.streamFn } }),
    ownerProfile: () => currentConfig().owner.profile,
    maxTurns: config.brain.maxTurns,
    timeoutMs: config.brain.timeoutMs,
    thinking: config.brain.thinking,
    reviewDrafts: config.brain.reviewDrafts,
  });
}

/** Main loop: lease, recovery, events, housekeeping, graceful stop. */
export async function runJarvis(input: {
  config: JarvisConfig;
  store: Store;
  channel: Channel;
  brain: Brain;
  log: Logger;
  signal: AbortSignal;
  tickMs?: number;
  leaseTtlMs?: number;
  /** Where the Codex worker keeps each ticket's workdir; none kept when absent. */
  workdirRoot?: string;
  /** Where delivered files are taken in and archived; workers get no delivery directory when absent. */
  attachmentRoot?: string;
  /** The config file, so the owner can add or remove watched groups from the bot chat (card-confirmed). */
  configFile?: string;
  /** Watches the config file: `text` is what `config` was parsed from, `read` re-reads it each tick. */
  reload?: { text: string; read: () => string; reconfigureChannel?: (config: JarvisConfig) => void };
  /** Injectable Keychain loader for live reloads of `service.keychain_env` / `mcp_servers`. */
  fillKeychain?: (names: readonly string[], env: NodeJS.ProcessEnv) => Promise<string[]>;
  /** Injectable MCP transport factory for testing external MCP hot-reload without spawning processes. */
  mcpTransportFactory?: (serverCfg: JarvisConfig['mcpServers'][number]) => McpToolTransport;
  /** Shown to the owner once at start: the controls could not move to where the config puts them. */
  startupNotice?: string | null;
}): Promise<void> {
  const { store, log, signal } = input;
  const holder = `${process.pid}-${randomUUID()}`;
  const ttl = input.leaseTtlMs ?? 30_000;
  if (!store.acquireLease(holder, Date.now(), ttl)) throw new Error('另一个 Jarvis 实例正在运行');
  // Workers run with their own setup; the hub is the brain's (owner's decision, 2026-11-25).
  const workers: Worker[] = [];
  if (input.config.codex.enabled) workers.push(createCodexWorker(input.config, log, store, input.workdirRoot));
  if (input.config.claude.enabled) workers.push(createClaudeWorker(input.config, input.workdirRoot));
  if (input.config.antigravity.enabled) workers.push(createAntigravityWorker(input.config, input.workdirRoot));
  // Topic seeds from config: added once, never overwriting a topic the owner already confirmed.
  for (const seed of input.config.topics) {
    if (store.topicByName(seed.name) === null) store.upsertTopic({ id: randomUUID(), ...seed }, Date.now());
  }
  let current = input.config;
  const loadWorkflows = (cfg: JarvisConfig): WorkflowSpec[] => {
    const dir = cfg.workflowsDir ?? (input.configFile === undefined ? null : join(dirname(input.configFile), 'workflows'));
    if (dir === null) return [];
    const loaded = loadWorkflowsFromDir(dir);
    for (const warning of loaded.warnings) log.warn('workflow.config_warning', { message: warning });
    for (const error of loaded.errors) log.error('workflow.config_error', { message: error });
    return loaded.workflows;
  };
  let externalMcp = input.config.mcpServers.length === 0
    ? null
    : await connectExternalMcpServers(input.config, log, signal, input.mcpTransportFactory);
  let hub: Hub | null = null;
  const playbookFile = input.configFile === undefined ? null : input.config.owner.playbookFile ?? join(dirname(input.configFile), 'playbook.md');
  const engine = createEngine(input.config, {
    store,
    channel: input.channel,
    brain: input.brain,
    log,
    workers,
    workflows: loadWorkflows(input.config),
    ...(externalMcp === null ? {} : { externalMcp }),
    onHub: (created) => { hub = created; },
    ...(input.workdirRoot === undefined ? {} : { workdirRoot: input.workdirRoot }),
    ...(input.attachmentRoot === undefined ? {} : { attachmentRoot: input.attachmentRoot }),
    currentConfig: () => current,
    ...(input.configFile === undefined ? {} : { configEditor: fileConfigEditor(input.configFile) }),
    ...(playbookFile === null ? {} : {
      playbook: playbookReader(playbookFile),
      learnedPlaybook: learnedPlaybookFile(join(dirname(playbookFile), 'playbook.learned.md')),
    }),
  });
  const reload = input.reload;
  const fillKeychain = input.fillKeychain ?? fillFromKeychain;
  const reloader = reload === undefined ? null : new ConfigReloader({
    text: reload.text,
    read: reload.read,
    running: () => current,
    apply: async (next, changes) => {
      current = next;
      if (changes.live.includes('service') || changes.live.includes('mcp_servers')) {
        const filled = await fillKeychain(next.service.keychainEnv, process.env);
        if (filled.length > 0) log.info('keychain.filled', { names: filled });
        const nextMcp = next.mcpServers.length === 0
          ? null
          : await connectExternalMcpServers(next, log, signal, input.mcpTransportFactory);
        hub?.replaceByPrefix('mcp.', nextMcp?.capabilities ?? []);
        const previousMcp = externalMcp;
        externalMcp = nextMcp;
        await previousMcp?.close();
      }
      engine.reconfigure(engineConfig(
        next,
        loadWorkflows(next),
        externalMcp === null ? {} : { owner: externalMcp.ownerGrants, brain: externalMcp.brainGrants },
      ));
      reload.reconfigureChannel?.(next);
    },
    notify: async (title, lines, tone) => await engine.notice(title, lines, tone),
    audit: (type, data) => store.audit(type, null, data, Date.now()),
    log,
  });
  let checking = false;
  const stop = () => engine.stop();
  signal.addEventListener('abort', stop, { once: true });
  const timer = setInterval(() => {
    if (!store.acquireLease(holder, Date.now(), ttl)) {
      log.error('lease.lost');
      engine.stop();
      return;
    }
    void engine.tick().catch((error: unknown) => log.error('tick.failed', { error: String(error) }));
    if (reloader !== null && !checking) {
      checking = true;
      void reloader.check()
        .catch((error: unknown) => log.error('config.reload_failed', { error: String(error) }))
        .finally(() => { checking = false; });
    }
  }, input.tickMs ?? 10_000);
  try {
    // With Lark off, a login it lost earlier is nobody's problem any more.
    if (!input.config.lark.enabled) store.setSetting('lark.auth_failed_at', '');
    await engine.recover();
    await engine.syncControlSurface();
    await engine.syncControlCard();
    if (typeof input.startupNotice === 'string') await engine.notice('控制面没有切换', [input.startupNotice], 'warning');
    engine.schedule();
    log.info('jarvis.started', { conversations: input.config.conversations.listed.size, allP2p: input.config.conversations.allP2p !== null, mode: input.config.mode });
    for await (const event of input.channel.events(engine.signal)) {
      try {
        await engine.handle(event);
      } catch (error) {
        log.error('event.failed', { type: event.type, error: String(error) });
      }
    }
    await engine.idle();
  } finally {
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
    await externalMcp?.close();
    store.releaseLease(holder);
    log.info('jarvis.stopped');
  }
}

/** The assistants' command-line tools that are switched on, with where their releases are published. */
export function updatableTools(config: JarvisConfig): UpdatableTool[] {
  // Found the way the workers find them (launchd's PATH may lack ~/.local/bin).
  const path = { ...process.env, PATH: `${process.env.PATH ?? ''}:${join(process.env.HOME ?? homedir(), '.local', 'bin')}` };
  const found = (binary: string) => findExecutable(binary, path) ?? binary;
  return [
    ...(config.codex.enabled ? [{ name: 'codex', title: 'Codex CLI', binary: found(config.codex.binary), npmPackage: '@openai/codex' }] : []),
    ...(config.claude.enabled ? [{ name: 'claude', title: 'Claude Code', binary: found(config.claude.binary), npmPackage: '@anthropic-ai/claude-code' }] : []),
  ];
}

/**
 * Runs a tool with an argument array (no shell) and only what it needs from
 * the environment: the updaters download and run an installer, which must
 * not see Jarvis's own keys. Latest versions come from the npm registry.
 */
function toolDeps(): ToolDeps {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'SHELL']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return {
    run: async (binary, args, signal, timeoutMs) => await new Promise((resolve, reject) => {
      execFile(binary, [...args], { env, signal, timeout: timeoutMs, maxBuffer: 1 << 20 }, (error, stdout) => {
        if (error === null) resolve(String(stdout));
        else reject(new Error(`${binary} ${args.join(' ')} 失败`));
      });
    }),
    latest: async (npmPackage, signal) => {
      const response = await fetch(`https://registry.npmjs.org/${npmPackage}/latest`, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
      if (!response.ok) throw new Error(`registry ${response.status}`);
      const version = ((await response.json()) as { version?: unknown }).version;
      if (typeof version !== 'string') throw new Error('no version');
      return version;
    },
  };
}
