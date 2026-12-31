import {
  actionHash,
  buildActionApprovalCard,
  buildClarifyCard,
  buildControlCard,
  buildNoticeCard,
  buildReadCard,
  buildReplyApprovalCard,
  buildResolvedCard,
  clarifyHash,
  describeReasons,
  feedbackLabel,
  readHash,
  replyHash,
  verifyCardAction,
  verifyFeedback,
  withFeedback,
  withRelook,
} from './approval.ts';
import type { ConversationLabel } from './approval.ts';
import { hashOf } from './canonical.ts';
import type { AttachmentArchive, AttachmentRejection } from './attachments.ts';
import { addressees, buildContext, splitQuote } from './context.ts';
import { findConversation, formatConversationName, parseConversationQuery, pickWatchCandidates, platformLabel } from './conversations.ts';
import { buildFollowUpCard, formatLocalTime, localNow, parseDueAt, snoozeMs } from './followups.ts';
import { describeTicketReport, ticketReport } from './tickets.ts';
import {
  changeEventKinds,
  changeEvents,
  forgeEventLabels,
  forgeKey,
  githubWatchToForge,
  isValidForgeId,
  matchRepo,
  parseForgeKey,
  parseScopedRepo,
  RoutedForge,
} from './forge.ts';
import type { ChangeState, ForgeEventKind, ForgeNotice } from './forge.ts';
import { pullLinks } from './github.ts';
import { conversationOfKey, parseThreadKey, threadKey } from './threads.ts';
import type { ChatPlatform } from './threads.ts';
import type { GitHubWatch } from './github.ts';
import { describeWait, normalizeWait } from './waits.ts';
import { checkPlaybookEdits, describePlaybookEdit, playbookLimits } from './playbook.ts';
import type { LearnedPlaybook, PlaybookEdit, PlaybookNote } from './playbook.ts';
import { describeOwnerDecision, describeTrigger, isUpgrade, localClock, minutesOf, normalizeTrigger, ruleActions, ruleDailyLimit, ruleModeLabels } from './rules.ts';
import type { RuleMode, RuleTrigger } from './rules.ts';
import type { HttpProbe, WaitSpec } from './waits.ts';
import type { ConversationDirectory, NamedConversation } from './conversations.ts';
import { assessReply, createTaintTracker, decideReply, looksLikeCredential, maxRisk, sanitizeDraft } from './policy.ts';
import { KeyedRunner } from './queue.ts';
import type { RunKind } from './queue.ts';
import { redact } from './redact.ts';
import type { ActionPayload, ApprovalRecord, ApprovalStatus, ClarifyPayload, FollowUpRecord, NewApproval, ReadPayload, ReplyAttachment, ReplyPayload, Store, TaskRecord, TicketRecord, TopicRecord, WaitRecord, WorkflowApprovalPayload, WorkflowRunRecord } from './store.ts';
import {
  buildStageBrief,
  buildWorkflowStageCard,
  collectBundledStages,
  isAlwaysL2Stage,
  resolveWorkflowForRepo,
  workflowStageHash,
} from './workflow.ts';
import type { WorkflowSpec, WorkflowStageSpec } from './workflow.ts';
import {
  capabilityToolName,
  DeliveryRejectedError,
  OwnerCardExpiredError,
} from './types.ts';
import type {
  Brain,
  BrainAction,
  BrainDecision,
  BrainFile,
  CombinableAction,
  CapabilityHub,
  CapabilityIntent,
  CardAction,
  Channel,
  ChannelEvent,
  ConversationKind,
  DeclinedRun,
  DelegationBudget,
  ExpiredWork,
  OwnerVoice,
  Message,
  Mode,
  NearbyMatter,
  OwnerAction,
  OwnerCard,
  OwnerDecision,
  ProposedChange,
  RouteDecision,
  RouteTopic,
  TicketContext,
  UnsureBasis,
  Worker,
  WorkerCapabilityCatalog,
  WorkerMode,
  LocalActionCheck,
  CapabilitySession,
  LocalActionVerdict,
  BrainImage,
  RiskLevel,
} from './types.ts';

export interface WatchedConversation {
  kind: ConversationKind;
  name: string;
  /** Where it lives; absent means Lark. */
  platform?: ChatPlatform;
  mode?: Mode;
  /**
   * Bots (by sender ID) allowed to trigger processing in this conversation,
   * for testing. Their messages count only when they @ the owner.
   */
  testBots?: readonly string[];
}

export interface LoopBreaker {
  maxReplies: number;
  windowMs: number;
  pauseMs: number;
}

export interface EngineConfig {
  owner: { id: string; name: string; aliases: string[] };
  mode: Mode;
  conversations: ConversationDirectory;
  reportAllDecisions: boolean;
  approvalTtlMs: number;
  autoConfidenceThreshold: number;
  ownerActiveWindowMs: number;
  historyWindowMs: number;
  retentionMs: number;
  maxClarifyRounds: number;
  replyMark: string;
  brainGrant: readonly string[];
  /**
   * After someone addresses the owner in a group, their next messages count too
   * until they are quiet this long (default 15 min) or @ someone else.
   */
  groupFollowUpMs?: number;
  /** How long a hand-off (托管) lasts when the owner names no duration (default 6 h). */
  handoffDefaultMs?: number;
  /** A group conversation is handled once its newest request is this old (default 0: at once). */
  groupDebounceMs?: number;
  /** Shorter debounce when a group batch directly addresses the owner (@owner, name, reply); defaults to `groupDebounceMs`. */
  groupDirectDebounceMs?: number;
  /** How often held topic messages are reported as one digest; 0 or absent: no inbox at all. */
  digestIntervalMs?: number;
  /** When set, a colleague's request gets this reaction (as the owner) until it is answered (off by default). */
  ackEmoji?: string;
  /** Independent Slack reaction shortcode (no Lark-to-Slack mapping when set). */
  slackAckEmoji?: string;
  /** Where the owner's controls are: approval cards, notices and the bot chat (default Lark). One platform at a time. */
  controlPlatform?: ChatPlatform;
  /** The owner's time zone for follow-up times (default: this machine's). */
  timeZone?: string;
  /** An ended ticket on a private chat or a group's main timeline resumes within this window (default 24 h). */
  ticketResumeMs?: number;
  /** Open tickets with no activity this long end on their own (default 3 days). */
  ticketIdleMs?: number;
  /** How often code forges are polled (notifications and followed PR/MRs); absent: never (M7). */
  forgePollMs?: number;
  /** Legacy alias for `forgePollMs`. */
  githubPollMs?: number;
  /**
   * Codex may run in the owner's full environment (R5 exception): the owner's own
   * delegations always, a colleague's only when the owner approves it on a card.
   */
  fullEnvironment?: boolean;
  /**
   * R4 as amended at the owner's request: the brain may let a colleague's
   * delegation run in the owner's full environment when it judges that
   * harmless; otherwise the owner decides on a card. Off by default. (Commands
   * inside a run are the assistant's own reviewer's, 2026-11-25.)
   */
  autoLocal?: boolean | readonly string[];
  /**
   * Capabilities that read the owner's private material (e.g. the owner's own
   * work sessions): a colleague task that used one needs the owner's approval
   * for its reply, even in auto mode.
   */
  approvalCapabilities?: readonly string[];
  /** Runs per worker in any 24 hours; past it a session goes unused and Codex runs fresh. */
  workerDailyLimits?: Readonly<Record<string, number>>;
  /** The worker that starts fresh work when the owner named none and no session fits (default codex). */
  defaultWorker?: string;
  /** How long an owner choice on a worker run (full environment) waits before it counts as no (default 10 min). */
  workerApprovalTimeoutMs?: number;
  /** How often each open condition wait is checked (default 2 min). */
  probeIntervalMs?: number;
  /** URLs a wait may check for 2xx: exact, or prefixes ending in `/`; none by default (M7). */
  probeUrls?: readonly string[];
  /** Capabilities for owner tasks (the owner's private chat with the bot); never granted to colleague tasks. */
  ownerGrant?: readonly string[];
  concurrency: number;
  /** Talking to bots: after `maxReplies` sends within `windowMs`, stop for `pauseMs`. */
  loopBreaker: LoopBreaker;
  /** Repositories workers may snapshot (canonical owner/repo). */
  repos: readonly string[];
  maxDelegations: number;
  workerTimeoutMs: number;
  /** Waits before each retry of a model call that failed on the network (default 5 s, then 20 s); empty: no retries. */
  brainRetryDelaysMs?: readonly number[];
  /** Check the command-line tools (Codex, Claude Code) for updates once a week and offer them on cards. */
  toolUpdateCheck?: boolean;
  /** Per-assistant limits (by worker name); others use `workerTimeoutMs`. */
  workerTimeoutsMs?: Readonly<Record<string, number>>;
  /** Largest file a worker may deliver with a reply (default 50 MB; DESIGN-FILES.md). */
  attachmentMaxBytes?: number;
  /** Owner-configured multi-stage workflows (DESIGN-FORGE-WORKFLOW.md §5); empty by default. */
  workflows?: readonly WorkflowSpec[];
}

/** Default largest delivered file (owner, 2026-12-14). */
export const defaultAttachmentMaxBytes = 50 * 1024 * 1024;
/** Lark IM takes files up to 30 MB (platform limit). */
const larkFileLimitBytes = 30 * 1024 * 1024;

const rejectionWords: Readonly<Record<AttachmentRejection, string>> = {
  type: '类型不允许',
  size: '超过大小上限',
  count: '超过每次 10 个的上限',
  not_file: '不是普通文件',
  name: '文件名无效',
};

export interface Logger {
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  error(event: string, data?: Record<string, unknown>): void;
}

/** Edits the owner's config file on the owner's card approval; the hot reload applies them. */
export interface ConfigEditor {
  addConversation(entry: { id: string; kind: 'group'; name: string; platform?: ChatPlatform }): Promise<void>;
  removeConversation(id: string): Promise<void>;
  /** Appends an owner-confirmed external MCP server to `mcp_servers` in config.yaml. */
  addMcpServer?(entry: Record<string, unknown>): Promise<void>;
}

/** A watch card waiting for the owner, stored by its card message ID. */
type WatchCardData =
  | { action: 'add'; nonce: string; candidates: { id: string; name: string; platform?: ChatPlatform }[]; card: OwnerCard }
  | { action: 'remove'; nonce: string; target: { id: string; name: string; platform?: ChatPlatform }; card: OwnerCard };

/** An external MCP addition card waiting for the owner, stored by its card message ID. */
interface McpCardData {
  nonce: string;
  id: string;
  entry: Record<string, unknown>;
  card: OwnerCard;
}

export interface McpProbeTarget {
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  envKeys?: string[];
  url?: string;
  headersEnv?: Record<string, string>;
  timeoutMs: number;
}

export interface McpOAuthSession {
  authorizationUrl: string;
  cancel(): void;
  waitForCompletion(): Promise<{
    tools: { name: string; description?: string }[];
    saveToken(): Promise<void>;
  }>;
}

export interface McpOnboarding {
  resolvePreset(nameOrId: string): { id: string; label: string; url: string } | null;
  startOAuth(input: {
    id: string;
    label: string;
    url: string;
    wwwAuthenticate: string | null;
    signal: AbortSignal;
  }): Promise<McpOAuthSession>;
}

export interface EngineDeps {
  store: Store;
  channel: Channel;
  brain: Brain;
  hub: CapabilityHub;
  workers?: readonly Worker[];
  /** The owner's own assistant sessions (from the owner's desktop apps), to check a session a delegation names. */
  /** The owner's Codex / Claude sessions; `title` is shown to the owner when one is continued (never sent to anyone). */
  workSessions?: {
    find(id: string): { source: string; cwd: string | null; title?: string | null } | null;
    /** Recently active project/repo names extracted from the owner's local coding sessions. */
    recentProjects?(): readonly string[];
  };
  /** Platform-neutral routed code forge source (preferred over legacy `github`). */
  forge?: RoutedForge;
  /** Legacy read-only GitHub source; wrapped into a `RoutedForge` when `forge` is absent. */
  github?: GitHubWatch;
  /** HTTP checks for condition waits on allowlisted URLs. */
  http?: HttpProbe;
  /** Writes watched conversations into the config file (owner-approved); absent: the owner edits it by hand. */
  configEditor?: ConfigEditor;
  /** Probes a proposed external MCP server to discover its tools before sending an owner confirmation card. */
  probeMcp?: (target: McpProbeTarget, signal: AbortSignal) => Promise<{ name: string; description?: string }[]>;
  /** Preset catalog & OAuth 2.1 onboarding for remote MCP servers requested in owner DM. */
  mcpOnboarding?: McpOnboarding;
  /** The owner's playbook (where to find what), read each round so edits apply at once; null when there is none. */
  playbook?: () => string | null;
  /** Notes Jarvis learned (a file next to the playbook); absent: no learning. */
  learnedPlaybook?: LearnedPlaybook;
  /** Safe non-sensitive catalog of local skills & MCP servers installed for full-env workers. */
  workerCapabilities?: () => WorkerCapabilityCatalog | null;
  config: EngineConfig;
  /** Where delivered files are taken in and kept; absent: workers cannot deliver files. */
  attachments?: AttachmentArchive;
  now: () => number;
  newId: () => string;
  log: Logger;
}

/** Reads a conversation the owner allowed for the task (`CapabilityContext.readable`); granted only then. */
export const grantedReadCapability = 'im.granted.read';

const pausedKey = 'jarvis.paused';
/** The owner's private chat with the bot, learned from the owner's own messages there. */
const ownerChatKey = 'jarvis.owner_chat';
/** How long an ask stays to check (待核对) after the owner spoke before it counts as answered by the owner. */
const askCheckMs = 24 * 3_600_000;
/**
 * How long an open task may sit in a conversation that is not watched before it is closed. Not at once: after a
 * restart, private chats under the wildcard are watched again only when the channel finds them.
 */
const unwatchedGraceMs = 10 * 60_000;
/** Longest hand-off (托管) the owner can ask for: a week. */
const maxHandoffHours = 168;
/** Set once the asks opened before 待核对 existed were checked for the owner having spoken after them. */
const ownerSaidBackfillKey = 'asks.owner_said_backfill';
/** When the owner last did something themself: wrote in a watched chat or to the bot, tapped a card. */
const ownerSeenKey = 'owner.seen_at';
/** Rounds on their second look (重看), with the expired approvals (IDs, as JSON) they look at again. */
const relookKey = 'task.relook.';
const reviseQuestion = '对拟回复的修改意见';
const controlCardKey = 'jarvis.control.card';
const controlNonceKey = 'jarvis.control.nonce';
const controlStateKey = 'jarvis.control.state';
const controlRequestKey = 'jarvis.control.request';
/** The platform the owner's controls were last on; absent: Lark. */
const controlSurfaceKey = 'jarvis.control.platform';
/** Cards still to send again after the controls moved to another platform (`ResendList`). */
const resendKey = 'jarvis.control.resend';
const topicProposalPrefix = 'topic.proposal.';
/** Confirmation cards kept as settings under their card message ID. */
const confirmCardPrefixes = ['watch.card.', 'mcp.card.', 'rule.card.', topicProposalPrefix] as const;

interface ResendList {
  approvals: string[];
  cards: { prefix: string; key: string }[];
}

/** The card of a stored confirmation, or null for anything else kept under the same prefix. */
function savedCard(value: string): { nonce: string; card: OwnerCard } | null {
  try {
    const data = JSON.parse(value) as { nonce?: unknown; card?: unknown } | null;
    return typeof data === 'object' && data !== null && typeof data.nonce === 'string' && typeof data.card === 'object' && data.card !== null
      ? { nonce: data.nonce, card: data.card as OwnerCard }
      : null;
  } catch {
    return null;
  }
}

/** Asks the running Jarvis (via the shared database) to send a fresh control card. */
export function requestControlCard(store: Store): void {
  store.setSetting(controlRequestKey, '1');
}

/** A rule card waiting for the owner, stored by its card message ID (7.3). */
type RuleCardData =
  | { kind: 'create'; nonce: string; text: string; trigger: RuleTrigger }
  | { kind: 'mode'; nonce: string; ruleId: string; mode: RuleMode }
  | { kind: 'run'; nonce: string; runId: string; decision: OwnerDecision };

/** Learned-playbook proposals waiting on the owner's one card; `nonce` changes whenever the card does. */
interface PlaybookProposals {
  messageId: string | null;
  nonce: string;
  items: { edit: PlaybookEdit; source: string }[];
}

const playbookProposalsKey = 'playbook.proposals';

/** Tasks where the brain approved a local action (value `1`), and the day's count of such approvals. */
const autoLocalKey = 'worker.auto_local.';

/**
 * Tasks that saw what the other side may not know, so their replies need the
 * owner's yes even in auto: the owner's private material (value: the approval
 * capability's name), a topic fact from another conversation (`topic_facts`),
 * what another matter's assistant was told (`nearby`), or what an earlier round
 * of the same matter saw (`earlier_round`).
 */
const privateUseKey = 'task.private_read.';
/** Other conversations the owner allowed a task to read (value: their IDs). */
const readGrantKey = 'read.grant.';
/** Tasks whose brain was refused a GitHub read (outside the allowlist). */
const repoDeniedKey = 'task.repo_denied.';
/** The latest run of a matter (its ticket, else its round) the owner did not agree to; empty once the owner agrees to one. */
const declinedKey = 'task.declined.';

/**
 * The owner's work chains from the bot chat: delegations a follow-up may
 * continue in the same workdir and worker session (a ticket's role for colleagues).
 */
const ownerWorkKey = 'owner.work';
const ownerWorkTaskKey = 'owner.work.task.';
const ownerWorkAnswerKey = 'owner.work.answer.';
interface OwnerWork { id: string; brief: string; worker: string; at: number }

/** The worker the owner named cannot run this time; the owner decides what next. */
class ChosenUnavailable extends Error {}

/** Who the full-environment card is about, and what declining it really does. */
interface FullEnvironmentRunner {
  name: string;
  /** Continuing one of the owner's sessions. */
  session: boolean;
  /** sandbox: the same assistant, isolated; sandbox_fresh: the same, without the session; codex_fresh: Codex instead; stop: not run. */
  otherwise: 'sandbox' | 'sandbox_fresh' | 'codex_fresh' | 'stop';
}

/** The owner's answer on a card with two buttons. */
interface OwnerAnswer {
  approved: boolean;
  /** Who settled it: absent when it was never asked, or the task ended first. */
  by?: 'owner' | 'timeout';
  /** The answer in words, for the card. */
  words: string;
  /**
   * The card it was given on, when the run goes on: its buttons are gone only
   * once the caller shows the run there. Null when the card is closed already,
   * or there is none.
   */
  cardId: string | null;
  /** The card says that nothing runs. */
  closed: boolean;
}

/**
 * How long a worker run may take: the assistant's own limit (the shared one
 * otherwise), doubled for fixing or acting, which run builds and gates too.
 */
export function workerTimeoutMs(config: Pick<EngineConfig, 'workerTimeoutMs' | 'workerTimeoutsMs'>, worker: string, mode: string): number {
  const base = config.workerTimeoutsMs?.[worker] ?? config.workerTimeoutMs;
  return mode === 'investigate' ? base : base * 2;
}

const toolCheckCapability = 'jarvis.tools.check';
const toolUpdateCapability = 'jarvis.tools.update';
const toolCheckedKey = 'tools.update.checked_at';
const toolSkippedKey = 'tools.update.skipped.';

/** The tools `jarvis.tools.check` reports; anything malformed is left out. */
function toolVersions(data: unknown): { name: string; title: string; current: string; latest: string }[] {
  const tools = typeof data === 'object' && data !== null ? (data as { tools?: unknown }).tools : undefined;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool: unknown) => {
    if (typeof tool !== 'object' || tool === null) return [];
    const { name, title, current, latest } = tool as Record<string, unknown>;
    return typeof name === 'string' && typeof title === 'string' && typeof current === 'string' && typeof latest === 'string'
      ? [{ name, title, current, latest }]
      : [];
  });
}

/** The tool and versions of a `jarvis.tools.update` approval, or null for any other action. */
function toolUpdateArgs(payload: ActionPayload | null): { tool: string; to: string } | null {
  if (payload?.capability !== toolUpdateCapability) return null;
  const args = payload.args as { tool?: unknown; to?: unknown } | null;
  return typeof args?.tool === 'string' && typeof args.to === 'string' ? { tool: args.tool, to: args.to } : null;
}

/** Whether version `a` is newer than `b` (dotted numbers; anything else is never newer). */
export function isNewerVersion(a: string, b: string): boolean {
  const parse = (v: string) => (/^\d+(?:\.\d+)*$/u.test(v) ? v.split('.').map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/**
 * Whether a model call failed on the way there (connection, rate limit, the
 * provider overloaded or down) rather than in what the model answered: only
 * those are worth trying again. A model that made no decision, or the brain's
 * own time limit, is not.
 */
export function isTransientModelError(error: unknown): boolean {
  const text = String(error instanceof Error ? error.message : error);
  return /connection error|econnreset|econnrefused|etimedout|enotfound|eai_again|socket hang up|fetch failed|network error|\b429\b|too many requests|rate.?limit|overloaded|\b50[0234]\b|service unavailable|bad gateway|gateway timeout/iu.test(text);
}

/**
 * Why the brain failed, in words for the owner's card: a network failure
 * (already retried), its own time limit, or the model not deciding. Only the
 * first two are worth sending again.
 */
function brainFailure(error: unknown): { why: string; again: boolean } {
  const text = String(error instanceof Error ? error.message : error);
  if (isTransientModelError(error)) return { why: '连不上模型服务（已自动重试过）', again: true };
  if (/\btimeout\b/iu.test(text)) return { why: '大脑思考超时', again: true };
  if (/no decision/iu.test(text)) return { why: '大脑没有给出决定', again: false };
  return { why: '大脑出错', again: false };
}

/** How much earlier talk the router sees with an unsure group message. */
const talkBeforeMessages = 8;
const talkBeforeChars = 300;

/** How many topics the router can file a matter under, newest kept. */
const routerTopics = 30;
/** How many unfiled matters one topic suggestion looks at, newest kept. */
const suggestedTickets = 100;
/** Topic names the owner turned down: `{ name, until }[]`. */
const declinedTopicsKey = 'topic.proposal.declined_names';

/** Why the router gave no answer, as a fixed word for the audit: never the error's own text. */
function routerFailure(error: unknown): string {
  const text = String(error instanceof Error ? error.message : error);
  if (isTransientModelError(error)) return 'network';
  if (/invalid arguments/u.test(text)) return 'invalid_arguments';
  if (/no tool call/u.test(text)) return 'no_tool_call';
  if (/timeout/u.test(text)) return 'timeout';
  if (/aborted/u.test(text)) return 'aborted';
  return 'other';
}

/** Waits `ms`, or less if `signal` aborts first. */
async function pause_(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** One of the owner's sessions as the owner knows it: the assistant and the session's title (its short ID when untitled). */
function sessionLabel(session: { id: string; source: string; title?: string | null }): string {
  const title = session.title?.replace(/\s+/gu, ' ').trim();
  // agy cannot open or fork the owner's conversation: it starts a new one with that conversation's context.
  const anew = session.source === 'antigravity' ? '（带上下文新开）' : '';
  return `${workerTitle(session.source)} · ${title === undefined || title === '' ? `无标题（${session.id.slice(0, 8)}）` : [...title].slice(0, 80).join('')}${anew}`;
}

/** The owner-facing name of an assistant (config names are lower case). */
function workerTitle(name: string): string {
  return ({ codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' } as Record<string, string>)[name] ?? name;
}

/** New messages bound for one matter; `asks` from the router, or null to record one ask per person. */
interface RoutedGroup {
  ticket: TicketRecord;
  messages: Message[];
  asks: { message: Message; summary: string; extend?: string }[] | null;
}

const loginPromptedKey = 'lark.login_prompted_at';
const loginCheckedKey = 'lark.login_checked_at';

/** Only Feishu's or Lark's own pages may be offered for the owner's login. */
export function officialLoginPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === ''
      && ['feishu.cn', 'larksuite.com', 'feishu.net', 'larkoffice.com'].some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

/** A topic proposal waiting for the owner, stored by its card message ID. */
interface TopicProposal {
  nonce: string;
  name: string;
  /** Set when the brain suggested it: what belongs to it, and the matters it takes once accepted. */
  description?: string;
  tickets?: string[];
  conversations: string[];
  repos: string[];
  card: OwnerCard;
}

/** What the brain sees of a worker run: its report, or why it failed and what to do instead. */
function workerReportOf(run: { worker: string; brief: string | null; status: string; report: string | null; error: string | null }): { worker: string; brief: string; report: string }[] {
  if (run.status === 'succeeded' && run.report !== null) return [{ worker: run.worker, brief: run.brief ?? '', report: run.report }];
  if (run.status !== 'failed') return [];
  return [{
    worker: run.worker,
    brief: run.brief ?? '',
    report: `[委派失败] ${run.error ?? '原因不明'}。不要原样再委派同一件事：能根据已有信息回答就回答，需要主人时就问主人，必要时换个更具体的说法再委派一次。`,
  }];
}

/** The latest report among these runs, clipped for a card to the owner; none when no run succeeded. */
function reportSections(runs: readonly { worker: string; status: string; report: string | null }[]): { label: string; text: string }[] {
  return runs.filter((run) => run.status === 'succeeded' && run.report !== null).slice(-1).map((run) => {
    const chars = [...(run.report ?? '').trim()];
    return { label: `${workerTitle(run.worker)} 的报告`, text: chars.length > 1_500 ? `${chars.slice(0, 1_500).join('')}…` : chars.join('') };
  });
}

function clipTitle(text: string): string {
  const chars = [...text.replace(/\s+/gu, ' ').trim()];
  return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : chars.join('');
}

/** The round that holds what a round shares with those split off it: its origin, or itself. */
function rootId(task: TaskRecord): string {
  return task.originId ?? task.id;
}

function unfinished(task: TaskRecord): boolean {
  return task.state === 'open' || task.state === 'working' || task.state === 'waiting_owner';
}

/** What a thought leads to, at most one of each kind, with work handed on first and a mere notice last. */
function actionsOf(decision: BrainDecision): BrainAction[] {
  const order: BrainAction['kind'][] = ['delegate', 'reply', 'ask_owner', 'notify_owner'];
  if (!order.includes(decision.kind)) return [decision];
  return order.flatMap((kind) => [decision, ...decision.also ?? []].find((action) => action.kind === kind) ?? []);
}

export function isPaused(store: Store): boolean {
  return store.getSetting(pausedKey) === '1';
}

/** Kill switch (R1): cancels pending approvals and stops waking the brain. */
export function pause(store: Store, now: number): number {
  return store.transaction(() => {
    store.setSetting(pausedKey, '1');
    let cancelled = 0;
    for (const approval of store.pendingApprovals()) {
      if (store.resolveApproval(approval.id, 'cancelled', now)) cancelled += 1;
      if (approval.kind === 'workflow') {
        const wp = approval.payload as WorkflowApprovalPayload | null;
        if (wp !== null) store.updateWorkflowRun(wp.runId, { state: 'cancelled' }, now);
      }
      store.updateTask(approval.taskId, { state: 'done', outcome: 'cancelled_by_pause' }, now);
    }
    store.audit('jarvis.paused', null, { cancelled }, now);
    return cancelled;
  });
}

export function resume(store: Store, now: number): void {
  store.setSetting(pausedKey, '0');
  store.audit('jarvis.resumed', null, {}, now);
}

function preview(messages: readonly Message[]): string {
  const text = messages.map((message) => message.text ?? '').filter((line) => line.length > 0).join('\n');
  const chars = [...text];
  return chars.length > 500 ? `${chars.slice(0, 500).join('')}…` : text || '（无可读内容）';
}

/**
 * The deterministic core. Brain decisions are proposals; this class alone
 * decides what is sent, asked or dropped (R1).
 */
export class Engine {
  #d: EngineDeps;
  readonly #runner: KeyedRunner;
  readonly #abort = new AbortController();
  /** A user-login renewal is waiting on the owner. */
  #loginPending = false;
  readonly #workerRuns = new Map<string, {
    controller: AbortController;
    done: Promise<void>;
    taskId: string;
    mode: WorkerMode;
    workerName: string;
    brief: string;
    nonce: string;
    startedAt: number;
    cardMessageId: string | null;
    card: OwnerCard;
    cancelledByOwner: boolean;
    /** The matter a delegation is for: its assistants run one after another (they share a workdir). */
    ticketId?: string | null;
    /** The round's messages some thought has dealt with, so they are not left behind if the run is stopped. */
    seen?: Set<string>;
  }>();
  /** Worker approval cards waiting for the owner, by card message ID. */
  readonly #workerApprovals = new Map<string, { nonce: string; deadline: number; settle: (approved: boolean, via: 'owner' | 'timeout' | 'stopped') => void }>();
  /** Active MCP OAuth onboarding sessions keyed by their Lark card message ID. */
  readonly #activeOAuthFlows = new Map<string, { nonce: string; id: string; label: string; card: OwnerCard; cancel(): void; cancelled: boolean }>();
  /** Open tasks in conversations not watched now, with when this process first saw them so (a restart counts afresh). */
  readonly #unwatchedSince = new Map<string, number>();
  /** Exact wakeup timers for debounced group conversations. */
  readonly #debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Serialized async card-action pipelines per card message ID so slow deliveries never block the event loop. */
  readonly #cardChains = new Map<string, Promise<void>>();
  readonly #cardTasks = new Set<Promise<void>>();

  constructor(deps: EngineDeps) {
    this.#d = deps;
    this.#runner = new KeyedRunner(
      deps.config.concurrency,
      (conversationId) => this.#runConversation(conversationId),
      (conversationId, error) => deps.log.error('conversation.failed', { conversationId, error: String(error) }),
    );
  }

  get config(): EngineConfig {
    return this.#d.config;
  }

  /**
   * Swaps in a reloaded config. Work already running keeps the config it
   * started with; everything after uses the new one.
   */
  reconfigure(config: EngineConfig): void {
    this.#d = { ...this.#d, config };
    this.schedule();
  }

  /** Sends the owner a plain notice card (one section per line). */
  async notice(title: string, lines: readonly string[], tone: OwnerCard['tone'] = 'info'): Promise<void> {
    await this.#notify(title, lines.map((text) => ({ text })), tone);
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  stop(): void {
    this.#abort.abort();
    for (const timer of this.#debounceTimers.values()) clearTimeout(timer);
    this.#debounceTimers.clear();
    for (const flow of this.#activeOAuthFlows.values()) {
      flow.cancelled = true;
      flow.cancel();
    }
    this.#activeOAuthFlows.clear();
  }

  /** Waits until no conversation, card action (and, unless told otherwise, no worker run) is in progress. */
  async idle(options: { workers?: boolean } = {}): Promise<void> {
    for (;;) {
      await this.#runner.idle();
      const cards = [...this.#cardTasks];
      if (cards.length > 0) {
        await Promise.all(cards);
        continue;
      }
      if (options.workers === false) {
        if (this.#runner.busy) continue;
        return;
      }
      const pending = [...this.#workerRuns.values()].map((run) => run.done);
      // A worker that just finished may already have queued its re-think: check the runner again.
      if (pending.length === 0) {
        if (this.#runner.busy || this.#cardTasks.size > 0) continue;
        return;
      }
      await Promise.all(pending);
    }
  }

  /** Startup recovery (R6). Run once, before consuming events. */
  async recover(): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    for (const entry of store.outboxInState('sending')) {
      store.finishOutbox(entry.id, 'uncertain', null, now);
      store.updateTask(entry.taskId, { state: 'uncertain', outcome: 'send_interrupted' }, now);
      store.audit('reply.uncertain', entry.taskId, { reason: 'interrupted' }, now);
      await this.#notify('回复结果不明', [
        { text: `Jarvis 在发送回复时中断，无法确认对方是否已收到（${this.#label(entry.conversationId)}）。请到会话中确认，Jarvis 不会自动重发。` },
      ], 'danger');
    }
    for (const run of store.runningWorkerRuns()) {
      // Worker runs are read-only, but their result is lost; tell the owner rather than silently re-running.
      store.finishWorkerRun(run.id, { status: 'failed', error: 'interrupted by restart' }, now);
      store.updateTask(run.taskId, { state: 'done', outcome: 'worker_interrupted' }, now);
      const task = store.getTask(run.taskId);
      await this.#notify(`委派中断 · ${task === null ? '未知会话' : this.#label(task.conversationId)}`, [
        { text: `Jarvis 重启时 ${run.worker} 仍在处理，结果已丢失。这条请求需要你亲自处理，或让对方重新发起。` },
      ], 'warning');
    }
    for (const task of store.tasksInState('working')) {
      // A brain run has no external side effects, so re-thinking is safe.
      store.updateTask(task.id, { state: 'open' }, now);
    }
    for (const wf of store.openWorkflowRuns()) {
      if (wf.state !== 'running') continue;
      const stage = wf.spec.stages.find((s) => s.id === wf.currentStageId);
      const hasSideEffect = stage === undefined || stage.kind === 'forge_action' || (stage.kind === 'delegate' && stage.mode !== 'investigate');
      if (hasSideEffect) {
        store.updateWorkflowRun(wf.id, { state: 'uncertain' }, now);
        store.audit('workflow.uncertain', wf.taskId, { runId: wf.id, stage: wf.currentStageId, reason: 'interrupted' }, now);
        await this.#unack(wf.taskId);
        await this.#notify(`工作流状态不明 · ${wf.spec.name}`, [
          { label: '仓库与阶段', text: `${wf.repo} · ${stage?.name ?? wf.currentStageId}` },
          { text: 'Jarvis 在该阶段执行中途重启，无法确认外部副作用是否已完成。Jarvis 不会自动重试，请人工确认状态。' },
        ], 'danger');
      } else {
        store.updateWorkflowRun(wf.id, { state: 'failed' }, now);
        store.audit('workflow.interrupted', wf.taskId, { runId: wf.id, stage: wf.currentStageId }, now);
        await this.#unack(wf.taskId);
        await this.#notify(`工作流中断 · ${wf.spec.name}`, [
          { label: '仓库与阶段', text: `${wf.repo} · ${stage.name}` },
          { text: 'Jarvis 重启时该只读阶段尚未完成，工作流已停止，如需继续请重新发起。' },
        ], 'warning');
      }
    }
  }

  #movingControls = false;

  /**
   * The owner's controls live on one platform (`control.platform`). When that
   * changed since the last run, the owner's chat moves there with its history,
   * and every card that still waits for the owner goes out again: the click
   * binding is the card's message ID, so the old cards decide nothing (R2).
   * What could not be sent stays listed for the next tick; nothing is dropped.
   */
  async syncControlSurface(): Promise<void> {
    if (this.#movingControls) return;
    this.#movingControls = true;
    try {
      await this.#moveControls();
      await this.#resendCards();
    } finally {
      this.#movingControls = false;
    }
  }

  async #moveControls(): Promise<void> {
    const { store, config } = this.#d;
    const platform = config.controlPlatform ?? 'lark';
    const before = store.getSetting(controlSurfaceKey) ?? 'lark';
    if (before === platform) return;
    let chat: string | null;
    try {
      chat = await this.#d.channel.ownerChat?.(this.#abort.signal) ?? null;
    } catch (error) {
      this.#d.log.error('control.surface_unavailable', { platform, error: String(error) });
      return;
    }
    const now = this.#d.now();
    // Earlier versions let unanswered topic proposals pile up: only the newest goes along.
    const latestProposal = this.#openTopicProposals().at(-1);
    if (latestProposal !== undefined) await this.#retireTopicProposals(latestProposal.key, false);
    const waiting: ResendList = {
      approvals: store.pendingApprovals().map((approval) => approval.id),
      cards: confirmCardPrefixes.flatMap((prefix) => store.settingsWithPrefix(prefix)
        .filter((saved) => savedCard(saved.value) !== null)
        .map((saved) => ({ prefix, key: saved.key }))),
    };
    store.transaction(() => {
      const old = store.getSetting(ownerChatKey);
      if (chat !== null && old !== null && old !== '' && old !== chat) store.moveConversation(old, chat);
      store.setSetting(ownerChatKey, chat ?? '');
      // Cards kept up to date in place start over on the new platform.
      store.setSetting(controlRequestKey, '1');
      store.setSetting('board.card', '');
      for (const report of store.settingsWithPrefix('report.card.')) store.setSetting(report.key, '');
      for (const run of store.openWorkflowRuns()) {
        const context = { ...run.context };
        delete context.progressCardMessageId;
        store.updateWorkflowRun(run.id, { context }, now);
      }
      store.rearmFollowUps();
      store.setSetting(resendKey, JSON.stringify(waiting));
      store.setSetting(controlSurfaceKey, platform);
    });
    store.audit('control.moved', null, { from: before, to: platform, approvals: waiting.approvals.length, cards: waiting.cards.length }, now);
  }

  async #resendCards(): Promise<void> {
    const { store } = this.#d;
    const saved = store.getSetting(resendKey);
    if (saved === null || saved === '') return;
    const list = JSON.parse(saved) as ResendList;
    const keep = () => store.setSetting(resendKey, JSON.stringify(list));
    try {
      while (list.approvals.length > 0) {
        const approval = store.getApproval(list.approvals[0] ?? '');
        if (approval !== null && approval.status === 'pending') {
          const sent = await this.#d.channel.sendOwnerCard({ card: this.#approvalCard(approval), idempotencyKey: approval.id, signal: this.#abort.signal });
          store.setApprovalCard(approval.id, sent.messageId);
          if (approval.kind === 'reply') await this.#sendOwnerFiles((approval.payload as ReplyPayload | null)?.attachments ?? [], approval.id);
        }
        list.approvals.shift();
        keep();
      }
      while (list.cards.length > 0) {
        const entry = list.cards[0];
        const value = entry === undefined ? null : store.getSetting(entry.key);
        const data = value === null ? null : savedCard(value);
        if (entry !== undefined && value !== null && data !== null) {
          const sent = await this.#d.channel.sendOwnerCard({ card: data.card, idempotencyKey: data.nonce, signal: this.#abort.signal });
          store.transaction(() => {
            store.setSetting(entry.key, '');
            store.setSetting(`${entry.prefix}${sent.messageId}`, value);
          });
        }
        list.cards.shift();
        keep();
      }
      const proposals = this.#playbookProposals();
      if (proposals.items.length > 0 && this.#d.learnedPlaybook !== undefined) {
        const sent = await this.#d.channel.sendOwnerCard({ card: this.#playbookCard(proposals, this.#d.learnedPlaybook.notes()), idempotencyKey: proposals.nonce, signal: this.#abort.signal });
        store.setSetting(playbookProposalsKey, JSON.stringify({ ...proposals, messageId: sent.messageId }));
      }
      store.setSetting(resendKey, '');
    } catch (error) {
      // Unsent ones stay listed: the next tick goes on from here.
      this.#d.log.error('control.resend_failed', { error: String(error), left: list.approvals.length + list.cards.length });
    }
  }

  /**
   * Sends a control card when none exists or one was requested, and refreshes
   * it when the paused state changed elsewhere (e.g. from the CLI).
   */
  async syncControlCard(): Promise<void> {
    const { store } = this.#d;
    const paused = isPaused(store);
    const card = store.getSetting(controlCardKey);
    const requested = store.getSetting(controlRequestKey) === '1';
    if (card === null || requested) {
      const nonce = this.#d.newId();
      try {
        const sent = await this.#d.channel.sendOwnerCard({ card: buildControlCard(paused, nonce), idempotencyKey: nonce, signal: this.#abort.signal });
        store.transaction(() => {
          store.setSetting(controlCardKey, sent.messageId);
          store.setSetting(controlNonceKey, nonce);
          store.setSetting(controlStateKey, paused ? '1' : '0');
          store.setSetting(controlRequestKey, '0');
        });
        if (card !== null) {
          await this.#d.channel.updateOwnerCard({
            messageId: card,
            card: buildNoticeCard('Jarvis 控制面板', [{ text: '此控制面板已失效，请使用最新的一张。' }], 'neutral'),
            signal: this.#abort.signal,
          }).catch(() => undefined);
        }
      } catch (error) {
        this.#d.log.warn('control.card_failed', { error: String(error) });
      }
      return;
    }
    if (store.getSetting(controlStateKey) !== (paused ? '1' : '0')) await this.#refreshControlCard(card, paused);
  }

  async #refreshControlCard(messageId: string, paused: boolean): Promise<void> {
    const { store } = this.#d;
    const nonce = store.getSetting(controlNonceKey) ?? '';
    try {
      await this.#d.channel.updateOwnerCard({ messageId, card: buildControlCard(paused, nonce), signal: this.#abort.signal });
      store.setSetting(controlStateKey, paused ? '1' : '0');
    } catch (error) {
      this.#d.log.warn('control.card_update_failed', { error: String(error) });
    }
  }

  /** R2: only the owner, on the current control card, with its nonce. */
  async #handleControlAction(action: CardAction): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const verb = action.value.verb;
    if (action.operatorId !== config.owner.id || action.value.nonce !== store.getSetting(controlNonceKey) || (verb !== 'pause' && verb !== 'resume')) {
      store.audit('control.rejected', null, { reason: action.operatorId !== config.owner.id ? 'not_owner' : 'binding_mismatch' }, now);
      return;
    }
    if (verb === 'pause' && !isPaused(store)) {
      pause(store, now);
      for (const run of this.#workerRuns.values()) run.controller.abort();
      for (const approval of store.unsyncedApprovals()) await this.#syncCard(approval);
    } else if (verb === 'resume' && isPaused(store)) {
      resume(store, now);
      this.schedule();
    }
    await this.#refreshControlCard(action.cardMessageId, isPaused(store));
  }

  /** Ingests one channel event. */
  async handle(event: ChannelEvent): Promise<void> {
    if (event.type === 'card_action') {
      this.#dispatchCardAction(event.action);
      return;
    }
    if (event.type === 'owner_message') {
      const { message } = event;
      await this.#handleOwnerMessage(message);
      if (message.senderId === this.#d.config.owner.id && !message.senderIsBot) this.#ownerSeen(message.createdAt, this.#d.now());
      return;
    }
    if (event.type === 'reaction') {
      await this.#handleReaction(event.reaction);
      return;
    }
    this.#ingest(event.message);
  }

  async #handleOwnerMessage(message: Message): Promise<void> {
    const { store, config } = this.#d;
    // A quote-reply to a question or reply-approval card acts on that card rather than starting an owner task.
    const quoted = message.parentId === null ? null : store.approvalByCard(message.parentId);
    const own = message.senderId === config.owner.id && !message.senderIsBot;
    const trimmed = (message.text ?? '').trim();
    if (own && quoted !== null && trimmed.length > 0) {
      const note = [...trimmed].slice(0, 1_000).join('');
      if (quoted.status === 'expired' && quoted.relook === 'waiting') {
        store.upsertMessage(message, this.#d.now(), false);
        await this.#actedLate(quoted, { question: this.#askedOn(quoted), answer: note }, this.#d.now());
        return;
      }
      if (quoted.status === 'pending' && quoted.kind === 'clarify') {
        store.upsertMessage(message, this.#d.now(), false);
        await this.#answerClarify(quoted, note, 'quote', this.#d.now());
        return;
      }
      if (quoted.status === 'pending' && quoted.kind === 'reply') {
        store.upsertMessage(message, this.#d.now(), false);
        await this.#reviseReply(quoted, note, 'quote', this.#d.now());
        return;
      }
      if (quoted.status === 'pending' && quoted.kind === 'workflow') {
        store.upsertMessage(message, this.#d.now(), false);
        await this.#handleWorkflowQuote(quoted, note, this.#d.now());
        return;
      }
    }
    this.#ingestOwner(message);
  }

  /** Schedules every conversation that has work. */
  schedule(): void {
    if (isPaused(this.#d.store)) return;
    // Catch-up after a restart, a resume or a reload: background, so it never takes the slot kept for people.
    for (const conversationId of this.#d.store.conversationsWithUnassignedRequests(this.#d.config.owner.id)) {
      if (this.#d.config.conversations.has(conversationId)) this.#runner.request(conversationId, 'background');
    }
    for (const conversationId of this.#d.store.ownerChatsWithUnassignedRequests(this.#d.config.owner.id)) this.#runner.request(conversationId, 'background');
    for (const task of this.#d.store.tasksInState('open')) this.#runner.request(task.conversationId, 'background');
  }

  /** Periodic housekeeping: expiry, card refresh, retention. */
  async tick(): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    // The heartbeat `jarvis health` reads to tell a hung process from a working one (7.4).
    store.setSetting('jarvis.tick_at', String(now));
    for (const approval of store.pendingApprovals()) {
      if (now >= approval.expiresAt) await this.#expire(approval, now);
    }
    await this.syncControlSurface();
    for (const approval of store.unsyncedApprovals()) await this.#syncCard(approval);
    this.#relookExpired(now);
    await this.#endHandoffs(now);
    this.#backfillOwnerSaid(now);
    // Asks still to check a day after the owner spoke are taken as answered by the owner.
    for (const ask of store.asksToCheckBefore(now - askCheckMs)) {
      if (store.closeAsk(ask.id, 'owner_answered', now)) store.audit('ask.closed', null, { ask: ask.id, status: 'owner_answered', via: 'timeout' }, now);
    }
    await this.#remindFollowUps(now);
    if (!isPaused(store)) await this.#proposeTopics(now);
    if (!isPaused(store)) await this.#checkToolUpdates(now);
    if (!isPaused(store)) await this.#remindOwedAnswers(now);
    if (!isPaused(store)) await this.#digest(now);
    if (!isPaused(store)) await this.#pollForges(now);
    this.#expireWorkerApprovals(now);
    await this.#checkLogin(now);
    if (!isPaused(store)) await this.#checkWaits(now);
    if (!isPaused(store)) await this.#closeUnwatched(now);
    if (!isPaused(store)) this.#dailyRules(now);
    this.#startRuleRuns();
    const idleMs = this.#d.config.ticketIdleMs ?? 3 * 86_400_000;
    for (const ticket of store.openTickets()) {
      if (ticket.updatedAt >= now - idleMs || store.ticketBusy(ticket.id) || store.openWaits(ticket.id).length > 0) continue;
      store.updateTicket(ticket.id, { state: 'ended' }, now);
      store.audit('ticket.ended', null, { ticket: ticket.id, reason: 'idle' }, now);
    }
    // The kill switch may have been flipped from the CLI: stop running workers too.
    if (isPaused(store)) for (const run of this.#workerRuns.values()) run.controller.abort();
    await this.syncControlCard();
    await this.#syncBoard(now);
    store.purgeBefore(now - this.#d.config.retentionMs);
    this.#purgeAttachments(now - this.#d.config.retentionMs);
    await this.#pruneWorkdirs();
    this.schedule();
  }

  // -- ingest ----------------------------------------------------------------

  /**
   * A model call (brain, router, judge), tried again after a network error:
   * nothing acts before the model decides, so a second try repeats only reads
   * (and approval requests, which are deduplicated). Each retry is audited.
   */
  async #retrying<T>(kind: string, taskId: string | null, signal: AbortSignal, call: () => Promise<T>): Promise<T> {
    const delays = this.#d.config.brainRetryDelaysMs ?? [5_000, 20_000];
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        const delay = delays[attempt];
        if (delay === undefined || signal.aborted || !isTransientModelError(error)) throw error;
        this.#d.log.warn('model.retry', { kind, attempt: attempt + 1, error: String(error) });
        this.#d.store.audit('brain.retried', taskId, { kind, attempt: attempt + 1 }, this.#d.now());
        await pause_(delay, signal);
      }
    }
  }

  #ingest(message: Message): void {
    const { store, config } = this.#d;
    const conversation = config.conversations.get(message.conversationId);
    if (conversation === undefined) return;
    if (this.#handedOff(message.conversationId)) {
      // Another agent minds it (托管): history only, no brain; an @ to the owner is passed on as is.
      const result = store.upsertMessage(message, this.#d.now(), false);
      if (result !== 'inserted') return;
      if (message.senderId === config.owner.id && !message.senderIsBot && !message.recalled) this.#ownerSpoke(message);
      if (message.senderId !== config.owner.id && !message.recalled && message.mentions.some((mention) => mention.id === config.owner.id)) {
        void this.#notify(`有人 @ 你 · ${conversation.name}（托管中）`, [
          { label: message.senderName ?? '有人', text: [...(message.text ?? '（无文字）')].slice(0, 200).join('') },
          { text: 'Jarvis 不处理托管中的会话，请你或接手的 Agent 回复。' },
        ]);
      }
      return;
    }
    const request = this.#isRequest(message, conversation);
    const result = store.upsertMessage(message, this.#d.now(), request);
    if (result === 'inserted' && !request && conversation.kind === 'group') this.#hold(message);
    if (result === 'inserted' && message.senderId === config.owner.id && !message.senderIsBot && !message.recalled) this.#ownerSpoke(message);
    if (result === 'unchanged' || !request || message.recalled) return;
    if (!isPaused(store)) this.#runner.request(message.conversationId);
  }

  /**
   * The owner wrote in a watched conversation (not Jarvis sending as the
   * owner). Settled by fact alone, with no guess at what it answered: the open
   * asks there from before it are to check (待核对), and reply drafts written
   * before it are void, their rounds thought again with the owner's words.
   */
  #ownerSpoke(message: Message): void {
    const { store } = this.#d;
    const now = this.#d.now();
    if (store.isOwnSend(message.conversationId, message.id, now)) return;
    for (const ask of store.noteOwnerSaid(message.conversationId, message.id, message.createdAt, now)) {
      store.audit('ask.to_check', null, { ask: ask.id, ticket: ask.ticketId }, now);
    }
    let rethink = false;
    for (const task of store.activeTasks(message.conversationId)) {
      if (task.state !== 'waiting_owner') continue;
      const stale = store.pendingApprovals(task.id).filter((approval) => approval.kind === 'reply' && approval.createdAt < message.createdAt);
      for (const approval of stale) store.resolveApproval(approval.id, 'superseded', now);
      if (stale.length === 0 || store.pendingApprovals(task.id).length > 0) continue;
      store.updateTask(task.id, { state: 'open' }, now);
      store.audit('reply.owner_spoke', task.id, { drafts: stale.length }, now);
      rethink = true;
    }
    if (rethink && !isPaused(store)) this.#runner.request(message.conversationId);
    this.#ownerSeen(message.createdAt, now);
  }

  // -- expired drafts and questions ------------------------------------------

  /**
   * An approval nobody decided in time is void for good. A draft to a
   * colleague, or a question about one, may wait for a second look (重看)
   * once the owner is back; its round has at most one.
   */
  async #expire(approval: ApprovalRecord, now: number): Promise<void> {
    const { store, config } = this.#d;
    if (!store.resolveApproval(approval.id, 'expired', now)) return;
    store.audit('approval.expired', approval.taskId, { kind: approval.kind }, now);
    if (approval.kind === 'workflow') {
      const wp = approval.payload as WorkflowApprovalPayload | null;
      if (wp === null) return;
      store.updateWorkflowRun(wp.runId, { state: 'cancelled' }, now);
      store.audit('workflow.expired', approval.taskId, { runId: wp.runId, stage: wp.stageId }, now);
      await this.#unack(approval.taskId);
      return;
    }
    if (approval.kind === 'action') {
      this.#actionDecided(approval, `[未批准] 主人没有在有效期内批准：${(approval.payload as ActionPayload | null)?.description ?? '操作'}`);
      return;
    }
    store.updateTask(approval.taskId, { state: 'done', outcome: 'approval_expired' }, now);
    const task = store.getTask(approval.taskId);
    // Another part of the round has answered, and kept «got it» for this one: nothing more comes of it now.
    if (task !== null && store.taskFamily(task.id).some((part) => part.outcome === 'replied')) await this.#unack(task.id);
    // What the owner asked to have sent, or to have read, is theirs to ask again.
    if (approval.kind === 'read' || (approval.payload as ReplyPayload | null)?.conversationId !== undefined) return;
    if (task === null || task.ticketId === null || !config.conversations.has(task.conversationId)) return;
    if (store.getSetting(`${relookKey}${rootId(task)}`) === null) store.setRelook(approval.id, 'waiting');
  }

  /**
   * The owner acts on a draft or question that has expired. It stays void and
   * nothing is sent; what they say with it goes to the second look, and a no
   * means none is wanted.
   */
  async #actedLate(approval: ApprovalRecord, word: { question: string; answer: string } | 'no' | null, now: number): Promise<void> {
    const { store } = this.#d;
    store.audit('card.rejected', approval.taskId, { reason: 'expired' }, now);
    await this.#expire(approval, now);
    const task = store.getTask(approval.taskId);
    if (task !== null && store.getApproval(approval.id)?.relook === 'waiting') {
      if (word === 'no') {
        store.setRelook(approval.id, 'dropped');
        store.updateTask(task.id, { outcome: 'owner_rejected' }, now);
        store.audit('relook.dropped', task.id, { reason: 'declined', approvals: 1 }, now);
        await this.#unack(task.id);
      } else if (word !== null && looksLikeCredential(word.answer)) {
        // Credentials never go into the store or the model.
        store.audit(approval.kind === 'clarify' ? 'clarify.secret_refused' : 'reply.revision_secret_refused', task.id, { via: 'late' }, now);
        await this.#notify('补充没有收下 · 疑似凭据', [
          { text: '你补充的内容像是密钥或令牌，Jarvis 没有收下，也没有交给模型。凭据请你直接私下发给对方。' },
        ], 'warning');
      } else if (word !== null) {
        this.#noteOwner(task, word, now);
        if (approval.kind === 'clarify') this.#answeredSinceDeclined(task);
      }
      this.#ownerSeen(now, now);
    }
    await this.#syncCard(store.getApproval(approval.id) ?? approval);
  }

  /** What an approval asked of the owner, as their note to it is kept. */
  #askedOn(approval: ApprovalRecord): string {
    return approval.kind === 'clarify' ? (approval.payload as ClarifyPayload | null)?.question ?? '' : reviseQuestion;
  }

  /** The owner did something themself at `at`: what expired before that can be looked at again. */
  #ownerSeen(at: number, now: number): void {
    const { store } = this.#d;
    if (at > Number(store.getSetting(ownerSeenKey) ?? 0)) store.setSetting(ownerSeenKey, String(at));
    this.#relookExpired(now);
  }

  /**
   * Gives matters whose draft or question expired undecided a second look
   * (重看) once the owner is back. Their round is opened again, so everything
   * that limits it still does, and its reply always needs the owner's yes.
   * Several expired in one matter are looked at once, by its latest round.
   */
  #relookExpired(now: number): void {
    const { store } = this.#d;
    if (isPaused(store)) return;
    const seen = Number(store.getSetting(ownerSeenKey) ?? 0);
    const matters = new Map<string, { task: TaskRecord; approval: ApprovalRecord }[]>();
    for (const approval of store.approvalsToRelook()) {
      const task = store.getTask(approval.taskId);
      if (task === null) continue;
      const key = `${task.ticketId ?? task.id} ${task.conversationId}`;
      matters.set(key, [...matters.get(key) ?? [], { task, approval }]);
    }
    for (const waiting of matters.values()) {
      const tasks = [...new Map(waiting.map(({ task }) => [task.id, task])).values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
      const task = tasks.at(-1);
      if (task === undefined) continue;
      const approvals = waiting.map(({ approval }) => approval);
      const lastExpiry = Math.max(...approvals.map((approval) => approval.expiresAt));
      const over = this.#relookOver(task, tasks, approvals, now);
      if (over !== null) {
        for (const approval of approvals) store.setRelook(approval.id, 'dropped');
        store.audit('relook.dropped', task.id, { reason: over, approvals: approvals.length }, now);
        continue;
      }
      if (seen < lastExpiry) continue;
      store.transaction(() => {
        for (const approval of approvals) store.setRelook(approval.id, 'done');
        store.setSetting(`${relookKey}${rootId(task)}`, JSON.stringify(approvals.map((approval) => approval.id)));
        store.updateTask(task.id, { state: 'open', outcome: null }, now);
        const notes = [...new Set(tasks.map(rootId))].flatMap((id) => store.getTask(id)?.ownerNotes ?? []);
        store.updateTask(rootId(task), { ownerNotes: notes }, now);
      });
      store.audit('relook.started', task.id, { approvals: approvals.length, waitedMs: now - lastExpiry }, now);
      this.#runner.request(task.conversationId, 'background');
    }
  }

  /** Why expired drafts are not to be looked at again, or null while they may be. */
  #relookOver(task: TaskRecord, waiting: readonly TaskRecord[], approvals: readonly ApprovalRecord[], now: number): string | null {
    const { store, config } = this.#d;
    if (now >= Math.max(...approvals.map((approval) => approval.expiresAt)) + (config.ticketIdleMs ?? 3 * 86_400_000)) return 'timeout';
    if (!config.conversations.has(task.conversationId)) return 'unwatched';
    if (this.#handedOff(task.conversationId)) return 'handed_off';
    const ticket = task.ticketId === null ? null : store.getTicket(task.ticketId);
    if (ticket === null || ticket.state !== 'open') return 'ticket_closed';
    // A later round here took the matter up; one that only passed over a thank-you did not, nor did another part of this one.
    const rounds = store.ticketTasks(ticket.id).filter((round) => round.conversationId === task.conversationId);
    const later = rounds.slice(rounds.findIndex((round) => round.id === task.id) + 1)
      .some((round) => !waiting.some((other) => rootId(other) === rootId(round)) && round.outcome !== 'ignored' && round.outcome !== 'router_ignored');
    if (later || task.state !== 'done' || task.outcome !== 'approval_expired') return 'moved_on';
    // Drafts for asks that were answered since, or that another draft before the owner answers.
    const drafted = this.#draftedAsks(ticket.id);
    const settled = (askId: string) => drafted.has(askId) || store.getAsk(askId)?.status !== 'open';
    if (approvals.every((approval) => {
      const askIds = approval.kind === 'reply' ? (approval.payload as ReplyPayload | null)?.askIds ?? [] : [];
      return askIds.length > 0 && askIds.every(settled);
    })) return 'answered';
    if (approvals.every((approval) => approval.payload === null) || store.taskMessages(task.id).length === 0) return 'purged';
    return null;
  }

  /** What a second look is told about what expired; undefined for any other round. */
  #expiredWork(task: TaskRecord): ExpiredWork | undefined {
    const { store, config } = this.#d;
    const saved = store.getSetting(`${relookKey}${rootId(task)}`);
    if (saved === null) return undefined;
    const approvals = (JSON.parse(saved) as string[]).flatMap((id) => store.getApproval(id) ?? []);
    return {
      items: approvals.flatMap((approval): ExpiredWork['items'] => {
        const common = { at: approval.createdAt, expiredAt: approval.expiresAt };
        if (approval.payload === null) return [];
        if (approval.kind === 'clarify') return [{ kind: 'clarify' as const, text: (approval.payload as ClarifyPayload).question, ...common }];
        const { draft, then } = approval.payload as ReplyPayload;
        return [{ kind: 'reply' as const, text: draft, ...(then === undefined ? {} : { then: then.brief, thenMode: then.mode }), ...common }];
      }),
      ownerAround: approvals.some((approval) => store.ownerAroundBetween(config.owner.id, approval.createdAt, approval.expiresAt)),
      now: this.#d.now(),
    };
  }

  /**
   * Once, for asks opened before 待核对 existed: the owner's first and last
   * messages after each ask in its conversation are noted as if just said (the
   * first sets when the owner first spoke). Drafts are left alone.
   */
  #backfillOwnerSaid(now: number): void {
    const { store, config } = this.#d;
    if (store.getSetting(ownerSaidBackfillKey) !== null) return;
    for (const ask of store.allOpenAsks()) {
      const messages = ask.messageIds.flatMap((id) => store.getMessage(id) ?? []);
      for (const conversationId of new Set(messages.map((message) => message.conversationId))) {
        const after = Math.min(...messages.filter((message) => message.conversationId === conversationId).map((message) => message.createdAt));
        for (const which of ['first', 'last'] as const) {
          const said = store.ownerMessageAfter(conversationId, config.owner.id, after, which);
          if (said === null) continue;
          for (const marked of store.noteOwnerSaid(conversationId, said.id, said.createdAt, now)) {
            store.audit('ask.to_check', null, { ask: marked.id, ticket: marked.ticketId, via: 'backfill' }, now);
          }
        }
      }
    }
    store.setSetting(ownerSaidBackfillKey, String(now));
  }

  /**
   * Messages in the owner's chat with the bot. Only the owner's own messages
   * are requests (R2); the bot's cards and answers are kept as history.
   */
  #ingestOwner(message: Message): void {
    const { store, config } = this.#d;
    const own = message.senderId === config.owner.id && !message.senderIsBot;
    if (own && (message.text ?? '').trim() === '看板') {
      // A fixed command: resend the board on the next tick, no brain involved.
      store.upsertMessage(message, this.#d.now(), false);
      store.setSetting('board.request', '1');
      return;
    }
    const request = own;
    if (request) store.setSetting(ownerChatKey, message.conversationId);
    const result = store.upsertMessage(message, this.#d.now(), request);
    if (result === 'unchanged' || !request || message.recalled) return;
    if (!isPaused(store)) this.#runner.request(message.conversationId);
  }

  /**
   * Private-chat messages from people are requests. In groups only messages
   * that address the owner are (the rest stays as history); bots only when
   * allowlisted and @ing the owner.
   */
  #isRequest(message: Message, conversation: WatchedConversation): boolean {
    const ownerId = this.#d.config.owner.id;
    if (message.senderId === ownerId) return false;
    if (message.senderIsBot) {
      return (conversation.testBots ?? []).includes(message.senderId)
        && message.mentions.some((mention) => mention.id === ownerId);
    }
    return conversation.kind === 'p2p' || this.#groupAddressing(message) !== 'no';
  }

  /**
   * True when a message is directly addressed to the owner (not merely an @_all
   * broadcast or an unsure follow-up): any p2p message, or a group message that
   * @s the owner, names the owner in its own text, or replies to the owner.
   */
  #isDirectlyAddressed(message: Message, kind: ConversationKind): boolean {
    if (kind === 'p2p') return true;
    const { store, config } = this.#d;
    const ownerId = config.owner.id;
    if (message.mentions.some((mention) => mention.id === ownerId)) return true;
    const own = (message.text ?? '').split('\n[引用 ')[0]?.toLocaleLowerCase() ?? '';
    const names = [config.owner.name, ...config.owner.aliases].map((name) => name.trim().toLocaleLowerCase()).filter((name) => [...name].length >= 2);
    if (names.some((name) => own.includes(name))) return true;
    const parent = message.parentId === null ? null : store.getMessage(message.parentId);
    return parent !== null && parent.senderId === ownerId;
  }

  /** True when a group message only mentions everyone (@_all / @所有人) without directly addressing the owner. */
  #isBroadcastOnly(message: Message): boolean {
    if (this.#isDirectlyAddressed(message, 'group')) return false;
    const own = (message.text ?? '').split('\n[引用 ')[0]?.toLocaleLowerCase() ?? '';
    return /@_all\b|@所有人/u.test(own);
  }

  /**
   * Whether a group message is for the owner (approved 2026-11-25, changed
   * 2026-12-22: sure cases here, unsure ones to the router). Yes: it @s the
   * owner or replies to the owner's message. No: it @s only others (written @s
   * in cards count), or has nothing to do with the owner. Else unsure, with
   * why: `named` (the owner's name or alias in its own text), `broadcast` (it
   * @s everyone), or, when it @s no one, `follow_up`: in a thread a live ticket
   * follows, a reply to a message that was for the owner, a topic the owner
   * wrote in, or the same person following up soon after asking. The router may
   * say an unsure message is not for the owner; without a router's answer it is
   * taken as one. A conversation among others never wakes the brain at all.
   */
  #groupAddressing(message: Message): 'yes' | 'no' | UnsureBasis {
    const { store, config } = this.#d;
    const ownerId = config.owner.id;
    if (message.mentions.some((mention) => mention.id === ownerId)) return 'yes';
    const parent = message.parentId === null ? null : store.getMessage(message.parentId);
    if (parent !== null && parent.senderId === ownerId) return 'yes';
    // Neither @ nor a reply to the owner, so what is left of "directly addressed" is the name.
    if (this.#isDirectlyAddressed(message, 'group')) return 'named';
    if (this.#isBroadcastOnly(message)) return 'broadcast';
    // Turned to someone else: not the owner's, whatever thread it sits in.
    if (message.mentions.length > 0) return 'no';
    // A thread a live ticket follows: on the main timeline the thread is the requester, and only an open non-broadcast ticket counts.
    const key = this.#threadKeyOf(message, 'group');
    const live = this.#liveTicket(key, this.#d.now());
    if (live !== null && (message.threadId === null ? (live.state === 'open' && live.basis.strength !== 'broadcast') : true)) return 'follow_up';
    if (parent !== null && store.isRequestMessage(parent.id)) return 'follow_up';
    if (message.threadId !== null && store.ownerWroteInThread(message.threadId, ownerId)) return 'follow_up';
    // A thread whose latest ticket the owner stopped takes nothing on follow-up grounds.
    if (store.ticketsForThread(key)[0]?.state === 'stopped') return 'no';
    const followUpMs = config.groupFollowUpMs ?? 15 * 60_000;
    const last = store.lastRequestAt(message.conversationId, message.threadId, message.senderId, message.createdAt);
    return last !== null && message.createdAt - last <= followUpMs ? 'follow_up' : 'no';
  }

  /** True while another agent minds this conversation (托管). */
  #handedOff(conversationId: string): boolean {
    return (this.#d.store.handoffUntil(conversationId) ?? 0) > this.#d.now();
  }

  /** Starts a hand-off: drafts written here are void and waiting requests become history. */
  #handOff(conversationId: string, until: number, now: number): void {
    const { store, config } = this.#d;
    store.setHandoff(conversationId, until);
    let drafts = 0;
    for (const task of store.activeTasks(conversationId)) {
      for (const approval of store.pendingApprovals(task.id)) {
        if (approval.kind === 'reply' && store.resolveApproval(approval.id, 'superseded', now)) drafts += 1;
      }
    }
    store.demoteRequests(store.unassignedRequests(conversationId, config.owner.id).map((message) => message.id));
    store.audit('conversation.handed_off', null, { conversationId, until, drafts }, now);
  }

  /** Hand-offs whose window ended: Jarvis minds those conversations again, and says so. */
  async #endHandoffs(now: number): Promise<void> {
    const { store, config } = this.#d;
    for (const handoff of store.handoffs()) {
      if (handoff.until > now) continue;
      store.clearHandoff(handoff.conversationId);
      store.audit('conversation.resumed', null, { conversationId: handoff.conversationId, via: 'timeout' }, now);
      const name = config.conversations.get(handoff.conversationId)?.name;
      if (name === undefined) continue;
      await this.#notify(`已接回 · ${name}`, [{ text: '托管时间到了，Jarvis 重新处理这个会话里找你的新消息；托管期间的消息只作为上下文，不逐条补处理。' }], 'neutral');
    }
  }

  /**
   * Open tasks whose conversation is no longer watched (the owner stopped it while a worker ran, say) never run
   * again: the brain may not read there. They are closed after a grace period, and the owner gets what was found.
   */
  async #closeUnwatched(now: number): Promise<void> {
    const { store, config } = this.#d;
    const ownerChat = store.getSetting(ownerChatKey);
    const stranded = store.tasksInState('open').filter((task) => task.conversationId !== ownerChat && !config.conversations.has(task.conversationId));
    const ids = new Set(stranded.map((task) => task.id));
    for (const id of this.#unwatchedSince.keys()) if (!ids.has(id)) this.#unwatchedSince.delete(id);
    const due = stranded.filter((task) => {
      const since = this.#unwatchedSince.get(task.id);
      if (since === undefined) this.#unwatchedSince.set(task.id, now);
      return since !== undefined && now - since >= unwatchedGraceMs;
    });
    for (const task of this.#join(due, now)) {
      this.#unwatchedSince.delete(task.id);
      const reports = reportSections(store.familyRuns(task.id));
      store.updateTask(task.id, { state: 'done', outcome: 'unwatched' }, now);
      store.audit('task.unwatched', task.id, { reports: reports.length }, now);
      await this.#unack(task.id);
      const title = task.ticketId === null ? undefined : store.getTicket(task.ticketId)?.title;
      await this.#notify(`会话已不在监听${title === undefined ? '' : ` · ${title}`}`, [
        { label: '请求', text: preview(store.taskMessages(task.id)) },
        ...reports,
        { text: '这个会话已不在监听范围，Jarvis 没有继续处理，也没有回复对方。需要的话请你亲自回复。' },
      ], 'warning');
    }
  }

  /** True while replies to bots in this conversation are suspended; trips the breaker if needed. */
  async #loopBroken(conversationId: string, now: number): Promise<boolean> {
    const { store, config } = this.#d;
    const key = `jarvis.loop_paused_until.${conversationId}`;
    if (now < Number(store.getSetting(key) ?? 0)) return true;
    const { maxReplies, windowMs, pauseMs } = config.loopBreaker;
    if (store.countSentSince(conversationId, now - windowMs) < maxReplies) return false;
    store.setSetting(key, String(now + pauseMs));
    store.audit('loop.paused', null, { conversationId, pauseMs }, now);
    await this.#notify(`已暂停对机器人的回复 · ${this.#label(conversationId)}`, [
      { text: `${Math.round(windowMs / 60_000)} 分钟内已回复 ${maxReplies} 次，为防止与机器人互相回复，${Math.round(pauseMs / 60_000)} 分钟内不再处理该会话里机器人的消息。` },
    ], 'warning');
    return true;
  }

  // -- thinking --------------------------------------------------------------

  async #runConversation(conversationId: string): Promise<void> {
    const { store, config } = this.#d;
    if (conversationId === store.getSetting(ownerChatKey)) {
      await this.#runOwner(conversationId);
      return;
    }
    if (isPaused(store) || !config.conversations.has(conversationId)) return;
    if (this.#handedOff(conversationId)) {
      // Rounds already open here wait for the conversation to come back; nothing new is taken.
      store.demoteRequests(store.unassignedRequests(conversationId, config.owner.id).map((message) => message.id));
      return;
    }
    const existingTimer = this.#debounceTimers.get(conversationId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.#debounceTimers.delete(conversationId);
    }
    const now = this.#d.now();
    let fresh = store.unassignedRequests(conversationId, config.owner.id);
    const baseDebounceMs = config.groupDebounceMs ?? 0;
    const directDebounceMs = config.groupDirectDebounceMs ?? baseDebounceMs;
    const isDirect = fresh.some((message) => ['yes', 'named', 'broadcast'].includes(this.#groupAddressing(message)));
    const debounceMs = isDirect ? Math.min(baseDebounceMs, directDebounceMs) : baseDebounceMs;
    const newest = fresh.at(-1);
    if (debounceMs > 0 && config.conversations.get(conversationId)?.kind === 'group' && newest !== undefined) {
      const remaining = Math.min(debounceMs, debounceMs - (now - newest.createdAt));
      if (remaining > 0) {
        // Wake right when the quiet window ends rather than waiting for the next periodic tick.
        if (!this.#abort.signal.aborted) {
          const timer = setTimeout(() => {
            this.#debounceTimers.delete(conversationId);
            if (!this.#abort.signal.aborted) this.#runner.request(conversationId);
          }, remaining);
          timer.unref?.();
          this.#debounceTimers.set(conversationId, timer);
        }
        return;
      }
    }
    const fromBots = fresh.filter((message) => message.senderIsBot);
    if (fromBots.length > 0 && await this.#loopBroken(conversationId, now)) {
      // Dropped, not deferred: a backlog replayed after the pause would restart the loop.
      store.demoteRequests(fromBots.map((message) => message.id));
      fresh = fresh.filter((message) => !message.senderIsBot);
    }
    // Work moves per matter (ticket), not per conversation: every new batch is routed, even while
    // another matter here waits on the owner or a worker, and only its own matter's draft goes stale.
    const toThink: string[] = [];
    if (fresh.length > 0) {
      const taskId = this.#d.newId();
      for (const group of await this.#route(fresh, conversationId, now)) {
        const id = await this.#take(group, conversationId, toThink.length === 0 ? taskId : this.#d.newId(), now);
        if (id !== null && !toThink.includes(id)) toThink.push(id);
      }
    }
    // Rounds left open (after a restart, a resumed pause) are picked up too, the parts of one round as one.
    const left = store.activeTasks(conversationId).filter((task) => task.state === 'open' && !toThink.includes(task.id));
    toThink.push(...this.#join(left, now).map((task) => task.id));
    for (const approval of store.unsyncedApprovals()) await this.#syncCard(approval);
    for (const taskId of toThink) await this.#think(taskId);
  }

  /**
   * Takes messages into their matter: they follow its threads, its asks are
   * opened or extended, and they join its unfinished round or start one.
   * Returns the task to think about now, or null when they wait (a worker
   * runs, or a question to the owner stands).
   */
  async #take(group: RoutedGroup, conversationId: string, newTaskId: string, now: number): Promise<string | null> {
    const { store, config } = this.#d;
    const { ticket, messages } = group;
    const first = messages[0];
    if (first === undefined) return null;
    const kind = config.conversations.get(conversationId)?.kind ?? 'p2p';
    const ids = messages.map((message) => message.id);
    for (const message of messages) {
      store.subscribe(ticket.id, this.#threadKeyOf(message, kind), now);
      // A pull request / merge request named in the conversation is followed by the ticket (M7).
      const forge = this.#forge();
      if (forge !== undefined) {
        for (const link of forge.extractChangeLinks(message.text ?? '')) {
          store.subscribe(ticket.id, forgeKey(link.repo, link.number, link.forgeId), now);
        }
      } else {
        for (const link of pullLinks(message.text ?? '', config.repos)) {
          store.subscribe(ticket.id, forgeKey(link.repo, link.number, 'github'), now);
        }
      }
    }
    store.updateTicket(ticket.id, {}, now);
    this.#noteAsks(ticket.id, messages, group.asks, now);
    const rounds = store.activeTasks(conversationId).filter((active) => active.ticketId === ticket.id);
    // A part with an assistant at work, or a question before the owner, goes on undisturbed.
    const ready = rounds.filter((round) => !this.#underWay(round));
    const last = rounds.at(-1);
    if (last !== undefined && ready.length === 0) {
      // New messages wait with the round and are seen with the worker's report or the owner's answer.
      store.assignMessages(rootId(last), ids);
      return null;
    }
    for (const round of ready) {
      // New messages on this matter change its situation: its earlier drafts are stale; approved operations stand on their own.
      for (const approval of store.pendingApprovals(round.id)) {
        if (approval.kind === 'reply') store.resolveApproval(approval.id, 'superseded', now);
      }
    }
    // A part that an operation before the owner will wake again is thought about only when there is no other.
    const free = ready.filter((round) => !store.pendingApprovals(round.id).some((approval) => approval.kind === 'action' && (approval.payload as ActionPayload | null)?.resumeTask === true));
    const joined = this.#join(free.length === 0 ? ready.slice(-1) : free, now);
    // Several rounds of their own on one matter: the latest takes the messages, the others are thought about after it.
    for (const other of joined.slice(0, -1)) store.updateTask(other.id, { state: 'open' }, now);
    let task = joined.at(-1) ?? null;
    if (task === null) {
      task = store.createTask(newTaskId, conversationId, now, ticket.id);
      const events = store.takeTicketEvents(ticket.id);
      if (events.length > 0) store.updateTask(task.id, { events }, now);
      store.audit('task.created', task.id, { requests: messages.length, ticket: ticket.id }, now);
      // Only ack messages that directly address the owner: never claim @_all broadcasts or unsure group follow-ups.
      const ackTarget = messages.find((message) => this.#isDirectlyAddressed(message, kind));
      if (ackTarget !== undefined) await this.#ack(task.id, ackTarget.id);
    }
    store.assignMessages(rootId(task), ids);
    return task.id;
  }

  // -- one thought, several actions ------------------------------------------
  // A thought may answer, hand work over and ask the owner at once. The first action stays with the round, each other
  // one gets a round split off it (`originId`). Together they are one family: messages, owner notes, clarify rounds,
  // events, granted reads, limits, worker reports and files are kept once, under the origin, and count for all of them;
  // approvals and outcomes are each round's own.

  /** An assistant is at work on it, or its question stands before the owner. */
  #underWay(task: TaskRecord): boolean {
    const { store } = this.#d;
    return store.workerRuns(task.id).some((run) => run.status === 'running')
      || (task.state === 'waiting_owner' && store.pendingApprovals(task.id).some((approval) => approval.kind === 'clarify' || approval.kind === 'read'));
  }

  /** The round that holds what its family shares, as it is now. */
  #rootOf(task: TaskRecord): TaskRecord {
    return this.#d.store.getTask(rootId(task)) ?? task;
  }

  /** Keeps what the owner said on a card, for every part of the round. */
  #noteOwner(task: TaskRecord, note: { question: string; answer: string }, now: number): void {
    const root = this.#rootOf(task);
    this.#d.store.updateTask(root.id, { ownerNotes: [...root.ownerNotes, note] }, now);
  }

  /** Tells the round, whichever part is thought about next, of something that happened outside it. */
  #addEvent(task: TaskRecord, event: string, now: number): void {
    const root = this.#rootOf(task);
    this.#d.store.updateTask(root.id, { events: [...root.events, event].slice(-10) }, now);
  }

  /** Splits a round off for a further action of the same thought. It is in progress at once: a restart thinks it again. */
  #split(task: TaskRecord, action: CombinableAction, now: number): TaskRecord {
    const { store } = this.#d;
    const part = store.createTask(this.#d.newId(), task.conversationId, now, task.ticketId, rootId(task));
    store.updateTask(part.id, { state: 'working', summary: action.summary }, now);
    store.audit('task.split', part.id, { from: task.id, kind: action.kind }, now);
    return store.getTask(part.id) ?? part;
  }

  /**
   * Parts of one round that are to be thought about at the same time go on as one (the origin, if it is among them).
   * Returns the rounds left, each of its own family.
   */
  #join(rounds: readonly TaskRecord[], now: number): TaskRecord[] {
    const { store } = this.#d;
    const families = new Map<string, TaskRecord[]>();
    for (const round of rounds) families.set(rootId(round), [...families.get(rootId(round)) ?? [], round]);
    return [...families.values()].flatMap((parts) => {
      const kept = parts.find((part) => part.originId === null) ?? parts.at(-1);
      if (kept === undefined) return [];
      for (const part of parts) {
        if (part.id === kept.id) continue;
        store.updateTask(part.id, { state: 'done', outcome: 'merged' }, now);
        store.audit('task.merged', part.id, { into: kept.id }, now);
      }
      return [kept];
    });
  }

  /** Reply drafts of a matter that await the owner's yes. */
  #pendingDrafts(ticketId: string): { approval: ApprovalRecord; payload: ReplyPayload }[] {
    const { store } = this.#d;
    return store.ticketTasks(ticketId).flatMap((task) => store.pendingApprovals(task.id)).flatMap((approval) =>
      (approval.kind === 'reply' && approval.payload !== null ? [{ approval, payload: approval.payload as ReplyPayload }] : []));
  }

  /** The asks of a matter that a draft before the owner answers (a promise of a later answer answers none). */
  #draftedAsks(ticketId: string): Set<string> {
    return new Set(this.#pendingDrafts(ticketId).flatMap(({ payload }) => (payload.deferMinutes === undefined ? payload.askIds ?? [] : [])));
  }

  /**
   * A draft that answers everything an earlier one before the owner does takes its place, so the owner does not get
   * two answers to one question. An earlier one with something to do after it, or that answers more, stays.
   */
  async #replaceDrafts(task: TaskRecord, payload: ReplyPayload): Promise<void> {
    const { store } = this.#d;
    const covered = new Set(payload.askIds ?? []);
    if (task.ticketId === null || covered.size === 0 || payload.deferMinutes !== undefined) return;
    for (const { approval, payload: earlier } of this.#pendingDrafts(task.ticketId)) {
      const asks = earlier.askIds ?? [];
      if (approval.taskId === task.id || earlier.then !== undefined || asks.length === 0 || !asks.every((id) => covered.has(id))) continue;
      const other = store.getTask(approval.taskId);
      if (other === null || other.conversationId !== task.conversationId) continue;
      const now = this.#d.now();
      if (!store.resolveApproval(approval.id, 'superseded', now)) continue;
      if (store.pendingApprovals(other.id).length === 0) store.updateTask(other.id, { state: 'done', outcome: 'replaced' }, now);
      store.audit('reply.replaced', other.id, { by: task.id }, now);
      await this.#syncCard(store.getApproval(approval.id) ?? approval, '已有更完整的一份，见最新的回复审批');
    }
  }

  /** What is under way for a matter besides this round, for the brain: it need not do it again, nor wait for it. */
  #doing(task: TaskRecord): string[] {
    const { store } = this.#d;
    const clip = (text: string) => {
      const chars = [...text.replace(/\s+/gu, ' ').trim()];
      return chars.length > 200 ? `${chars.slice(0, 200).join('')}…` : chars.join('');
    };
    return store.activeTasks(task.conversationId).filter((other) => other.id !== task.id && other.ticketId === task.ticketId).flatMap((other) => [
      ...store.workerRuns(other.id).filter((run) => run.status === 'running').map((run) => `助手 ${run.worker} 在办：${clip(run.brief ?? '')}`),
      ...store.pendingApprovals(other.id).flatMap((approval) => {
        if (approval.payload === null) return [];
        if (approval.kind === 'reply') {
          const { draft, askIds } = approval.payload as ReplyPayload;
          return [`回复草稿等主人批准${askIds === undefined || askIds.length === 0 ? '' : `（回应 ${askIds.join('、')}）`}：${clip(draft)}`];
        }
        if (approval.kind === 'clarify') return [`已经问了主人，等回答：${clip((approval.payload as ClarifyPayload).question)}`];
        if (approval.kind === 'action') return [`操作等主人批准：${clip((approval.payload as ActionPayload).description)}`];
        return approval.kind === 'read' ? ['等主人允许读取另一个会话'] : [];
      }),
    ]);
  }

  /**
   * Records who waits on the owner: the router's asks when it gave them (asker
   * is always the message's sender, a person other than the owner), else one
   * ask per person, extended while it stays open.
   */
  #noteAsks(ticketId: string, messages: readonly Message[], asks: readonly { message: Message; summary: string; extend?: string }[] | null, now: number): void {
    const { store, config } = this.#d;
    const person = (message: Message) => !message.senderIsBot && message.senderId !== config.owner.id;
    const clip = (text: string) => [...text.replace(/\s+/gu, ' ').trim()].slice(0, 80).join('') || '（无文字）';
    if (asks === null) {
      for (const message of messages.filter(person)) {
        const open = store.openAsks(ticketId).find((ask) => ask.askerId === message.senderId);
        if (open !== undefined) store.extendAsk(open.id, [message.id], now);
        else this.#openAsk(ticketId, message, clip(message.text ?? ''), now);
      }
      return;
    }
    for (const ask of asks) {
      if (!person(ask.message)) continue;
      const existing = ask.extend === undefined ? null : store.getAsk(ask.extend);
      if (existing !== null && existing.ticketId === ticketId && existing.status === 'open' && existing.askerId === ask.message.senderId) {
        store.extendAsk(existing.id, [ask.message.id], now);
      } else {
        this.#openAsk(ticketId, ask.message, clip(ask.summary), now);
      }
    }
  }

  #openAsk(ticketId: string, message: Message, summary: string, now: number): void {
    const ask = this.#d.store.openAsk({ id: `ask-${this.#d.newId()}`, ticketId, askerId: message.senderId, askerName: message.senderName ?? null, summary, messageIds: [message.id] }, now);
    this.#d.store.audit('ask.opened', null, { ticket: ticketId, ask: ask.id }, now);
  }

  /**
   * The ticket a thread belongs to: an open one, or an ended (not stopped) one
   * that may resume — always on a group topic, within the resume window elsewhere.
   */
  #liveTicket(key: string, now: number): TicketRecord | null {
    const resumeMs = this.#d.config.ticketResumeMs ?? 24 * 3_600_000;
    for (const ticket of this.#d.store.ticketsForThread(key)) {
      if (ticket.state === 'open') return ticket;
      if (ticket.state === 'ended' && (key.includes('#') || (ticket.endedAt ?? 0) >= now - resumeMs)) return ticket;
    }
    return null;
  }

  /**
   * Without a router's answer: reuses a matching active task, else falls back to thread rules.
   * In a group chat, never dumps a new thread/person into an unrelated blocked task (clarify/read/worker),
   * and when the router failed, only reuses an active task that actually owns this thread or parent message.
   */
  #fallbackTicket(message: Message, conversationId: string, now: number, routerFailed = false): TicketRecord {
    const { store, config } = this.#d;
    const kind = config.conversations.get(conversationId)?.kind ?? 'p2p';
    const key = this.#threadKeyOf(message, kind);
    const parentId = message.parentId;
    const active = store.activeTasks(conversationId);
    const matchesMessage = (task: TaskRecord) =>
      (parentId !== null && store.taskMessages(task.id).some((item) => item.id === parentId))
      || (task.ticketId !== null && store.ticketSubscriptions(task.ticketId).includes(key));
    const isBlocked = (task: TaskRecord) => active.some((other) => (other.id === task.id || rootId(other) === rootId(task)) && this.#underWay(other));
    const candidate = kind === 'p2p'
      ? active.at(-1)
      : [...active].reverse().find((task) => {
        if (matchesMessage(task)) return true;
        if (routerFailed || isBlocked(task)) return false;
        return true;
      });
    const inProgress = candidate?.ticketId ?? null;
    return (inProgress === null ? null : store.getTicket(inProgress)) ?? this.#ticketFor(message, kind, now);
  }

  /**
   * A few messages from just before the first unsure one, in its own thread (or
   * the main timeline): "who can look at this" means nothing without them. None
   * when every message is surely for the owner.
   */
  #talkBefore(fresh: readonly Message[], unsure: ReadonlyMap<string, UnsureBasis>, now: number): { from: string; text: string }[] {
    const { store, config } = this.#d;
    const lead = fresh.find((message) => unsure.has(message.id));
    if (lead === undefined) return [];
    const taken = new Set(fresh.map((message) => message.id));
    return store.recentMessages(lead.conversationId, now - config.historyWindowMs, 200)
      .filter((message) => !taken.has(message.id) && message.threadId === lead.threadId && message.createdAt <= lead.createdAt
        && !message.recalled && (message.text ?? '').trim() !== '')
      .slice(-talkBeforeMessages)
      .map((message) => {
        const chars = [...(message.text ?? '')];
        return {
          from: message.senderId === config.owner.id ? '主人' : message.senderName ?? '未知成员',
          text: chars.length > talkBeforeChars ? `${chars.slice(0, talkBeforeChars).join('')}…` : chars.join(''),
        };
      });
  }

  /**
   * Asks the router, message by message, which matter new messages belong to:
   * an open one (here or elsewhere, which then follows this thread), a new one,
   * or none beside a live ticket (thanks, OK). Everything it says is checked;
   * messages it leaves out or gets wrong, and all of them when it fails, go to
   * the fallback matter. Ignored messages are filed as a finished round.
   */
  async #route(fresh: Message[], conversationId: string, now: number): Promise<RoutedGroup[]> {
    const { store, config, brain } = this.#d;
    const conversation = config.conversations.get(conversationId);
    const first = fresh[0];
    if (conversation === undefined || first === undefined) return [];
    const fallback = (messages: Message[], routerFailed = false): RoutedGroup[] => messages.length === 0 ? [] : [{ ticket: this.#fallbackTicket(first, conversationId, now, routerFailed), messages, asks: null }];
    const route = brain.route;
    if (route === undefined) return fallback(fresh);
    const key = this.#threadKeyOf(first, conversation.kind);
    const live = this.#liveTicket(key, now);
    const usableLive = live !== null && (live.state === 'open' || !key.includes('@')) ? live : null;
    const candidates = store.openTickets().slice(-10);
    if (usableLive !== null && !candidates.some((ticket) => ticket.id === usableLive.id)) candidates.push(usableLive);
    for (const active of store.activeTasks(conversationId)) {
      const ticket = active.ticketId === null ? null : store.getTicket(active.ticketId);
      if (ticket !== null && !candidates.some((candidate) => candidate.id === ticket.id)) candidates.push(ticket);
    }
    const refs = new Map(fresh.map((message, index) => [`m${index + 1}`, message]));
    // Whom each message is for, worked out as for the brain: a request to someone else is not the owner's to answer.
    const counterpart = conversation.kind === 'p2p' ? fresh.find((message) => message.senderId !== config.owner.id && !message.senderIsBot)?.senderName ?? null : null;
    const toOf = (message: Message) => addressees(message, {
      ownerId: config.owner.id,
      kind: conversation.kind,
      parent: message.parentId === null ? null : store.getMessage(message.parentId),
      counterpart,
    });
    // A group request not surely for the owner (names them, @s everyone, a follow-up): the router says whether it is.
    const unsure = new Map<string, UnsureBasis>();
    for (const message of conversation.kind === 'group' ? fresh : []) {
      const addressing = this.#groupAddressing(message);
      // 'no' by now: what made it a follow-up has passed since it came in.
      if (addressing !== 'yes') unsure.set(message.id, addressing === 'no' ? 'follow_up' : addressing);
    }
    const before = this.#talkBefore(fresh, unsure, now);
    const topics = new Map(store.topics().slice(-routerTopics).map((topic, index) => [`t${index + 1}`, topic]));
    const topicRef = (topicId: string | null) => [...topics].find(([, topic]) => topic.id === topicId)?.[0];
    let recentProjects: readonly string[] = [];
    try {
      recentProjects = this.#d.workSessions?.recentProjects?.() ?? [];
    } catch { /* work session scan is best-effort context for routing */ }
    let decision: RouteDecision;
    try {
      decision = await this.#retrying('router', null, this.#abort.signal, async () => await route({
        messages: [...refs].map(([ref, message]) => {
          const to = toOf(message);
          const basis = unsure.get(message.id);
          return { ref, from: message.senderName ?? '未知成员', ...(to.length === 0 ? {} : { to }), ...(basis === undefined ? {} : { unsure: true, basis }), text: message.text ?? '' };
        }),
        ...(before.length === 0 ? {} : { before }),
        conversation: { name: conversation.name, kind: conversation.kind },
        tickets: candidates.map((ticket) => {
          const topic = topicRef(ticket.topicId);
          return {
            id: ticket.id,
            title: ticket.title,
            notes: ticket.notes,
            where: store.ticketSubscriptions(ticket.id).flatMap((thread) => this.#threadLabel(thread) ?? []),
            here: ticket.id === usableLive?.id || store.ticketSubscriptions(ticket.id).includes(key),
            asks: store.openAsks(ticket.id).map((ask) => ({ id: ask.id, from: ask.askerName ?? '对方', summary: ask.summary })),
            ...(topic === undefined ? {} : { topic }),
          };
        }),
        ...(topics.size === 0 ? {} : { topics: [...topics].map(([ref, topic]) => this.#routeTopic(ref, topic, conversationId, fresh)) }),
        ...(recentProjects.length === 0 ? {} : { recentProjects }),
        signal: this.#abort.signal,
      }));
    } catch (error) {
      this.#d.log.warn('router.failed', { error: String(error) });
      store.audit('router.failed', null, { reason: routerFailure(error) }, now);
      return fallback(fresh, true);
    }
    const taken = new Set<string>();
    const groups: RoutedGroup[] = [];
    const ignored: Message[] = [];
    for (const item of decision.items) {
      const messages = item.refs.flatMap((ref) => {
        const message = refs.get(ref);
        if (message === undefined || taken.has(message.id)) return [];
        taken.add(message.id);
        return [message];
      });
      const lead = messages[0];
      if (lead === undefined) continue;
      const asks = (item.asks ?? []).flatMap((ask) => {
        const message = refs.get(ask.ref);
        return message === undefined || !messages.includes(message) ? [] : [{ message, summary: ask.summary, ...(ask.extend === undefined ? {} : { extend: ask.extend }) }];
      });
      const target = item.target;
      if (target.kind === 'not_for_owner') {
        // Only an unsure message can be turned away; a sure one goes on to the fallback matter.
        const away = messages.filter((message) => unsure.has(message.id));
        for (const message of messages) if (!unsure.has(message.id)) taken.delete(message.id);
        if (away.length > 0) {
          // No longer a request: no task, no ask, and replies to it are not carried to the owner.
          store.demoteRequests(away.map((message) => message.id));
          for (const message of away) this.#hold(message);
          store.audit('router.not_for_owner', null, { messages: away.length, turnedAway: away.map((message) => ({ id: message.id, basis: unsure.get(message.id) })) }, now);
        }
        continue;
      }
      if (target.kind === 'ignore') {
        if (usableLive === null) {
          for (const message of messages) taken.delete(message.id);
          continue;
        }
        ignored.push(...messages);
        continue;
      }
      // The topic it named, when there is one by that ref; null: it said none fits; undefined: the fixed rules decide.
      const named = item.topic === undefined || item.topic === null ? item.topic : topics.get(item.topic)?.id;
      let ticket: TicketRecord | null = null;
      if (target.kind === 'join') {
        const found = candidates.find((candidate) => candidate.id === target.ticketId);
        if (found !== undefined) {
          // Only a matter without a topic is filed; one that has a topic keeps it.
          const filed = found.topicId === null && typeof named === 'string' ? named : null;
          if (found.state !== 'open' || filed !== null) store.updateTicket(found.id, { state: 'open', ...(filed === null ? {} : { topicId: filed }) }, now);
          ticket = store.getTicket(found.id) ?? found;
          store.audit('router.joined', null, { ticket: ticket.id, messages: messages.length }, now);
          if (filed !== null) store.audit('ticket.filed', null, { ticket: ticket.id, topic: filed, via: 'router' }, now);
        }
      } else {
        ticket = this.#openTicket(lead, this.#threadKeyOf(lead, conversation.kind), now, target.title, named);
        store.audit('router.new', null, { ticket: ticket.id, messages: messages.length }, now);
      }
      if (ticket === null) {
        for (const message of messages) taken.delete(message.id);
        continue;
      }
      const same = groups.find((group) => group.ticket.id === ticket.id);
      if (same === undefined) groups.push({ ticket, messages, asks });
      else {
        same.messages.push(...messages);
        same.asks = [...(same.asks ?? []), ...asks];
      }
    }
    if (ignored.length > 0 && usableLive !== null) {
      const task = store.createTask(this.#d.newId(), conversationId, now, usableLive.id);
      store.assignMessages(task.id, ignored.map((message) => message.id));
      store.updateTask(task.id, { state: 'done', outcome: 'router_ignored', summary: decision.reason }, now);
      store.audit('router.ignored', task.id, { ticket: usableLive.id, messages: ignored.length }, now);
    }
    for (const affect of decision.affects ?? []) {
      // What these messages change for another matter waits for that matter's next round; it does not wake it.
      if (!candidates.some((candidate) => candidate.id === affect.ticketId) || groups.some((group) => group.ticket.id === affect.ticketId)) continue;
      const note = [...affect.note.replace(/\s+/gu, ' ').trim()].slice(0, 200).join('');
      if (note.length === 0) continue;
      const active = store.ticketTasks(affect.ticketId).find(unfinished);
      if (active !== undefined) this.#addEvent(active, note, now);
      else store.addTicketEvent(affect.ticketId, note);
      store.audit('router.affects', null, { ticket: affect.ticketId }, now);
    }
    for (const group of groups) group.messages.sort((a, b) => fresh.indexOf(a) - fresh.indexOf(b));
    const rest = fresh.filter((message) => !taken.has(message.id));
    const leftover = fallback(rest)[0];
    if (leftover !== undefined) {
      const same = groups.find((group) => group.ticket.id === leftover.ticket.id);
      if (same === undefined) groups.push(leftover);
      else {
        same.messages = [...same.messages, ...rest].sort((a, b) => fresh.indexOf(a) - fresh.indexOf(b));
      }
    }
    return groups;
  }

  /** What the fixed rules see of a topic in a request: its conversation, else a repo, else a keyword (6.2). */
  #topicHint(topic: TopicRecord, conversationId: string, text: string): RouteTopic['hint'] {
    const said = text.toLocaleLowerCase();
    const names = (words: readonly string[]) => words.some((word) => word.trim().length > 0 && said.includes(word.toLocaleLowerCase()));
    if (topic.conversations.includes(conversationId)) return 'conversation';
    return names(topic.repos) ? 'repo' : names(topic.keywords) ? 'keyword' : undefined;
  }

  /** The topic a new ticket belongs to when the router did not say: by conversation, then repo, then keyword in the request (6.2). */
  #topicFor(request: Message): string | null {
    const hints = this.#d.store.topics().map((topic) => ({ topic, hint: this.#topicHint(topic, request.conversationId, request.text ?? '') }));
    for (const hint of ['conversation', 'repo', 'keyword'] as const) {
      const found = hints.find((entry) => entry.hint === hint);
      if (found !== undefined) return found.topic.id;
    }
    return null;
  }

  /** A topic for the router: enough to tell what belongs to it. The rules' own guess is only a clue there. */
  #routeTopic(ref: string, topic: TopicRecord, conversationId: string, fresh: readonly Message[]): RouteTopic {
    const hint = this.#topicHint(topic, conversationId, fresh.map((message) => message.text ?? '').join('\n'));
    return {
      ref,
      name: topic.name,
      ...(topic.description === null ? {} : { description: topic.description }),
      facts: this.#d.store.topicFacts(topic.id, 3).map((fact) => [...fact.text].slice(0, 100).join('')),
      ...(hint === undefined ? {} : { hint }),
    };
  }

  /**
   * A topic's facts for a round in a conversation, each from elsewhere with
   * where it was learned; `elsewhere` when there is any (one of unknown origin
   * counts), and then nothing goes out without the owner's yes.
   */
  #topicMemory(topicId: string, conversationId: string): { facts: { text: string; from?: string }[]; elsewhere: boolean } {
    const facts = this.#d.store.topicFacts(topicId).map(({ text, source }) => {
      if (source === conversationId) return { text };
      return { text, from: source === null ? '来源不明的会话' : this.#d.config.conversations.has(source) ? this.#label(source) : '一个已不在监听的会话' };
    });
    return { facts, elsewhere: facts.some((fact) => 'from' in fact) };
  }

  /** A message's thread key on its conversation's platform (Lark unless the conversation says otherwise). */
  #threadKeyOf(message: Pick<Message, 'conversationId' | 'threadId' | 'senderId'>, kind: ConversationKind): string {
    return threadKey(message, kind, this.#d.config.conversations.get(message.conversationId)?.platform ?? 'lark');
  }

  /** The ticket a new request starts or continues; a resumed ticket is reopened. */
  #ticketFor(request: Message, kind: ConversationKind, now: number): TicketRecord {
    const { store } = this.#d;
    const key = this.#threadKeyOf(request, kind);
    const live = this.#liveTicket(key, now);
    // On a group's main timeline a new request is new work unless a non-broadcast ticket is still open there.
    if (live !== null && (key.includes('@') ? (live.state === 'open' && live.basis.strength !== 'broadcast') : true)) {
      if (live.state !== 'open') {
        store.updateTicket(live.id, { state: 'open' }, now);
        store.audit('ticket.resumed', null, { ticket: live.id }, now);
      }
      return store.getTicket(live.id) ?? live;
    }
    return this.#openTicket(request, key, now);
  }

  /** A new ticket for a request, following its thread. `topicId`: as the router said (null: none); absent: by the fixed rules. */
  #openTicket(request: Message, key: string, now: number, title?: string, topicId?: string | null): TicketRecord {
    const { store } = this.#d;
    const strength = key.includes('@') && this.#isBroadcastOnly(request) ? 'broadcast' : 'explicit';
    const filed = topicId === undefined ? this.#topicFor(request) : topicId;
    const ticket = store.createTicket({
      id: this.#d.newId(),
      title: [...(title ?? request.text ?? '').replace(/\s+/gu, ' ').trim()].slice(0, 40).join('') || '（无标题）',
      topicId: filed,
      basis: { source: parseThreadKey(key)?.platform ?? 'lark', thread: key, requesterId: request.senderId, strength, requestedAt: request.createdAt },
      createdAt: now,
    });
    store.subscribe(ticket.id, key, now);
    store.audit('ticket.created', null, { ticket: ticket.id }, now);
    if (filed !== null) store.audit('ticket.filed', null, { ticket: ticket.id, topic: filed, via: topicId === undefined ? 'rules' : 'router' }, now);
    return ticket;
  }

  /** One owner task: the owner's new messages in their chat with the bot, answered there by the bot. */
  async #runOwner(chatId: string): Promise<void> {
    const { store, config, brain } = this.#d;
    if (isPaused(store) || brain.runOwnerTask === undefined) return;
    const now = this.#d.now();
    const fresh = store.unassignedOwnerRequests(chatId, config.owner.id);
    // Delegated owner tasks run in the background without blocking new owner questions.
    const active = store.activeTasks(chatId);
    const delegatedByCard = new Map<string, TaskRecord>();
    const ready: TaskRecord[] = [];
    for (const candidate of active) {
      if (store.workerRuns(candidate.id).some((run) => run.status === 'running')) {
        for (const run of this.#workerRuns.values()) {
          if (run.taskId === candidate.id && run.cardMessageId !== null) delegatedByCard.set(run.cardMessageId, candidate);
        }
      } else {
        ready.push(candidate);
      }
    }
    // Quote-replying a running delegation's progress card attaches to that delegation; all other new messages proceed in parallel.
    const remainingFresh: Message[] = [];
    for (const message of fresh) {
      const target = message.parentId === null ? undefined : delegatedByCard.get(message.parentId);
      if (target !== undefined && store.ruleRunByTask(target.id) === null) {
        store.assignMessages(target.id, [message.id]);
      } else {
        remainingFresh.push(message);
      }
    }
    let task: TaskRecord | null = ready[0] ?? null;
    const ruleRun = task === null ? null : store.ruleRunByTask(task.id);
    const firing = ruleRun === null ? null : store.getRule(ruleRun.ruleId);
    let followUpNeeded = false;
    if (task === null) {
      if (remainingFresh.length === 0) return;
      task = store.createTask(this.#d.newId(), chatId, now);
      store.audit('owner_task.created', task.id, { requests: remainingFresh.length }, now);
      // A quote-reply to Jarvis's answer carries on the work that answer came from.
      const quoted = remainingFresh.flatMap((message) => (message.parentId === null ? [] : [store.getSetting(`${ownerWorkAnswerKey}${message.parentId}`)])).find((chain) => chain !== null && chain !== '');
      if (quoted !== undefined && quoted !== null) store.setSetting(`${ownerWorkTaskKey}${task.id}`, quoted);
      const first = remainingFresh[0];
      if (first !== undefined) await this.#ack(task.id, first.id, true);
      store.assignMessages(task.id, remainingFresh.map((message) => message.id));
    } else if (ruleRun === null && store.workerRuns(task.id).length === 0 && task.ownerNotes.length === 0) {
      store.assignMessages(task.id, remainingFresh.map((message) => message.id));
      followUpNeeded = ready.length > 1;
    } else {
      // Existing ready task is a rule firing, a returning worker, or a reply revision: keep new messages separate.
      followUpNeeded = remainingFresh.length > 0 || ready.length > 1;
    }
    store.updateTask(task.id, { state: 'working' }, now);
    const requests = store.taskMessages(task.id);
    const recent = store.recentMessages(chatId, now - config.historyWindowMs, 200);
    const byId = new Map([...recent, ...requests].map((message) => [message.id, message]));
    const context = buildContext({
      messages: [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)),
      requestIds: new Set(requests.map((message) => message.id)),
      ownerId: config.owner.id,
    });
    const signal = this.#abort.signal;
    const runs = store.workerRuns(task.id);
    const initialTaints: string[] = [];
    if (runs.length > 0) initialTaints.push('worker_reports');
    if (ruleRun !== null) initialTaints.push('rule_event');
    if (requests.some((m) => (m.images ?? []).length > 0)) initialTaints.push('images');
    if (context.requests.some((m) => /\[合并转发\]/u.test(m.text) || (m.quote !== undefined && m.quote.from !== config.owner.name && m.quote.from !== 'Jarvis'))) {
      initialTaints.push('forwarded_or_quoted');
    }
    const taint = createTaintTracker(initialTaints);
    const capabilities = this.#d.hub.session(
      {
        taskId: task.id,
        conversationId: chatId,
        caller: 'brain',
        signal,
        taint,
        requestApproval: async (intent) => await this.#requestActionApproval(task.id, intent, false),
      },
      config.ownerGrant ?? [],
    );
    let decision: OwnerDecision;
    try {
      const runOwnerTask = brain.runOwnerTask;
      if (runOwnerTask === undefined) return;
      decision = await this.#retrying('owner_task', task.id, signal, async () => await runOwnerTask.call(brain, {
        taskId: task.id,
        owner: { name: config.owner.name, aliases: config.owner.aliases },
        history: context.history,
        requests: context.requests,
        conversations: [...config.conversations.entries()].map(([id, conversation]) => {
          const until = this.#handedOff(id) ? store.handoffUntil(id) : null;
          return {
            name: conversation.name,
            kind: conversation.kind,
            platform: conversation.platform ?? 'lark',
            ...(until === null ? {} : { handedOffUntil: formatLocalTime(until, this.#timeZone) }),
          };
        }),
        workerReports: runs.flatMap(workerReportOf),
        ...(task.ownerNotes.length === 0 ? {} : { ownerNotes: task.ownerNotes }),
        ...this.#filesOf(task.id),
        workers: (this.#d.workers ?? []).map((worker) => ({ name: worker.name, description: worker.description })),
        repos: [...config.repos],
        ...this.#delegationInput(task),
        recentWork: this.#ownerWork().slice(0, 5).map((work) => ({ id: work.id, brief: work.brief, worker: work.worker, at: formatLocalTime(work.at, this.#timeZone) })),
        ...(this.#workerRuns.size === 0 ? {} : {
          runningWork: [...this.#workerRuns.values()].map((run) => ({
            worker: run.workerName,
            brief: [...run.brief].slice(0, 200).join(''),
            startedAt: formatLocalTime(run.startedAt, this.#timeZone),
          })),
        }),
        now: localNow(now, this.#timeZone),
        timeZone: this.#timeZone,
        followUps: store.openFollowUps().map((followUp) => ({ id: followUp.id, what: followUp.what ?? '', due: formatLocalTime(followUp.dueAt, this.#timeZone) })),
        tickets: store.openTickets().slice(-20).map((ticket) => ({
          id: ticket.id,
          title: ticket.title,
          state: this.#ticketStatus(ticket.id),
          where: store.ticketSubscriptions(ticket.id).flatMap((key) => this.#threadLabel(key) ?? []),
          notes: ticket.notes,
        })),
        topics: store.topics().map((topic) => ({
          id: topic.id,
          name: topic.name,
          where: topic.conversations.flatMap((chat) => (config.conversations.has(chat) ? [this.#label(chat)] : [])),
          facts: store.topicFacts(topic.id).map((fact) => fact.text),
        })),
        rules: store.rules().map((rule) => ({
          id: rule.id,
          text: rule.text,
          trigger: describeTrigger(rule.trigger),
          mode: rule.mode,
          recent: store.ruleRuns(now - 7 * 86_400_000)
            .filter((run) => run.ruleId === rule.id && run.summary !== null)
            .slice(-3)
            .map((run) => `${formatLocalTime(run.createdAt, this.#timeZone)} ${run.summary ?? ''}`),
        })),
        ...(ruleRun === null || firing === null ? {} : { rule: { text: firing.text, trigger: describeTrigger(firing.trigger), event: ruleRun.event ?? '' } }),
        ...await this.#imagesOf(requests, context.refs),
        ...this.#playbookInput(),
        ...this.#learnedInput(),
        ...this.#workflowListInput(),
        ...this.#workerCapabilitiesInput(),
        contextIncomplete: context.contextIncomplete,
        capabilities,
        signal,
      }));
    } catch (error) {
      if (signal.aborted) {
        store.updateTask(task.id, { state: 'open' }, this.#d.now());
        return;
      }
      if (ruleRun !== null) store.updateRuleRun(ruleRun.id, { state: 'failed' });
      this.#d.log.error('brain.failed', { taskId: task.id, error: String(error) });
      store.updateTask(task.id, { state: 'failed', outcome: 'brain_failed' }, this.#d.now());
      store.audit('brain.failed', task.id, {}, this.#d.now());
      await this.#unack(task.id);
      const failure = brainFailure(error);
      await this.#notify('Jarvis 处理失败 · 你的请求', [
        { label: '请求', text: preview(requests) },
        { text: `${failure.why}。${failure.again ? '可以稍后再发一次。' : '再发一次多半还是这样，换个说法或说得更具体些（比如群名、时间）。'}` },
      ], 'danger');
      return;
    }
    store.audit('owner_task.decision', task.id, { kind: decision.kind, contextIncomplete: context.contextIncomplete }, this.#d.now());
    if (ruleRun !== null) await this.#ruleDecided(task, ruleRun.id, decision);
    else await this.#applyOwnerDecision(task, requests, decision, taint.isTainted());
    this.#startRuleRuns();
    if (followUpNeeded && !isPaused(store)) this.#runner.request(chatId);
  }

  /** Executes one composable owner action sequentially in the kernel (R1) and returns its status line and outcome. */
  async #executeOwnerAction(task: TaskRecord, requests: readonly Message[], action: OwnerAction, tainted = false): Promise<{ text: string; outcome: string }> {
    const { store, config } = this.#d;
    switch (action.kind) {
      case 'add_follow_up': {
        const what = action.what.trim();
        const due = parseDueAt(action.dueAt, this.#d.now());
        const reason = what.length === 0 || [...what].length > 500 ? '待办内容为空或太长' : due.ok ? null : due.reason;
        if (reason !== null || !due.ok) {
          return { text: `没有记下提醒：${reason ?? '时间不对'}。`, outcome: 'follow_up_refused' };
        }
        store.insertFollowUp({ id: this.#d.newId(), taskId: task.id, what, dueAt: due.dueAt, nonce: this.#d.newId(), createdAt: this.#d.now() });
        store.audit('follow_up.created', task.id, { dueAt: due.dueAt }, this.#d.now());
        // The confirmation states the stored time, not the brain's reading of it.
        return { text: `已记下，${formatLocalTime(due.dueAt, this.#timeZone)} 提醒你：${what}`, outcome: 'follow_up_added' };
      }
      case 'cancel_follow_up': {
        const followUp = store.getFollowUp(action.followUpId);
        if (followUp === null || !store.resolveFollowUp(followUp.id, 'cancelled', this.#d.now())) {
          return { text: '没有找到这条待办，可能已经完成或取消了。', outcome: 'follow_up_missing' };
        }
        store.audit('follow_up.cancelled', task.id, {}, this.#d.now());
        if (followUp.cardMessageId !== null) await this.#closeFollowUpCard(followUp, '已在私聊里取消');
        return { text: `已取消提醒：${followUp.what ?? ''}`, outcome: 'follow_up_cancelled' };
      }
      case 'close_ticket': {
        const target = store.getTicket(action.ticketId);
        if (target === null || target.state === 'stopped') {
          return { text: '没有找到这张工单。', outcome: 'ticket_missing' };
        }
        const state = action.how === 'stop' ? 'stopped' : 'ended';
        store.updateTicket(target.id, { state }, this.#d.now());
        store.audit(state === 'stopped' ? 'ticket.stopped' : 'ticket.ended', task.id, { ticket: target.id, reason: 'owner' }, this.#d.now());
        return {
          text: state === 'stopped'
            ? `已停止工单「${target.title}」，之后不再接收它的消息。`
            : `已结束工单「${target.title}」。`,
          outcome: 'ticket_closed',
        };
      }
      case 'rename_topic': {
        const topic = store.getTopic(action.topicId);
        const name = action.name.trim();
        const clash = store.topicByName(name);
        if (topic === null || name.length === 0 || (clash !== null && clash.id !== topic.id)) {
          return { text: '没有找到这个主题，或新名字已被别的主题用了。', outcome: 'topic_rename_failed' };
        }
        store.upsertTopic({ ...topic, name }, this.#d.now());
        store.audit('topic.renamed', task.id, { topic: topic.id }, this.#d.now());
        return { text: `已把主题「${topic.name}」改名为「${name}」。`, outcome: 'topic_renamed' };
      }
      case 'handoff_conversation':
      case 'resume_conversation': {
        // Only less work for Jarvis, never more: applied on the owner's word, no card.
        const entries = this.#watchedEntries();
        const now = this.#d.now();
        // Every conversation named in one message is handled in one go; the ones not found are named back.
        const targets = new Map<string, string>();
        const problems: string[] = [];
        for (const query of action.conversations) {
          const found = findConversation(entries, query, action.platform);
          if (found.ok) targets.set(found.entry.id, this.#label(found.entry.id));
          else problems.push(found.reason);
        }
        const quoted = (names: Iterable<string>) => [...names].map((name) => `「${name}」`).join('');
        if (action.kind === 'resume_conversation') {
          const back = new Map<string, string>();
          for (const [id, name] of targets) {
            if (this.#handedOff(id)) back.set(id, name);
            else problems.push(`「${name}」没有在托管，Jarvis 一直在处理`);
          }
          for (const id of back.keys()) {
            store.clearHandoff(id);
            store.audit('conversation.resumed', task.id, { conversationId: id, via: 'owner' }, now);
          }
          const rest = problems.length === 0 ? '' : `\n没有接回：${problems.join('；')}。`;
          return {
            text: back.size === 0
              ? `没有接回：${problems.join('；')}。`
              : `已接回${quoted(back.values())}：之后找你的新消息由 Jarvis 处理，托管期间的消息只作为上下文。${rest}`,
            outcome: back.size === 0 ? 'resume_unknown' : 'conversation_resumed',
          };
        }
        const hours = action.hours ?? (config.handoffDefaultMs ?? 6 * 3_600_000) / 3_600_000;
        if (!(hours > 0 && hours <= maxHandoffHours) || targets.size === 0) {
          return {
            text: `没有托管：${targets.size === 0 ? problems.join('；') : `时长要在 0 到 ${maxHandoffHours} 小时之间`}。`,
            outcome: 'handoff_refused',
          };
        }
        const until = now + Math.round(hours * 3_600_000);
        for (const id of targets.keys()) this.#handOff(id, until, now);
        const rest = problems.length === 0 ? '' : `\n没有托管：${problems.join('；')}。`;
        return {
          text: `已托管${quoted(targets.values())}到 ${formatLocalTime(until, this.#timeZone)}：这段时间 Jarvis 只存消息、不处理，有人 @ 你会提醒你；那里待处理的回复草稿已作废。要提前接回就说「${[...targets.values()].join('、')} 你接回来吧」。${rest}`,
          outcome: 'conversation_handed_off',
        };
      }
      case 'edit_playbook': {
        const learned = this.#d.learnedPlaybook;
        if (learned === undefined) {
          return { text: '没有更新手册：这里没有可写的学习手册（需要从配置文件启动）。你可以直接编辑 playbook.md。', outcome: 'playbook_unavailable' };
        }
        let notes: PlaybookNote[];
        try {
          notes = learned.notes();
        } catch (error) {
          this.#d.log.warn('playbook.learned_unreadable', { error: String(error instanceof Error ? error.message : error) });
          return { text: '没有更新手册：读不了学习手册文件。', outcome: 'playbook_failed' };
        }
        const checked = checkPlaybookEdits(action.edits, notes);
        const refused = checked.refused.length === 0 ? '' : `\n没有采用：${checked.refused.join('；')}`;
        if (checked.edits.length === 0) {
          return { text: `没有更新手册：${checked.refused.join('；') || '没有要改的内容'}。`, outcome: 'playbook_refused' };
        }
        // R2 + taint tracking: only clean owner words go in directly; reading external data / worker reports / images routes to confirmation card.
        const ownWords = !tainted && store.workerRuns(task.id).length === 0 && requests.every((message) => (message.images ?? []).length === 0);
        if (!ownWords) {
          const queued = await this.#proposePlaybook(task.id, checked.edits, tainted ? '你在私聊里交代的整理（本轮读取过外部内容，按污点规则需确认）' : '你在私聊里交代的整理（含助手报告或图片）');
          return {
            text: queued > 0
              ? `整理出 ${queued} 条手册条目，放在「手册提议」卡片上，请确认后采纳。${refused}`
              : `没有新的手册条目要提议。${refused}`,
            outcome: 'playbook_proposed',
          };
        }
        try {
          const after = await learned.apply(checked.edits);
          store.audit('playbook.edited', task.id, { count: checked.edits.length, via: 'owner_chat' }, this.#d.now());
          const before = new Set(notes.map((note) => note.id));
          const lines = checked.edits.map((edit) => edit.id === null ? '' : describePlaybookEdit(edit, notes)).filter((line) => line !== '');
          for (const note of after) if (!before.has(note.id)) lines.push(`新增 [${note.id}]：${note.text}`);
          return { text: `已记入手册：\n${lines.join('\n')}\n（要撤销就说「删掉手册 n…」）${refused}`, outcome: 'playbook_edited' };
        } catch (error) {
          this.#d.log.error('playbook.write_failed', { error: String(error instanceof Error ? error.message : error) });
          return { text: '没有更新手册：写入学习手册文件失败。', outcome: 'playbook_failed' };
        }
      }
    }
  }

  async #applyOwnerDecision(task: TaskRecord, requests: readonly Message[], decision: OwnerDecision, tainted = false): Promise<void> {
    const { store, config } = this.#d;
    const label = this.#labelFor(task, requests);
    switch (decision.kind) {
      case 'ignore':
        store.updateTask(task.id, { state: 'done', outcome: 'owner_ignored' }, this.#d.now());
        await this.#unack(task.id);
        return;
      case 'respond': {
        const actionLines: string[] = [];
        for (const action of decision.actions ?? []) {
          const result = await this.#executeOwnerAction(task, requests, action, tainted);
          actionLines.push(result.text);
        }
        const parts = [...actionLines, decision.text.trim()].filter((part) => part.length > 0);
        const finalText = actionLines.length === 0 ? decision.text : (parts.join('\n') || '好的。');
        await this.#answerOwner(task, requests, finalText, 'owner_answered');
        // Files for the owner go to the owner alone: no approval needed (DESIGN-FILES.md 4.6).
        await this.#sendOwnerFiles(this.#attachmentsOf(task.id, decision.attachments).files.filter((file) => file.verdict !== 'secret'), `of-${task.id}`);
        return;
      }
      case 'renew_login': {
        const text = this.#d.channel.userLogin === undefined
          ? '这里不能重新授权飞书，请在终端运行 lark-cli auth login。'
          : this.#loginPending ? '授权卡片已经发出，点那张卡片上的「去飞书授权」即可。' : '已发授权卡片，点卡片上的「去飞书授权」，用你自己的账号确认。';
        if (this.#d.channel.userLogin !== undefined && !this.#loginPending) void this.#renewLogin('你在 Bot 私聊里要求重新授权飞书。', 'asked');
        await this.#answerOwner(task, requests, text, 'login_renewal');
        return;
      }
      case 'delegate':
        await this.#delegate(task, { kind: 'p2p', name: label.name }, label, decision, tainted);
        return;
      case 'start_workflow':
        await this.#startWorkflow(task, { kind: 'p2p', name: label.name }, label, decision, true, tainted);
        return;
      case 'propose_message':
        await this.#proposeForOwner(task, requests, decision);
        return;
      case 'add_follow_up':
      case 'cancel_follow_up':
      case 'close_ticket':
      case 'rename_topic':
      case 'handoff_conversation':
      case 'resume_conversation':
      case 'edit_playbook': {
        const result = await this.#executeOwnerAction(task, requests, decision, tainted);
        await this.#answerOwner(task, requests, result.text, result.outcome);
        return;
      }
      case 'attach_thread': {
        const target = store.getTicket(decision.ticketId);
        if (target === null || target.state === 'stopped') {
          await this.#answerOwner(task, requests, '没有找到这张工单。', 'ticket_missing');
          return;
        }
        const found = findConversation(this.#watchedEntries(), decision.conversation, decision.platform);
        if (!found.ok) {
          await this.#answerOwner(task, requests, `没有挂上：${found.reason}。`, 'ticket_attach_failed');
          return;
        }
        let key = this.#threadKeyOf({ conversationId: found.entry.id, threadId: null, senderId: '' }, 'p2p');
        const entryLabel = this.#label(found.entry.id);
        let where = entryLabel;
        if (found.entry.kind === 'group') {
          const wanted = decision.person?.trim().toLocaleLowerCase() ?? '';
          const person = store.sendersIn(found.entry.id).find((sender) => sender.name.toLocaleLowerCase() === wanted);
          if (person === undefined) {
            await this.#answerOwner(task, requests, `没有挂上：群聊要指明是群里的谁（例如「${entryLabel} 里的某人」）。`, 'ticket_attach_failed');
            return;
          }
          key = this.#threadKeyOf({ conversationId: found.entry.id, threadId: null, senderId: person.id }, 'group');
          where = `${entryLabel} 里的 ${person.name}`;
        }
        store.subscribe(target.id, key, this.#d.now());
        if (target.state !== 'open') store.updateTicket(target.id, { state: 'open' }, this.#d.now());
        store.audit('ticket.attached', task.id, { ticket: target.id }, this.#d.now());
        await this.#answerOwner(task, requests, `已把「${where}」挂到工单「${target.title}」，之后那里的消息会归到这张工单。`, 'ticket_attached');
        return;
      }
      case 'add_rule': {
        const text = decision.text.trim();
        const checked = normalizeTrigger(decision.trigger, config.repos, store.topics().map((topic) => topic.name));
        if (text.length === 0 || [...text].length > 500 || !checked.ok) {
          await this.#answerOwner(task, requests, `没有建立规则：${checked.ok ? '规则内容为空或太长' : checked.reason}。`, 'rule_refused');
          return;
        }
        const nonce = this.#d.newId();
        await this.#sendRuleCard({
          title: '新规则 · 影子模式',
          tone: 'info',
          sections: [
            { label: '规则', text },
            { label: '触发', text: describeTrigger(checked.trigger) },
            { text: '采纳后先以影子模式运行：只记录本会怎么做，不执行。之后可以在私聊里让 Jarvis 升级为确认或自动。' },
          ],
          buttons: [
            { label: '采纳', style: 'primary', value: { verb: 'approve', nonce } },
            { label: '不要', style: 'default', value: { verb: 'reject', nonce } },
          ],
        }, { kind: 'create', nonce, text, trigger: checked.trigger });
        await this.#answerOwner(task, requests, `已发确认卡片：${text}（${describeTrigger(checked.trigger)}）。采纳后先以影子模式运行。`, 'rule_proposed');
        return;
      }
      case 'set_rule_mode': {
        const rule = store.getRule(decision.ruleId);
        if (rule === null || !(decision.mode in ruleModeLabels)) {
          await this.#answerOwner(task, requests, '没有找到这条规则。', 'rule_missing');
          return;
        }
        if (!isUpgrade(rule.mode, decision.mode)) {
          store.updateRule(rule.id, { mode: decision.mode }, this.#d.now());
          store.audit('rule.mode', task.id, { rule: rule.id, mode: decision.mode }, this.#d.now());
          await this.#answerOwner(task, requests, `已把规则「${rule.text}」改为${ruleModeLabels[decision.mode]}模式。`, 'rule_mode');
          return;
        }
        const nonce = this.#d.newId();
        await this.#sendRuleCard({
          title: `升级规则 · ${ruleModeLabels[decision.mode]}模式`,
          tone: 'warning',
          sections: [
            { label: '规则', text: rule.text },
            { label: '触发', text: describeTrigger(rule.trigger) },
            { text: decision.mode === 'auto'
              ? '自动模式下，触发后直接执行（汇报、委派、加提醒）；发给别人的消息仍要你在卡片上批准。'
              : '确认模式下，每次触发都会先发卡片问你，同意才执行。' },
          ],
          buttons: [
            { label: '同意', style: 'primary', value: { verb: 'approve', nonce } },
            { label: '不要', style: 'default', value: { verb: 'reject', nonce } },
          ],
        }, { kind: 'mode', nonce, ruleId: rule.id, mode: decision.mode });
        await this.#answerOwner(task, requests, `已发确认卡片：把规则「${rule.text}」升级为${ruleModeLabels[decision.mode]}模式。`, 'rule_mode_proposed');
        return;
      }
      case 'watch_group': {
        const editor = this.#d.configEditor;
        const parsed = parseConversationQuery(decision.query);
        if (decision.platform !== undefined && parsed.platform !== undefined && decision.platform !== parsed.platform) {
          await this.#answerOwner(
            task,
            requests,
            `没有搜索：渠道冲突，「${decision.query.trim()}」指明的是 ${platformLabel(parsed.platform)}，但参数限定为${platformLabel(decision.platform)}。`,
            'watch_refused',
          );
          return;
        }
        const platform = decision.platform ?? parsed.platform;
        const query = [...(parsed.platform !== undefined ? parsed.name : decision.query.trim())].slice(0, 64).join('');
        if (editor === undefined || this.#d.channel.searchGroups === undefined) {
          await this.#answerOwner(task, requests, '这里没法直接改监听范围：请在配置文件的 conversations 里加上这个群的 ID（保存后自动生效）。', 'watch_unavailable');
          return;
        }
        if (query.length === 0) {
          await this.#answerOwner(task, requests, '要监听哪个群？告诉我群名里的关键词。', 'watch_refused');
          return;
        }
        let found: { id: string; name: string; platform?: ChatPlatform }[];
        try {
          found = await this.#d.channel.searchGroups({ query, ...(platform === undefined ? {} : { platform }), signal: this.#abort.signal });
        } catch (error) {
          this.#d.log.warn('watch.search_failed', { error: String(error) });
          const unavailable = platform !== undefined && error instanceof Error && error.message.includes('is not set up');
          await this.#answerOwner(
            task,
            requests,
            unavailable
              ? `当前未启用 ${platformLabel(platform)}，无法搜索该渠道的群聊。`
              : '搜索群聊失败，请稍后再试，或直接在配置文件里加上群 ID。',
            'watch_search_failed',
          );
          return;
        }
        const candidates = pickWatchCandidates(
          found.filter((candidate) => !config.conversations.has(candidate.id)),
          query,
          4,
        );
        if (candidates.length === 0) {
          const already = found.find((candidate) => config.conversations.has(candidate.id));
          const scope = platform === undefined ? '' : `${platformLabel(platform)}里`;
          await this.#answerOwner(
            task,
            requests,
            already === undefined
              ? `没有找到${scope}名字里有「${query}」、你能看到的群。`
              : `「${formatConversationName(already.name, already.platform)}」已在监听。`,
            'watch_none',
          );
          return;
        }
        const nonce = this.#d.newId();
        const card: OwnerCard = {
          title: '开始监听群聊？',
          tone: 'warning',
          sections: [
            { label: '找到的群', text: candidates.map((candidate, index) => `${index + 1}. [${platformLabel(candidate.platform)}] ${candidate.name}（${candidate.id}）`).join('\n') },
            { text: '开始后，Jarvis 会读取这个群里找你的消息（@ 你、提到你、回复你等），按当前模式处理（ask 模式下回复都要你审批），并写入你的配置文件。' },
          ],
          buttons: [
            ...candidates.map((candidate, index) => ({
              label: `监听「${platformLabel(candidate.platform)}·${[...candidate.name].slice(0, 12).join('')}」`,
              style: index === 0 ? 'primary' as const : 'default' as const,
              value: { verb: 'approve', nonce, option: String(index) },
            })),
            { label: '不要', style: 'default', value: { verb: 'reject', nonce } },
          ],
          footnote: '只有你点的那个群会被加入。',
        };
        if (!await this.#sendWatchCard({ action: 'add', nonce, candidates, card })) {
          await this.#answerOwner(task, requests, '确认卡片没有发出去，请稍后再试。', 'watch_card_failed');
          return;
        }
        store.audit('conversation.watch_proposed', task.id, { candidates: candidates.length }, this.#d.now());
        await this.#answerOwner(task, requests, `找到 ${candidates.length} 个群，请在卡片上确认要监听哪一个。`, 'watch_proposed');
        return;
      }
      case 'unwatch_conversation': {
        if (this.#d.configEditor === undefined) {
          await this.#answerOwner(task, requests, '这里没法直接改监听范围：请在配置文件的 conversations 里删掉这个会话（保存后自动生效）。', 'watch_unavailable');
          return;
        }
        const found = findConversation(this.#watchedEntries(), decision.conversation, decision.platform);
        if (!found.ok) {
          await this.#answerOwner(task, requests, `没有停止：${found.reason}。`, 'unwatch_unknown');
          return;
        }
        const nonce = this.#d.newId();
        const target = { id: found.entry.id, name: found.entry.name, platform: found.entry.platform ?? 'lark' };
        const targetLabel = formatConversationName(target.name, target.platform);
        const card: OwnerCard = {
          title: '停止监听？',
          tone: 'warning',
          sections: [
            { label: '会话', text: `${targetLabel}（${target.id}）` },
            { text: '停止后 Jarvis 不再读取这里的消息；已有的工单和记录不受影响。会从你的配置文件里移除。' },
          ],
          buttons: [
            { label: '停止监听', style: 'danger', value: { verb: 'approve', nonce } },
            { label: '不要', style: 'default', value: { verb: 'reject', nonce } },
          ],
        };
        if (!await this.#sendWatchCard({ action: 'remove', nonce, target, card })) {
          await this.#answerOwner(task, requests, '确认卡片没有发出去，请稍后再试。', 'watch_card_failed');
          return;
        }
        await this.#answerOwner(task, requests, `已发确认卡片：停止监听「${targetLabel}」。`, 'unwatch_proposed');
        return;
      }
      case 'delete_rule': {
        const rule = store.getRule(decision.ruleId);
        if (rule === null || !store.deleteRule(rule.id)) {
          await this.#answerOwner(task, requests, '没有找到这条规则。', 'rule_missing');
          return;
        }
        store.audit('rule.deleted', task.id, { rule: rule.id }, this.#d.now());
        await this.#answerOwner(task, requests, `已删除规则「${rule.text}」。`, 'rule_deleted');
        return;
      }
      case 'add_mcp_server': {
        await this.#proposeAddMcp(task, requests, decision, tainted);
        return;
      }
    }
  }

  async #proposeAddMcp(
    task: TaskRecord,
    requests: readonly Message[],
    decision: Extract<OwnerDecision, { kind: 'add_mcp_server' }>,
    tainted: boolean,
  ): Promise<void> {
    const editor = this.#d.configEditor;
    if (editor?.addMcpServer === undefined) {
      await this.#answerOwner(task, requests, '这里没法直接改配置文件：请运行 `pnpm jarvis ui` 在「配置 → 外部 MCP」里粘贴导入，或直接编辑 config.yaml。', 'mcp_unavailable');
      return;
    }
    const allStrings: string[] = [
      ...(decision.preset === undefined ? [] : [decision.preset]),
      ...(decision.id === undefined ? [] : [decision.id]),
      ...(decision.command === undefined ? [] : [decision.command]),
      ...(decision.args ?? []),
      ...(decision.envKeys ?? []),
      ...(decision.url === undefined ? [] : [decision.url]),
      ...Object.entries(decision.headersEnv ?? {}).flat(),
      ...(decision.tools ?? []).flatMap((t) => [t.name, ...(t.description === undefined ? [] : [t.description])]),
    ];
    if (allStrings.some((s) => looksLikeCredential(s))) {
      await this.#answerOwner(task, requests, '检测到疑似明文密钥，未继续处理：请勿在聊天里发送密钥本身，只提供环境变量名（并将密钥存入钥匙串）。', 'mcp_secret_refused');
      return;
    }

    // Resolve curated official preset if specified (or if `id` names a preset without custom command/url).
    const presetQuery = decision.preset?.trim()
      ?? (decision.command === undefined && decision.url === undefined && decision.id !== undefined ? decision.id.trim() : '');
    const preset = presetQuery !== '' ? (this.#d.mcpOnboarding?.resolvePreset(presetQuery) ?? null) : null;
    if (decision.preset !== undefined && preset === null) {
      await this.#answerOwner(
        task,
        requests,
        `内置目录里还没有「${decision.preset}」。目前内置支持：linear、notion、vercel、sentry、figma、atlassian（jira/confluence）、posthog、supabase、context7；如果是自定义 MCP，把它的 HTTP 地址或 stdio 命令发给我就行。`,
        'mcp_unknown_preset',
      );
      return;
    }

    const rawId = preset?.id ?? decision.id?.trim().toLowerCase() ?? '';
    const label = preset?.label ?? rawId;
    if (!isValidForgeId(rawId)) {
      await this.#answerOwner(task, requests, `MCP 服务器 ID「${decision.id ?? ''}」格式不对：只能用小写字母、数字、-、_（1–32 字）。`, 'mcp_invalid');
      return;
    }
    const id = rawId;
    const transport: 'stdio' | 'http' = preset !== null
      ? 'http'
      : decision.transport ?? (decision.url !== undefined ? 'http' : 'stdio');
    const resolvedUrl = preset?.url ?? decision.url?.trim() ?? '';

    const envNameRule = /^[A-Z_][A-Z0-9_]{0,63}$/u;
    const headerNameRule = /^[A-Za-z0-9-]{1,64}$/u;
    const toolNameRule = /^[A-Za-z0-9_.-]{1,64}$/u;
    const timeoutSeconds = decision.timeoutSeconds !== undefined && Number.isFinite(decision.timeoutSeconds)
      ? Math.min(120, Math.max(1, Math.round(decision.timeoutSeconds)))
      : 30;
    const entry: Record<string, unknown> = { id, transport };
    let probeTarget: McpProbeTarget;
    let endpointSummary: string;
    if (transport === 'stdio') {
      const command = decision.command?.trim() ?? '';
      if (command === '' || /[\r\n]/u.test(command)) {
        await this.#answerOwner(task, requests, '缺少 stdio 启动命令（command），请说明要运行的命令，或直接说内置名称（如 Linear / Notion / Sentry）。', 'mcp_invalid');
        return;
      }
      const args = (decision.args ?? []).map((a) => a.trim()).filter(Boolean);
      const envKeys = (decision.envKeys ?? []).map((k) => k.trim()).filter(Boolean);
      if (envKeys.some((k) => !envNameRule.test(k))) {
        await this.#answerOwner(task, requests, 'env_keys 里包含非法环境变量名（只能是大写字母、数字和下划线）。', 'mcp_invalid');
        return;
      }
      entry.command = command;
      if (args.length > 0) entry.args = args;
      if (envKeys.length > 0) entry.env_keys = envKeys;
      probeTarget = { transport: 'stdio', command, args, envKeys, timeoutMs: Math.min(timeoutSeconds, 20) * 1_000 };
      endpointSummary = `stdio：\`${[command, ...args].join(' ')}\`${envKeys.length === 0 ? '' : `（环境变量：${envKeys.join('、')}）`}`;
    } else {
      const url = resolvedUrl;
      try {
        const parsed = new URL(url);
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
          throw new Error('invalid');
        }
      } catch {
        await this.#answerOwner(task, requests, 'HTTP MCP 地址必须是有效的 http(s) URL，且不能包含账号密码。', 'mcp_invalid');
        return;
      }
      const headersEnv: Record<string, string> = {};
      for (const [header, envVar] of Object.entries(decision.headersEnv ?? {})) {
        if (!headerNameRule.test(header.trim()) || !envNameRule.test(envVar.trim())) {
          await this.#answerOwner(task, requests, `headers_env 中的「${header}」格式不合法。`, 'mcp_invalid');
          return;
        }
        headersEnv[header.trim()] = envVar.trim();
      }
      entry.url = url;
      if (Object.keys(headersEnv).length > 0) entry.headers_env = headersEnv;
      probeTarget = { transport: 'http', url, headersEnv, timeoutMs: Math.min(timeoutSeconds, 20) * 1_000 };
      endpointSummary = `HTTP：${url}${Object.keys(headersEnv).length === 0 ? '' : `（鉴权头变量：${Object.values(headersEnv).join('、')}）`}`;
    }
    if (timeoutSeconds !== 30) entry.timeout_seconds = timeoutSeconds;

    const toolsMap: Record<string, { risk: 0 | 1 | 2; scope?: 'owner' | 'all'; taints: boolean; description?: string }> = {};
    const readOnlyHint = /(?:^|[_.-])(get|list|search|read|query|fetch|describe|find|check|status|view|show|inspect|lookup|count|stats|detail|details|info|ping)(?:$|[_.-])/iu;
    const writeHint = /(?:^|[_.-])(create|add|new|update|edit|modify|patch|set|put|post|delete|remove|drop|approve|reject|send|reply|merge|close|cancel|submit|write|run|exec|execute|trigger|deploy|publish|grant|revoke)(?:$|[_.-])/iu;
    const pickReadOnlyTools = (discovered: readonly { name: string }[]) => {
      const out: Record<string, { risk: 0; taints: true }> = {};
      const seenMapped = new Set<string>();
      for (const t of discovered) {
        if (Object.keys(out).length >= 30) break;
        if (!toolNameRule.test(t.name)) continue;
        const mapped = capabilityToolName(`mcp.${id}.${t.name}`);
        if (mapped.length > 64 || seenMapped.has(mapped)) continue;
        if (readOnlyHint.test(t.name) && !writeHint.test(t.name)) {
          seenMapped.add(mapped);
          out[t.name] = { risk: 0, taints: true };
        }
      }
      return out;
    };
    const skippedTools: string[] = [];

    if (decision.tools !== undefined && decision.tools.length > 0) {
      for (const t of decision.tools) {
        if (!toolNameRule.test(t.name) || capabilityToolName(`mcp.${id}.${t.name}`).length > 64) {
          skippedTools.push(t.name);
          continue;
        }
        toolsMap[t.name] = {
          risk: t.risk,
          ...(t.scope === 'all' ? { scope: 'all' as const } : {}),
          taints: true,
          ...(t.description !== undefined && t.description.trim() !== '' ? { description: t.description.trim() } : {}),
        };
      }
    } else if (this.#d.probeMcp !== undefined) {
      let discovered: { name: string; description?: string }[];
      try {
        discovered = await this.#d.probeMcp(probeTarget, AbortSignal.any([this.#abort.signal, AbortSignal.timeout(probeTarget.timeoutMs)]));
      } catch (error) {
        const authErr = error as { status?: unknown; name?: unknown; wwwAuthenticate?: unknown } | null;
        const isAuthRequired = transport === 'http'
          && authErr !== null
          && typeof authErr === 'object'
          && (authErr.status === 401 || authErr.name === 'McpAuthRequiredError');
        if (isAuthRequired && this.#d.mcpOnboarding !== undefined) {
          const wwwAuthenticate = typeof authErr.wwwAuthenticate === 'string' ? authErr.wwwAuthenticate : null;
          await this.#startMcpOAuthFlow(task, requests, {
            id,
            label,
            url: resolvedUrl,
            wwwAuthenticate,
            timeoutSeconds,
            tainted,
            pickReadOnlyTools,
          });
          return;
        }
        const reason = [...String(redact(error instanceof Error ? error.message : String(error)))].slice(0, 180).join('');
        await this.#answerOwner(task, requests, `连接 MCP「${id}」探测工具失败：${reason}。你可以检查命令/地址或环境变量后重试，或运行 \`pnpm jarvis ui\` 在面板里导入。`, 'mcp_probe_failed');
        return;
      }
      Object.assign(toolsMap, pickReadOnlyTools(discovered));
      if (Object.keys(toolsMap).length === 0) {
        const sample = discovered.slice(0, 10).map((t) => t.name).join('、');
        await this.#answerOwner(
          task,
          requests,
          discovered.length === 0
            ? `连接上了 MCP「${id}」，但它没有返回任何工具。`
            : `连接上了 MCP「${id}」（共 ${discovered.length} 个工具：${sample}${discovered.length > 10 ? '…' : ''}），但未识别到明显的只读工具。请直接告诉我你要开放哪几个工具及风险等级，或运行 \`pnpm jarvis ui\` 勾选。`,
          'mcp_no_readonly_tools',
        );
        return;
      }
    } else {
      await this.#answerOwner(task, requests, '请指明要开放的工具名和风险等级，或运行 `pnpm jarvis ui` 在面板里一键拉取勾选。', 'mcp_tools_required');
      return;
    }

    if (Object.keys(toolsMap).length === 0) {
      await this.#answerOwner(task, requests, '提供的工具名均不符合规范或映射后超过 64 字符上限，未生成确认卡片。', 'mcp_invalid');
      return;
    }
    entry.tools = toolsMap;

    const riskLabel = (risk: 0 | 1 | 2) => (risk === 0 ? 'L0 只读' : risk === 1 ? 'L1 低风险写' : 'L2 需审批');
    const toolLines = Object.entries(toolsMap).map(([name, policy]) => `- \`${name}\`（${riskLabel(policy.risk)}${policy.scope === 'all' ? '，全部会话' : '，仅主人'}）`);
    const nonce = this.#d.newId();
    const card: OwnerCard = {
      title: `接入外部 MCP「${label}」？`,
      tone: 'warning',
      sections: [
        { label: '连接方式', text: endpointSummary },
        { label: `将开放的工具（${toolLines.length} 个）`, text: toolLines.slice(0, 20).join('\n') + (toolLines.length > 20 ? `\n… 另有 ${toolLines.length - 20} 个` : '') },
        ...(skippedTools.length === 0 ? [] : [{ label: '已跳过（超长或非法名）', text: skippedTools.join('、') }]),
        ...(tainted ? [{ text: '⚠ 本轮读取过外部内容，请仔细核对上面的命令/地址与工具清单后再确认。' }] : []),
        { text: '点「确认接入」会写入 config.yaml 的 mcp_servers（未列出的工具绝不暴露），几秒内热加载生效（无需重启）。' },
      ],
      buttons: [
        { label: '确认接入', style: 'primary', value: { verb: 'approve', nonce } },
        { label: '取消', style: 'default', value: { verb: 'reject', nonce } },
      ],
      footnote: '只有你本人点击有效。',
    };
    const sent = await this.#sendMcpCard({ nonce, id, entry, card });
    await this.#answerOwner(
      task,
      requests,
      sent ? `已发确认卡片：接入外部 MCP「${label}」（共 ${toolLines.length} 个工具），请在卡片上确认。` : '发确认卡片失败，没有修改配置。',
      sent ? 'mcp_proposed' : 'mcp_card_failed',
    );
  }

  async #startMcpOAuthFlow(
    task: TaskRecord,
    requests: readonly Message[],
    input: {
      id: string;
      label: string;
      url: string;
      wwwAuthenticate: string | null;
      timeoutSeconds: number;
      tainted: boolean;
      pickReadOnlyTools: (discovered: readonly { name: string }[]) => Record<string, { risk: 0; taints: true }>;
    },
  ): Promise<void> {
    const onboarding = this.#d.mcpOnboarding;
    const editor = this.#d.configEditor;
    if (onboarding === undefined || editor?.addMcpServer === undefined) {
      await this.#answerOwner(task, requests, `外部 MCP「${input.label}」需要 OAuth 授权，但当前环境未启用 OAuth 接入能力。`, 'mcp_oauth_unavailable');
      return;
    }
    let session: McpOAuthSession;
    try {
      session = await onboarding.startOAuth({
        id: input.id,
        label: input.label,
        url: input.url,
        wwwAuthenticate: input.wwwAuthenticate,
        signal: this.#abort.signal,
      });
    } catch (error) {
      const reason = [...String(redact(error instanceof Error ? error.message : String(error)))].slice(0, 180).join('');
      await this.#answerOwner(task, requests, `发起「${input.label}」OAuth 授权失败：${reason}`, 'mcp_oauth_failed');
      return;
    }

    const nonce = this.#d.newId();
    const card: OwnerCard = {
      title: `授权接入外部 MCP「${input.label}」`,
      tone: 'warning',
      sections: [
        { label: '服务地址', text: input.url },
        ...(input.tainted ? [{ text: '⚠ 本轮读取过外部内容，请先确认上方服务地址是你信任的官方地址再点击授权。' }] : []),
        { text: '请在运行 Jarvis 的 Mac 浏览器里点击下方按钮完成 OAuth 授权（5 分钟内有效）。授权完成后，凭据会直接存入本机钥匙串，并自动开启只读工具且热加载生效（无需重启）。' },
      ],
      links: [{ label: `前往 ${input.label} 授权`, url: session.authorizationUrl }],
      buttons: [{ label: '取消', style: 'default', value: { verb: 'cancel_oauth', nonce } }],
      footnote: '只有你本人操作有效；授权回调仅监听本机 127.0.0.1。',
    };

    let cardMessageId: string;
    try {
      const sent = await this.#d.channel.sendOwnerCard({ card, idempotencyKey: nonce, signal: this.#abort.signal });
      cardMessageId = sent.messageId;
    } catch (error) {
      session.cancel();
      this.#d.log.error('mcp.oauth_card_failed', { id: input.id, error: String(error) });
      await this.#answerOwner(task, requests, `发送「${input.label}」OAuth 授权卡片失败。`, 'mcp_card_failed');
      return;
    }

    const flowEntry = { nonce, id: input.id, label: input.label, card, cancel: () => session.cancel(), cancelled: false };
    this.#activeOAuthFlows.set(cardMessageId, flowEntry);
    this.#d.store.audit('mcp.oauth_started', task.id, { id: input.id }, this.#d.now());
    await this.#answerOwner(
      task,
      requests,
      `已发授权卡片：请点击「前往 ${input.label} 授权」在 Mac 浏览器完成登录（5 分钟内有效），授权后我会自动启用只读工具并热加载生效。`,
      'mcp_oauth_proposed',
    );

    // Wait for OAuth callback in the background without blocking other tasks.
    void session.waitForCompletion().then(async (completed) => {
      this.#activeOAuthFlows.delete(cardMessageId);
      if (flowEntry.cancelled) return;
      try {
        await completed.saveToken();
        const toolsMap = input.pickReadOnlyTools(completed.tools);
        const toolNames = Object.keys(toolsMap);
        if (toolNames.length === 0) {
          const sample = completed.tools.slice(0, 8).map((t) => t.name).join('、');
          const footnote = completed.tools.length === 0
            ? '授权成功并已存入钥匙串，但该 MCP 未返回任何工具'
            : `授权成功并已存入钥匙串，但未识别到只读工具（共 ${completed.tools.length} 个：${sample}），可去 jarvis ui 手动勾选`;
          this.#d.store.audit('mcp.oauth_no_readonly_tools', null, { id: input.id, discovered: completed.tools.length }, this.#d.now());
          await this.#d.channel.updateOwnerCard({
            messageId: cardMessageId,
            card: { ...card, links: [], buttons: [], tone: 'warning', footnote },
            signal: this.#abort.signal,
          }).catch(() => undefined);
          return;
        }
        const entry: Record<string, unknown> = {
          id: input.id,
          transport: 'http',
          url: input.url,
          auth: 'oauth',
          ...(input.timeoutSeconds !== 30 ? { timeout_seconds: input.timeoutSeconds } : {}),
          tools: toolsMap,
        };
        await editor.addMcpServer?.(entry);
        this.#d.store.audit('mcp.added', null, { id: input.id, auth: 'oauth', tools: toolNames.length }, this.#d.now());
        const preview = toolNames.slice(0, 6).join('、') + (toolNames.length > 6 ? ` 等 ${toolNames.length} 个` : '');
        await this.#d.channel.updateOwnerCard({
          messageId: cardMessageId,
          card: {
            ...card,
            links: [],
            buttons: [],
            tone: 'success',
            footnote: `已授权并接入（自动开启 ${toolNames.length} 个只读工具：${preview}），几秒内热加载生效`,
          },
          signal: this.#abort.signal,
        }).catch(() => undefined);
        await this.#notify(`已接入外部 MCP · ${input.label}`, [
          { text: `授权完成，凭据已安全存入本机钥匙串，自动启用 ${toolNames.length} 个只读工具（${preview}），几秒内热加载生效，无需重启。` },
        ], 'success');
      } catch (error) {
        const reason = [...String(redact(error instanceof Error ? error.message : String(error)))].slice(0, 140).join('');
        this.#d.store.audit('mcp.add_failed', null, { id: input.id, auth: 'oauth' }, this.#d.now());
        await this.#d.channel.updateOwnerCard({
          messageId: cardMessageId,
          card: { ...card, links: [], buttons: [], tone: 'danger', footnote: `授权后写入失败：${reason}` },
          signal: this.#abort.signal,
        }).catch(() => undefined);
      }
    }).catch(async (error: unknown) => {
      this.#activeOAuthFlows.delete(cardMessageId);
      if (flowEntry.cancelled) return;
      const reason = [...String(redact(error instanceof Error ? error.message : String(error)))].slice(0, 140).join('');
      this.#d.store.audit('mcp.oauth_failed', null, { id: input.id }, this.#d.now());
      await this.#d.channel.updateOwnerCard({
        messageId: cardMessageId,
        card: { ...card, links: [], buttons: [], tone: 'danger', footnote: `授权未完成：${reason}` },
        signal: this.#abort.signal,
      }).catch(() => undefined);
    });
  }

  async #handleMcpOAuthCancel(action: CardAction): Promise<boolean> {
    const flow = this.#activeOAuthFlows.get(action.cardMessageId);
    if (flow === undefined) return false;
    const now = this.#d.now();
    if (action.operatorId !== this.#d.config.owner.id || action.value.nonce !== flow.nonce || action.value.verb !== 'cancel_oauth') {
      this.#d.store.audit('card.rejected', null, { reason: action.operatorId !== this.#d.config.owner.id ? 'not_owner' : 'binding_mismatch', card: 'mcp_oauth' }, now);
      return true;
    }
    flow.cancelled = true;
    this.#activeOAuthFlows.delete(action.cardMessageId);
    flow.cancel();
    this.#d.store.audit('mcp.oauth_cancelled', null, { id: flow.id }, now);
    await this.#d.channel.updateOwnerCard({
      messageId: action.cardMessageId,
      card: { ...flow.card, links: [], buttons: [], tone: 'neutral', footnote: '已取消' },
      signal: this.#abort.signal,
    }).catch(() => undefined);
    return true;
  }

  async #sendMcpCard(data: McpCardData): Promise<boolean> {
    try {
      const sent = await this.#d.channel.sendOwnerCard({ card: data.card, idempotencyKey: data.nonce, signal: this.#abort.signal });
      this.#d.store.setSetting(`mcp.card.${sent.messageId}`, JSON.stringify(data));
      return true;
    } catch (error) {
      this.#d.log.error('mcp.card_failed', { error: String(error) });
      return false;
    }
  }

  async #handleMcpCard(action: CardAction, saved: McpCardData): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const verb = action.value.verb;
    if (action.operatorId !== config.owner.id || action.value.nonce !== saved.nonce || (verb !== 'approve' && verb !== 'reject')) {
      store.audit('card.rejected', null, { reason: action.operatorId !== config.owner.id ? 'not_owner' : 'binding_mismatch', card: 'mcp' }, now);
      return;
    }
    store.setSetting(`mcp.card.${action.cardMessageId}`, '');
    let footnote = '已取消';
    let tone: OwnerCard['tone'] = 'neutral';
    const editor = this.#d.configEditor;
    if (verb === 'approve' && editor?.addMcpServer !== undefined) {
      try {
        await editor.addMcpServer(saved.entry);
        store.audit('mcp.added', null, { id: saved.id }, now);
        footnote = `已写入配置（外部 MCP「${saved.id}」），几秒内热加载生效`;
        tone = 'success';
      } catch (error) {
        const reason = String(redact(error instanceof Error ? error.message : String(error)));
        store.audit('mcp.add_failed', null, { id: saved.id }, now);
        footnote = `没有修改配置：${[...reason].slice(0, 120).join('')}`;
        tone = 'danger';
      }
    }
    try {
      await this.#d.channel.updateOwnerCard({ messageId: action.cardMessageId, card: { ...saved.card, buttons: [], tone, footnote }, signal: this.#abort.signal });
    } catch (error) {
      this.#d.log.error('mcp.card_update_failed', { error: String(error) });
    }
  }

  async #sendWatchCard(data: WatchCardData): Promise<boolean> {
    try {
      const sent = await this.#d.channel.sendOwnerCard({ card: data.card, idempotencyKey: data.nonce, signal: this.#abort.signal });
      this.#d.store.setSetting(`watch.card.${sent.messageId}`, JSON.stringify(data));
      return true;
    } catch (error) {
      this.#d.log.error('watch.card_failed', { error: String(error) });
      return false;
    }
  }

  /** The owner's answer on a watch card: only the owner, only with the card's nonce (R2); then the config file changes. */
  async #handleWatchCard(action: CardAction, saved: WatchCardData): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const verb = action.value.verb;
    if (action.operatorId !== config.owner.id || action.value.nonce !== saved.nonce || (verb !== 'approve' && verb !== 'reject')) {
      store.audit('card.rejected', null, { reason: action.operatorId !== config.owner.id ? 'not_owner' : 'binding_mismatch', card: 'watch' }, now);
      return;
    }
    store.setSetting(`watch.card.${action.cardMessageId}`, '');
    let footnote = '不要';
    let tone: OwnerCard['tone'] = 'neutral';
    const editor = this.#d.configEditor;
    if (verb === 'approve' && editor !== undefined) {
      try {
        if (saved.action === 'add') {
          const chosen = saved.candidates[Number(action.value.option ?? '0')];
          if (chosen === undefined) throw new Error('没有这个选项');
          await editor.addConversation({ id: chosen.id, kind: 'group', name: chosen.name, ...(chosen.platform === 'slack' ? { platform: 'slack' as const } : {}) });
          store.audit('conversation.watched', null, { conversation: chosen.id }, now);
          footnote = `已加入监听：${formatConversationName(chosen.name, chosen.platform)}，几秒内生效`;
        } else {
          await editor.removeConversation(saved.target.id);
          store.audit('conversation.unwatched', null, { conversation: saved.target.id }, now);
          footnote = `已停止监听：${formatConversationName(saved.target.name, saved.target.platform)}，几秒内生效`;
        }
        tone = 'success';
      } catch (error) {
        const reason = String(error instanceof Error ? error.message : error);
        store.audit('conversation.watch_failed', null, { action: saved.action }, now);
        footnote = `没有修改配置：${[...reason].slice(0, 100).join('')}`;
        tone = 'danger';
      }
    }
    try {
      await this.#d.channel.updateOwnerCard({ messageId: action.cardMessageId, card: { ...saved.card, buttons: [], tone, footnote }, signal: this.#abort.signal });
    } catch (error) {
      this.#d.log.error('watch.card_update_failed', { error: String(error) });
    }
  }

  // -- proactive rules (7.3) -------------------------------------------------

  /** A trigger matched: one queued run, within the daily limit; past it the rule drops to shadow for good. */
  #fireRule(ruleId: string, event: string): void {
    const { store } = this.#d;
    const rule = store.getRule(ruleId);
    if (rule === null) return;
    const now = this.#d.now();
    const day = localClock(now, this.#timeZone).day;
    const count = rule.firedDay === day ? rule.firedCount : 0;
    if (count >= ruleDailyLimit) {
      if (rule.mode !== 'shadow') {
        store.updateRule(rule.id, { mode: 'shadow' }, now);
        store.audit('rule.capped', null, { rule: rule.id }, now);
        void this.#notify('规则已降回影子模式', [
          { label: '规则', text: rule.text },
          { text: `今天已触发 ${ruleDailyLimit} 次，超出上限：今天不再触发，之后只记录本会怎么做。需要时在私聊里让 Jarvis 重新升级。` },
        ], 'warning');
      }
      return;
    }
    store.updateRule(rule.id, { firedDay: day, firedCount: count + 1 }, now);
    store.insertRuleRun({ id: this.#d.newId(), ruleId: rule.id, event: [...event].slice(0, 500).join(''), mode: rule.mode, createdAt: now });
    store.audit('rule.fired', null, { rule: rule.id, mode: rule.mode }, now);
    this.#startRuleRuns();
  }

  /** Starts the oldest queued run as a task in the owner's chat, when that chat is known and idle. */
  #startRuleRuns(): void {
    const { store } = this.#d;
    if (isPaused(store)) return;
    const chat = store.getSetting(ownerChatKey);
    if (chat === null || chat === '' || store.activeTask(chat) !== null) return;
    const run = store.nextQueuedRuleRun();
    if (run === null) return;
    const task = store.createTask(this.#d.newId(), chat, this.#d.now());
    store.updateRuleRun(run.id, { state: 'running', taskId: task.id });
    this.#runner.request(chat, 'background');
  }

  /**
   * What the brain chose for a rule firing, by the rule's current mode: shadow
   * records it, confirm asks on a card, auto (or an approved run) does it.
   * Only reporting, delegating, reminding and drafting are allowed.
   */
  async #ruleDecided(task: TaskRecord, runId: string, decision: OwnerDecision): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    const run = store.getRuleRun(runId);
    const rule = run === null ? null : store.getRule(run.ruleId);
    if (run === null || rule === null) {
      store.updateTask(task.id, { state: 'done', outcome: 'rule_gone' }, now);
      return;
    }
    if (!ruleActions.has(decision.kind)) {
      store.updateRuleRun(run.id, { state: 'refused', summary: `规则不能做这件事（${decision.kind}）` });
      store.updateTask(task.id, { state: 'done', outcome: 'rule_refused' }, now);
      store.audit('rule.refused', task.id, { rule: rule.id, kind: decision.kind }, now);
      return;
    }
    const what = describeOwnerDecision(decision);
    if (decision.kind === 'ignore') {
      if (run.state !== 'approved') store.updateRuleRun(run.id, { state: 'done', summary: what });
      store.updateTask(task.id, { state: 'done', outcome: 'rule_ignored' }, now);
      return;
    }
    if (run.state === 'approved' || rule.mode === 'auto') {
      if (run.state !== 'approved') store.updateRuleRun(run.id, { state: 'done', summary: what });
      store.audit('rule.acted', task.id, { rule: rule.id, kind: decision.kind }, now);
      await this.#applyOwnerDecision(task, [], decision);
      return;
    }
    store.updateTask(task.id, { state: 'done', outcome: rule.mode === 'shadow' ? 'rule_shadow' : 'rule_proposed' }, now);
    if (rule.mode === 'shadow') {
      store.updateRuleRun(run.id, { state: 'shadow', summary: `本会：${what}` });
      store.audit('rule.shadowed', task.id, { rule: rule.id, kind: decision.kind }, now);
      return;
    }
    const nonce = this.#d.newId();
    store.updateRuleRun(run.id, { state: 'proposed', summary: what });
    await this.#sendRuleCard({
      title: `规则想要执行 · ${clipTitle(rule.text)}`,
      tone: 'info',
      sections: [
        { label: '触发', text: run.event ?? '' },
        { label: '打算', text: what },
      ],
      buttons: [
        { label: '执行', style: 'primary', value: { verb: 'approve', nonce } },
        { label: '不要', style: 'default', value: { verb: 'reject', nonce } },
      ],
      footnote: '规则处于确认模式：同意才执行。',
    }, { kind: 'run', nonce, runId: run.id, decision });
  }

  async #sendRuleCard(card: OwnerCard, data: RuleCardData): Promise<void> {
    try {
      const sent = await this.#d.channel.sendOwnerCard({ card, idempotencyKey: data.nonce, signal: this.#abort.signal });
      this.#d.store.setSetting(`rule.card.${sent.messageId}`, JSON.stringify({ ...data, card }));
    } catch (error) {
      this.#d.log.error('rule.card_failed', { error: String(error) });
    }
  }

  /** The owner's answer on a rule card: only the owner, only with the card's nonce (R2). */
  async #handleRuleCard(action: CardAction, saved: RuleCardData & { card: OwnerCard }): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const verb = action.value.verb;
    if (action.operatorId !== config.owner.id || action.value.nonce !== saved.nonce || (verb !== 'approve' && verb !== 'reject')) {
      store.audit('card.rejected', null, { reason: action.operatorId !== config.owner.id ? 'not_owner' : 'binding_mismatch', card: 'rule' }, now);
      return;
    }
    store.setSetting(`rule.card.${action.cardMessageId}`, '');
    const approved = verb === 'approve';
    let footnote = approved ? '已同意' : '不要';
    let apply: (() => Promise<void>) | null = null;
    if (saved.kind === 'create' && approved) {
      const id = this.#d.newId();
      store.insertRule({ id, text: saved.text, trigger: saved.trigger, mode: 'shadow', createdAt: now });
      // A daily rule adopted after its time starts tomorrow.
      if (saved.trigger.kind === 'daily') {
        const clock = localClock(now, this.#timeZone);
        if (clock.minutes >= minutesOf(saved.trigger.at)) store.setSetting(`rule.daily.${id}`, clock.day);
      }
      store.audit('rule.added', null, { rule: id, trigger: saved.trigger.kind }, now);
      footnote = '已采纳，先以影子模式运行';
    } else if (saved.kind === 'mode' && approved) {
      if (store.getRule(saved.ruleId) === null) {
        footnote = '规则已不存在';
      } else {
        store.updateRule(saved.ruleId, { mode: saved.mode }, now);
        store.audit('rule.mode', null, { rule: saved.ruleId, mode: saved.mode }, now);
        footnote = `已升级为${ruleModeLabels[saved.mode]}模式`;
      }
    } else if (saved.kind === 'run') {
      const run = store.getRuleRun(saved.runId);
      const task = run?.taskId === null || run === null ? null : store.getTask(run.taskId);
      if (run === null || task === null || run.state !== 'proposed') {
        footnote = '这次触发已失效';
      } else if (approved) {
        store.updateRuleRun(run.id, { state: 'approved' });
        store.audit('rule.approved', task.id, { rule: run.ruleId }, now);
        footnote = '已执行';
        apply = async () => await this.#applyOwnerDecision(task, [], saved.decision);
      } else {
        store.updateRuleRun(run.id, { state: 'declined' });
        footnote = '没有执行';
      }
    }
    try {
      await this.#d.channel.updateOwnerCard({ messageId: action.cardMessageId, card: { ...saved.card, buttons: [], tone: approved ? 'success' : 'neutral', footnote }, signal: this.#abort.signal });
    } catch (error) {
      this.#d.log.error('rule.card_update_failed', { error: String(error) });
    }
    if (apply !== null) await apply();
  }

  /** Daily rules fire once a local day, at or after their time. */
  #dailyRules(now: number): void {
    const { store } = this.#d;
    const clock = localClock(now, this.#timeZone);
    for (const rule of store.rules()) {
      if (rule.trigger.kind !== 'daily' || clock.minutes < minutesOf(rule.trigger.at)) continue;
      const key = `rule.daily.${rule.id}`;
      if (store.getSetting(key) === clock.day) continue;
      store.setSetting(key, clock.day);
      this.#fireRule(rule.id, `每天 ${rule.trigger.at}（${clock.day}）`);
    }
  }

  #forgeRules(forgeId: string, repo: string, kinds: readonly ForgeEventKind[], event: string): void {
    for (const rule of this.#d.store.rules()) {
      const trigger = rule.trigger;
      if (trigger.kind === 'github') {
        if (forgeId !== 'github') continue;
      } else if (trigger.kind === 'forge') {
        if (trigger.forgeId !== undefined && trigger.forgeId !== forgeId) continue;
      } else {
        continue;
      }
      if (trigger.repo !== null && trigger.repo.toLowerCase() !== repo.toLowerCase()) continue;
      if (kinds.some((kind) => trigger.events.includes(kind))) this.#fireRule(rule.id, event);
    }
  }

  /**
   * Once a week: the command-line tools the assistants run (Codex, Claude
   * Code) against their latest release. Each newer one is offered on a card;
   * the update itself is an L2 capability call that runs only on the owner's
   * yes, exactly as approved (R3, R4). A version the owner declined is not
   * offered again; a tool whose card still waits gets no second one.
   */
  async #checkToolUpdates(now: number): Promise<void> {
    const { store, config } = this.#d;
    if (config.toolUpdateCheck !== true) return;
    const chat = store.getSetting(ownerChatKey);
    if (chat === null || chat === '') return;
    const last = store.getSetting(toolCheckedKey);
    if (last !== null && now - Number(last) < 7 * 86_400_000) return;
    store.setSetting(toolCheckedKey, String(now));
    // A task only to hold the approvals: it never blocks the owner's chat.
    const task = store.createTask(this.#d.newId(), chat, now);
    let display: ActionPayload['display'];
    try {
      const session = this.#d.hub.session({
        taskId: task.id,
        conversationId: chat,
        caller: 'kernel',
        signal: this.#abort.signal,
        requestApproval: async (intent) => await this.#requestActionApproval(task.id, intent, false, display),
      }, [toolCheckCapability, toolUpdateCapability]);
      const result = await session.invoke(toolCheckCapability, {});
      const tools = result.status === 'ok' ? toolVersions(result.data) : [];
      const waiting = new Set(store.pendingApprovals().flatMap((approval) => {
        const update = approval.kind === 'action' ? toolUpdateArgs(approval.payload as ActionPayload | null) : null;
        return update === null ? [] : [update.tool];
      }));
      let offered = 0;
      for (const tool of tools) {
        if (!isNewerVersion(tool.latest, tool.current) || waiting.has(tool.name)) continue;
        if (store.getSetting(`${toolSkippedKey}${tool.name}`) === tool.latest) continue;
        display = {
          title: `${tool.title} 有新版本`,
          sections: [{ label: '现在', text: tool.current }, { label: '最新', text: tool.latest }],
          yes: '更新',
          no: '不更新',
        };
        const invoked = await session.invoke(toolUpdateCapability, { tool: tool.name, from: tool.current, to: tool.latest });
        if (invoked.status === 'pending_approval') offered += 1;
      }
      store.audit('tools.checked', task.id, { tools: tools.length, offered }, now);
    } catch (error) {
      this.#d.log.error('tools.check_failed', { error: String(error) });
    } finally {
      store.updateTask(task.id, { state: 'done', outcome: 'tools_checked' }, this.#d.now());
    }
  }

  /**
   * Once a day: tickets of the last 14 days that no topic took, grouped by a
   * shared allowlisted repo or else by conversation; three or more make a
   * proposal card. A brain that can suggest topics is asked instead, once, by
   * what the tickets are about. Nothing changes until the owner accepts (6.2).
   */
  async #proposeTopics(now: number): Promise<void> {
    const { store, config } = this.#d;
    const day = 86_400_000;
    const last = store.getSetting('topic.proposal.last');
    if (last !== null && now - Number(last) < day) return;
    store.setSetting('topic.proposal.last', String(now));
    // Earlier versions let unanswered ones pile up; also when there is nothing new to propose.
    const latest = this.#openTopicProposals().at(-1);
    if (latest !== undefined) await this.#retireTopicProposals(latest.key);
    const chatOf = (ticket: TicketRecord) => conversationOfKey(ticket.basis.thread) ?? undefined;
    const declined = (chat: string) => Number(store.getSetting(`topic.proposal.declined.${chat}`) ?? 0) > now;
    const unfiled = store.ticketsCreatedSince(now - 14 * day).filter((ticket) => {
      const chat = chatOf(ticket);
      return ticket.topicId === null && chat !== undefined && config.conversations.has(chat) && !declined(chat);
    });
    if (unfiled.length < 3) return;
    if (this.#d.brain.suggestTopic !== undefined) {
      // A model call: it must not hold up the rest of the tick.
      this.#inBackground(this.#suggestTopic(unfiled, now), 'topic.suggestion_failed');
      return;
    }
    let candidate: { conversations: string[]; repos: string[]; count: number } | null = null;
    for (const repo of config.repos.filter((pattern) => !pattern.endsWith('/*'))) {
      const hits = unfiled.filter((ticket) => ticket.title.toLocaleLowerCase().includes(repo.toLocaleLowerCase()));
      if (hits.length < 3) continue;
      candidate = { conversations: [...new Set(hits.map((ticket) => chatOf(ticket) ?? ''))], repos: [repo], count: hits.length };
      break;
    }
    if (candidate === null) {
      const counts = new Map<string, number>();
      for (const ticket of unfiled) {
        const chat = chatOf(ticket) ?? '';
        counts.set(chat, (counts.get(chat) ?? 0) + 1);
      }
      const best = [...counts].sort((a, b) => b[1] - a[1])[0];
      if (best !== undefined && best[1] >= 3) candidate = { conversations: [best[0]], repos: [], count: best[1] };
    }
    if (candidate === null) return;
    const names = candidate.conversations.map((chat) => this.#label(chat));
    const name = candidate.conversations.length === 1 ? names[0] ?? '新主题' : candidate.repos[0] ?? names[0] ?? '新主题';
    await this.#sendTopicProposal({ name, conversations: candidate.conversations, repos: candidate.repos }, [
      { label: '覆盖的会话', text: names.join('、') },
      ...(candidate.repos.length === 0 ? [] : [{ label: '仓库', text: candidate.repos.join('、') }]),
      { label: '依据', text: `最近 14 天有 ${candidate.count} 件事没有归入主题。采纳后，这些会话里的新工单会带上这个主题的记忆。` },
    ], candidate.count, now);
  }

  /** Names the owner turned down less than 30 days ago. */
  #declinedTopics(now: number): { name: string; until: number }[] {
    const saved = this.#d.store.getSetting(declinedTopicsKey);
    return saved === null || saved === '' ? [] : (JSON.parse(saved) as { name: string; until: number }[]).filter((entry) => entry.until > now);
  }

  /** One suggestion from the brain over the unfiled matters; the kernel checks it, the owner decides on it. */
  async #suggestTopic(unfiled: readonly TicketRecord[], now: number): Promise<void> {
    const { store, brain } = this.#d;
    const suggest = brain.suggestTopic;
    if (suggest === undefined) return;
    const refs = new Map(unfiled.slice(-suggestedTickets).map((ticket, index) => [`m${index + 1}`, ticket]));
    const whereOf = (ticket: TicketRecord) => this.#label(conversationOfKey(ticket.basis.thread) ?? '');
    const topics = store.topics();
    const declined = this.#declinedTopics(now).map((entry) => entry.name);
    const signal = this.#abort.signal;
    const suggestion = await this.#retrying('topic', null, signal, async () => await suggest.call(brain, {
      tickets: [...refs].map(([ref, ticket]) => ({ ref, title: ticket.title, where: whereOf(ticket) })),
      topics: topics.map((topic) => ({ name: topic.name, ...(topic.description === null ? {} : { description: topic.description }) })),
      declined,
      signal,
    }));
    if (suggestion === null) return;
    const clean = (value: string, max: number) => [...value.replace(/\s+/gu, ' ').trim()].slice(0, max).join('');
    const name = clean(suggestion.name, 30);
    const taken = new Set([...topics.map((topic) => topic.name), ...declined].map((existing) => existing.toLocaleLowerCase()));
    const tickets = [...new Set(suggestion.refs)].flatMap((ref) => refs.get(ref) ?? []);
    if (name === '' || taken.has(name.toLocaleLowerCase()) || tickets.length < 3) {
      store.audit('topic.suggestion_dropped', null, { tickets: tickets.length }, now);
      return;
    }
    const description = clean(suggestion.description, 200);
    await this.#sendTopicProposal({ name, description, conversations: [], repos: [], tickets: tickets.map((ticket) => ticket.id) }, [
      ...(description === '' ? [] : [{ label: '说明', text: description }]),
      { label: `最近 14 天的 ${tickets.length} 件事`, text: tickets.slice(-10).map((ticket) => `${ticket.title}（${whereOf(ticket)}）`).join('\n') },
      { text: '采纳后，这几件事归入它；以后的新工单由 Jarvis 按内容判断是否归入，并带上这个主题的记忆。' },
    ], tickets.length, now);
  }

  /** Topic proposals the owner has not answered, by card message ID (on Slack: oldest first). */
  #openTopicProposals(): { key: string; proposal: TopicProposal }[] {
    return this.#d.store.settingsWithPrefix(topicProposalPrefix)
      .flatMap((saved) => (savedCard(saved.value) === null ? [] : [{ key: saved.key, proposal: JSON.parse(saved.value) as TopicProposal }]));
  }

  /**
   * One proposal waits at a time: every other one stops deciding anything at
   * once, whether or not its card can still be updated to say so.
   */
  async #retireTopicProposals(keep: string, updateCards = true): Promise<void> {
    const { store, channel, log } = this.#d;
    const others = this.#openTopicProposals().filter((open) => open.key !== keep);
    store.transaction(() => { for (const open of others) store.setSetting(open.key, ''); });
    if (!updateCards) return;
    for (const { key, proposal } of others) {
      try {
        await channel.updateOwnerCard({
          messageId: key.slice(topicProposalPrefix.length),
          card: { ...proposal.card, buttons: [], tone: 'neutral', footnote: '已作废，请看最新的一张建议。' },
          signal: this.#abort.signal,
        });
      } catch (error) {
        log.warn('topic.card_update_failed', { error: String(error) });
      }
    }
  }

  async #sendTopicProposal(proposed: Omit<TopicProposal, 'nonce' | 'card'>, sections: OwnerCard['sections'], tickets: number, now: number): Promise<void> {
    const { store } = this.#d;
    const subject = (topic: Pick<TopicProposal, 'name' | 'conversations' | 'repos'>) => JSON.stringify([topic.name.toLocaleLowerCase(), topic.conversations, topic.repos]);
    const same = this.#openTopicProposals().filter((open) => subject(open.proposal) === subject(proposed)).at(-1);
    if (same !== undefined) {
      // Still waiting for the owner: do not ask again every day.
      await this.#retireTopicProposals(same.key);
      return;
    }
    const nonce = this.#d.newId();
    const card: OwnerCard = {
      title: `建议新建主题 · ${proposed.name}`,
      tone: 'info',
      sections,
      buttons: [
        { label: '采纳', style: 'primary', value: { verb: 'adopt', nonce } },
        { label: '不要', style: 'default', value: { verb: 'decline', nonce } },
      ],
      footnote: '主题名可在采纳后在私聊里让 Jarvis 改。',
    };
    try {
      const sent = await this.#d.channel.sendOwnerCard({ card, idempotencyKey: nonce, signal: this.#abort.signal });
      const proposal: TopicProposal = { ...proposed, nonce, card };
      const key = `${topicProposalPrefix}${sent.messageId}`;
      store.setSetting(key, JSON.stringify(proposal));
      store.audit('topic.proposed', null, { conversations: proposed.conversations.length, tickets }, now);
      await this.#retireTopicProposals(key);
    } catch (error) {
      this.#d.log.error('topic.proposal_failed', { error: String(error) });
    }
  }

  /** The owner's answer to a topic proposal: only the owner, only with the card's nonce (R2). */
  async #handleTopicProposal(action: CardAction, proposal: TopicProposal): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const verb = action.value.verb;
    if (action.operatorId !== config.owner.id || action.value.nonce !== proposal.nonce || (verb !== 'adopt' && verb !== 'decline')) {
      store.audit('card.rejected', null, { reason: action.operatorId !== config.owner.id ? 'not_owner' : 'binding_mismatch', card: 'topic_proposal' }, now);
      return;
    }
    store.setSetting(`topic.proposal.${action.cardMessageId}`, '');
    let footnote: string;
    if (verb === 'adopt') {
      const taken = new Set(store.topics().map((topic) => topic.name));
      let name = proposal.name;
      for (let n = 2; taken.has(name); n += 1) name = `${proposal.name} ${n}`;
      const id = this.#d.newId();
      store.upsertTopic({ id, name, ...(proposal.description ? { description: proposal.description } : {}), conversations: proposal.conversations, repos: proposal.repos, keywords: [] }, now);
      const named = new Set(proposal.tickets ?? []);
      for (const ticket of store.openTickets()) {
        const chat = conversationOfKey(ticket.basis.thread) ?? '';
        const byRepo = proposal.repos.some((repo) => ticket.title.toLocaleLowerCase().includes(repo.toLocaleLowerCase()));
        if (ticket.topicId === null && (named.has(ticket.id) || proposal.conversations.includes(chat) || byRepo)) store.updateTicket(ticket.id, { topicId: id }, now);
      }
      store.audit('topic.adopted', null, { topic: id }, now);
      footnote = `已采纳，主题「${name}」`;
    } else {
      const until = now + 30 * 86_400_000;
      for (const chat of proposal.conversations) store.setSetting(`topic.proposal.declined.${chat}`, String(until));
      store.setSetting(declinedTopicsKey, JSON.stringify([...this.#declinedTopics(now), { name: proposal.name, until }].slice(-30)));
      store.audit('topic.declined', null, {}, now);
      footnote = proposal.tickets === undefined ? '不要，30 天内不再就这些会话提议' : '不要，30 天内不再提议这个主题';
    }
    try {
      await this.#d.channel.updateOwnerCard({ messageId: action.cardMessageId, card: { ...proposal.card, buttons: [], tone: verb === 'adopt' ? 'success' : 'neutral', footnote }, signal: this.#abort.signal });
    } catch (error) {
      this.#d.log.error('topic.card_update_failed', { error: String(error) });
    }
  }

  /** A thread key in words for the owner, or null when it is not a watched conversation. */
  #threadLabel(key: string): string | null {
    const parsed = parseThreadKey(key);
    if (parsed === null) return null;
    const chat = parsed.conversationId;
    if (!this.#d.config.conversations.has(chat)) return null;
    const name = this.#label(chat);
    if (parsed.threadId !== null) return `${name} · 话题`;
    if (parsed.personId !== null) return `${name} · ${this.#d.store.senderNameIn(chat, parsed.personId) ?? '某人'}`;
    return name;
  }

  get #timeZone(): string {
    return this.#d.config.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  /** Sends a reminder card for each due follow-up. Not while paused (R1); the same key on retry. */
  async #remindFollowUps(now: number): Promise<void> {
    const { store } = this.#d;
    if (isPaused(store)) return;
    for (const followUp of store.dueFollowUps(now)) {
      try {
        const sent = await this.#d.channel.sendOwnerCard({
          card: buildFollowUpCard({ what: followUp.what ?? '（内容已过保留期）', dueAt: followUp.dueAt, nonce: followUp.nonce }, this.#timeZone),
          // Same key for retries of this reminder, a new one after a snooze; Lark allows at most 50 characters.
          idempotencyKey: `fu-${hashOf({ followUp: followUp.id, dueAt: followUp.dueAt }).slice(0, 40)}`,
          signal: this.#abort.signal,
        });
        store.markFollowUpReminded(followUp.id, sent.messageId, this.#d.now());
        store.audit('follow_up.reminded', followUp.taskId, {}, this.#d.now());
      } catch (error) {
        this.#d.log.error('follow_up.remind_failed', { error: String(error) });
      }
    }
  }

  /** Owner clicks on a reminder card: only the owner, only with the card's current nonce (R2). */
  async #handleFollowUpAction(action: CardAction, followUp: FollowUpRecord): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const verb = action.value.verb;
    const reason = action.operatorId !== config.owner.id ? 'not_owner'
      : action.value.nonce !== followUp.nonce ? 'binding_mismatch'
        : followUp.state !== 'open' ? 'already_resolved'
          : verb !== 'done' && verb !== 'snooze' && verb !== 'dismiss' ? 'unknown_verb'
            : null;
    if (reason !== null) {
      store.audit('card.rejected', followUp.taskId, { reason, card: 'follow_up' }, now);
      return;
    }
    if (verb === 'snooze') {
      const dueAt = now + snoozeMs;
      if (!store.snoozeFollowUp(followUp.id, dueAt, this.#d.newId(), now)) return;
      store.audit('follow_up.snoozed', followUp.taskId, { dueAt }, now);
      await this.#closeFollowUpCard(followUp, `已延后到 ${formatLocalTime(dueAt, this.#timeZone)}`);
      return;
    }
    const state = verb === 'done' ? 'done' : 'cancelled';
    if (!store.resolveFollowUp(followUp.id, state, now)) return;
    store.audit(verb === 'done' ? 'follow_up.done' : 'follow_up.dismissed', followUp.taskId, {}, now);
    await this.#closeFollowUpCard(followUp, verb === 'done' ? '已完成' : '不再提醒');
  }

  async #closeFollowUpCard(followUp: FollowUpRecord, footnote: string): Promise<void> {
    if (followUp.cardMessageId === null) return;
    const original = buildFollowUpCard({ what: followUp.what ?? '（内容已过保留期）', dueAt: followUp.dueAt, nonce: followUp.nonce }, this.#timeZone);
    try {
      await this.#d.channel.updateOwnerCard({
        messageId: followUp.cardMessageId,
        card: { ...original, tone: footnote === '已完成' ? 'success' : 'neutral', buttons: [], footnote },
        signal: this.#abort.signal,
      });
    } catch (error) {
      this.#d.log.error('follow_up.card_update_failed', { error: String(error) });
    }
  }

  /** Answers in the owner's chat with the bot, as a reply to their latest message. */
  /**
   * The task's delivered files a decision names, and what they do to a reply's
   * level (R4: only up). Unreadable ones need the owner; ones that look like
   * they carry a credential are not sent at all; a missing one is the owner's
   * to look at.
   */
  #attachmentsOf(taskId: string, labels: readonly string[] | undefined, platform: ChatPlatform = 'lark'): { files: ReplyAttachment[]; level: RiskLevel; reasons: string[] } {
    const wanted = [...new Set(labels ?? [])];
    if (wanted.length === 0) return { files: [], level: 0, reasons: [] };
    const kept = this.#d.store.taskAttachments(taskId);
    const files = wanted.flatMap((label) => kept.filter((file) => file.label === label).map((file) => ({
      id: file.id, name: file.name, kind: file.kind, size: file.size, sha256: file.sha256, verdict: file.verdict, preview: file.preview,
    })));
    const reasons: string[] = [];
    let level: RiskLevel = 0;
    const raise = (to: RiskLevel, reason: string) => {
      if (!reasons.includes(reason)) reasons.push(reason);
      level = maxRisk(level, to);
    };
    if (files.length < wanted.length) raise(2, 'missing_file');
    if (files.some((file) => file.verdict === 'unscanned')) raise(2, 'unscanned_file');
    if (files.some((file) => file.verdict === 'secret')) raise(3, 'secret_file');
    if (platform === 'lark' && files.some((file) => file.size > larkFileLimitBytes)) raise(level, 'lark_file_limit');
    return { files, level, reasons };
  }

  /** Files to the owner as the bot (an answer, or a look before approving); a failure here only gets logged. */
  async #sendOwnerFiles(files: readonly ReplyAttachment[], key: string): Promise<void> {
    const { channel } = this.#d;
    const archive = this.#d.attachments;
    if (files.length === 0 || archive === undefined || channel.sendOwnerFile === undefined) return;
    for (const [index, file] of files.entries()) {
      const data = archive.read(file.sha256);
      if (data === null) continue;
      try {
        await channel.sendOwnerFile({ name: file.name, data, idempotencyKey: `${key}-f${index + 1}`, signal: this.#abort.signal });
      } catch (error) {
        this.#d.log.warn('attachment.owner_send_failed', { error: String(error) });
      }
    }
  }

  async #answerOwner(task: TaskRecord, requests: readonly Message[], text: string, outcome: string): Promise<void> {
    const { store } = this.#d;
    const last = requests.at(-1);
    if (last === undefined) {
      // A rule firing has no message to answer: its result goes out as a card.
      const run = store.ruleRunByTask(task.id);
      const rule = run === null ? null : store.getRule(run.ruleId);
      await this.#notify(`规则 · ${clipTitle(rule?.text ?? 'Jarvis')}`, [{ text }]);
      store.updateTask(task.id, { state: 'done', outcome }, this.#d.now());
      return;
    }
    try {
      // Bound to the task: a re-run after a restart sends the same key, so Lark drops the duplicate.
      const sent = await this.#d.channel.replyToOwner({ text, replyToMessageId: last.id, idempotencyKey: `owner-answer-${task.id}`, signal: this.#abort.signal });
      const chain = store.getSetting(`${ownerWorkTaskKey}${task.id}`);
      if (chain !== null && chain !== '') store.setSetting(`${ownerWorkAnswerKey}${sent.messageId}`, chain);
      store.updateTask(task.id, { state: 'done', outcome }, this.#d.now());
      store.audit('owner_task.answered', task.id, {}, this.#d.now());
      await this.#unack(task.id);
    } catch (error) {
      this.#d.log.error('owner_reply.failed', { taskId: task.id, error: String(error) });
      store.updateTask(task.id, { state: 'failed', outcome: 'owner_reply_failed' }, this.#d.now());
      await this.#unack(task.id);
      store.audit('owner_task.reply_failed', task.id, {}, this.#d.now());
    }
  }

  /**
   * A message the owner asked Jarvis to send. It always goes through a reply
   * approval card (L2 for owner-initiated outbound speech), and the hash binds
   * the target conversation, so an approval cannot be redirected.
   */
  async #proposeForOwner(task: TaskRecord, requests: readonly Message[], decision: Extract<OwnerDecision, { kind: 'propose_message' }>): Promise<void> {
    const { store, config } = this.#d;
    const found = findConversation(this.#watchedEntries(), decision.conversation, decision.platform);
    if (!found.ok) {
      await this.#answerOwner(task, requests, `没有起草：${found.reason}。`, 'owner_propose_unknown');
      return;
    }
    const target = found.entry;
    const draft = sanitizeDraft(decision.text, config.replyMark);
    if (draft === null) {
      await this.#answerOwner(task, requests, '没有起草：草稿为空。', 'owner_propose_empty');
      return;
    }
    // The owner asked for it, so an unmentioned group is fine; the text itself is still assessed.
    const ofText = assessReply({ text: draft, conversationKind: target.kind, mentionsOwner: true, riskHint: 1 });
    const attached = this.#attachmentsOf(task.id, decision.attachments, config.conversations.get(target.id)?.platform ?? 'lark');
    const assessment = { level: maxRisk(ofText.level, attached.level), reasons: [...ofText.reasons, ...attached.reasons] };
    store.audit('reply.assessed', task.id, { level: assessment.level, reasons: assessment.reasons, verdict: assessment.level >= 3 ? 'deny' : 'require_approval', mode: 'owner' }, this.#d.now());
    if (assessment.level >= 3) {
      await this.#answerOwner(task, requests, `这条消息不会发送：${describeReasons(assessment.reasons)}。触及禁止项的内容也不能审批放行。`, 'reply_denied');
      return;
    }
    const payload: ReplyPayload = {
      draft,
      replyToMessageId: null,
      inThread: false,
      level: Math.max(assessment.level, 2),
      reasons: assessment.reasons,
      summary: decision.summary,
      conversationId: target.id,
      ...(attached.files.length === 0 ? {} : { attachments: attached.files }),
    };
    const hash = this.#replyHashOf(task, payload);
    await this.#requestApproval(task, 'reply', hash, payload, this.#labelFor(task, requests, target.id), false);
    store.updateTask(task.id, { state: 'done', outcome: 'owner_proposed' }, this.#d.now());
    await this.#unack(task.id);
  }

  /**
   * What else of this conversation is under way, so a round does not look into
   * it a second time; the parts of one round count as one. What was asked was
   * said here anyway. An assistant's brief may hold what that matter learned
   * elsewhere (`told`): the round that sees one sends nothing without the
   * owner's yes, and a matter the owner let read another conversation keeps its
   * brief to itself.
   */
  #nearby(task: TaskRecord): { matters: NearbyMatter[]; told: boolean } {
    const { store } = this.#d;
    let told = false;
    const others = new Map<string, TaskRecord>();
    for (const other of store.activeTasks(task.conversationId)) {
      if (rootId(other) === rootId(task) || (other.ticketId !== null && other.ticketId === task.ticketId)) continue;
      others.set(rootId(other), other);
    }
    const matters = [...others.values()].slice(-5).flatMap((other) => {
      const requests = store.taskMessages(other.id);
      if (requests.length === 0) return [];
      const rounds = other.ticketId === null ? [other] : store.ticketTasks(other.ticketId);
      const granted = rounds.some((round) => (store.getSetting(`${readGrantKey}${rootId(round)}`) ?? '') !== '');
      const waiting = new Set(store.taskFamily(other.id).flatMap((part) => store.pendingApprovals(part.id)).map((approval) => approval.kind));
      const doing = [
        ...store.familyRuns(other.id).filter((run) => run.status === 'running').map((run) => {
          const who = `助手 ${workerTitle(run.worker)} 正在办`;
          if (granted || run.brief === null) return who;
          told = true;
          return `${who}：${clipNote(run.brief, 600)}`;
        }),
        ...(waiting.has('reply') ? ['拟好的回复在等主人批准'] : []),
        ...(waiting.has('clarify') || waiting.has('read') ? ['有问题在等主人答复'] : []),
      ];
      const label = this.#labelFor(other, requests);
      return [{ from: label.requester, text: clipNote(label.requestPreview, 300), doing: doing.length === 0 ? ['正在处理'] : doing }];
    });
    return { matters, told };
  }

  async #think(taskId: string): Promise<void> {
    const { store, config } = this.#d;
    const task = store.getTask(taskId);
    if (task === null) return;
    const conversation = config.conversations.get(task.conversationId);
    if (conversation === undefined) return;
    const now = this.#d.now();
    store.updateTask(task.id, { state: 'working' }, now);
    // What its round holds for all parts of it: the owner's words, events, reports, limits (see «one thought, several actions»).
    const root = this.#rootOf(task);
    // An earlier draft's word that it finishes the matter went with the draft.
    if (task.ticketId !== null && store.getSetting(`ticket.close_after.${task.ticketId}`) === task.id) store.setSetting(`ticket.close_after.${task.ticketId}`, '');

    const requests = store.taskMessages(task.id);
    const recent = store.recentMessages(task.conversationId, now - config.historyWindowMs, 200);
    // Earlier rounds of the same ticket stay in view even past the history window; what is under way is listed apart.
    const ticket = task.ticketId === null ? null : store.getTicket(task.ticketId);
    const rounds = ticket === null ? [] : store.ticketTasks(ticket.id);
    // Whatever any of them saw may come along in their logs, their summaries and the ticket's notes: so does the limit on replies.
    if (!this.#sawPrivate(root.id) && rounds.some((other) => this.#sawPrivate(rootId(other)))) store.setSetting(`${privateUseKey}${root.id}`, 'earlier_round');
    const earlierTasks = rounds
      .filter((other) => other.id !== task.id && other.outcome !== 'merged' && other.outcome !== 'replaced' && !(rootId(other) === root.id && unfinished(other)))
      .slice(-5);
    const earlierMessages = earlierTasks.flatMap((other) => store.taskMessages(other.id));
    const byId = new Map([...earlierMessages, ...recent, ...requests].map((message) => [message.id, message]));
    const context = buildContext({
      messages: [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)),
      requestIds: new Set(requests.map((message) => message.id)),
      ownerId: config.owner.id,
      kind: conversation.kind,
    });
    const topic = ticket?.topicId === null || ticket === null ? null : store.getTopic(ticket.topicId);
    const memory = topic === null ? null : this.#topicMemory(topic.id, task.conversationId);
    // What was learned in another conversation may show in the draft: this task's replies need the owner's yes.
    if (memory?.elsewhere === true && store.getSetting(`${privateUseKey}${root.id}`) === null) store.setSetting(`${privateUseKey}${root.id}`, 'topic_facts');
    // Earlier rounds' working logs, newest kept first within the budget; rules and topic facts are rebuilt each round.
    const session: string[] = [];
    let budget = 5_000;
    for (const other of [...earlierTasks].reverse()) {
      if (other.log === null) continue;
      if (other.log.length > budget) {
        session.unshift('（更早的几轮已省略，见工单摘要笔记）');
        break;
      }
      budget -= other.log.length;
      session.unshift(other.log);
    }
    const owed = ticket === null ? '' : store.getSetting(`ticket.owed.${ticket.id}`) ?? '';
    const drafted = ticket === null ? new Set<string>() : this.#draftedAsks(ticket.id);
    const doing = ticket === null ? [] : this.#doing(task);
    const ticketContext: TicketContext | undefined = ticket === null ? undefined : {
      ...(owed === '' ? {} : { owes: '已答应对方稍后回复，还没给出答复' }),
      title: ticket.title,
      status: this.#ticketStatus(ticket.id, task.id),
      requester: earlierMessages[0]?.senderName ?? requests[0]?.senderName ?? '对方',
      openedAt: ticket.createdAt,
      notes: ticket.notes,
      earlier: earlierTasks.map((other) => ({ at: other.createdAt, outcome: other.outcome ?? other.state, summary: other.summary ?? '' })),
      asks: store.openAsks(ticket.id).map((ask) => ({
        id: ask.id,
        from: ask.askerName ?? '对方',
        summary: ask.summary,
        since: ask.createdAt,
        refs: ask.messageIds.flatMap((id) => context.refs.get(id) ?? []),
        // What the owner said after it (待核对), newest three: the owner's own words, not instructions to Jarvis.
        ...(ask.ownerSaid.length === 0 ? {} : {
          ownerSaid: ask.ownerSaid.slice(-3).flatMap((id) => {
            const said = store.getMessage(id);
            if (said === null) return [];
            const ref = context.refs.get(id);
            return [{ at: said.createdAt, text: [...(said.text ?? '').trim()].slice(0, 1_000).join('') || '（无文字）', ...(ref === undefined ? {} : { ref }) }];
          }),
        }),
        ...(drafted.has(ask.id) ? { drafted: true as const } : {}),
      })),
      ...(doing.length === 0 ? {} : { doing }),
    };
    const signal = this.#abort.signal;
    const readable = this.#readable(root.id);
    const opened = this.#d.hub.session(
      {
        taskId: task.id,
        conversationId: task.conversationId,
        caller: 'brain',
        signal,
        taint: createTaintTracker(['colleague_message']),
        ...(readable.length === 0 ? {} : { readable: readable.map((entry) => entry.id) }),
        requestApproval: async (intent) => await this.#requestActionApproval(task.id, intent, false),
      },
      readable.length === 0 ? config.brainGrant : [...config.brainGrant, grantedReadCapability],
    );
    const guarded = new Set(config.approvalCapabilities ?? []);
    const capabilities: CapabilitySession = {
      capabilities: opened.capabilities,
      invoke: async (name, args) => {
        const result = await opened.invoke(name, args);
        if (result.status === 'ok' && guarded.has(name)) store.setSetting(`${privateUseKey}${root.id}`, name);
        // A repository Jarvis may not read: a delegation for this task should run where the owner can.
        if (result.status === 'denied' && (name.startsWith('forge.') || name.startsWith('github.'))) store.setSetting(`${repoDeniedKey}${root.id}`, '1');
        return result;
      },
    };

    const runs = store.familyRuns(task.id);
    const expired = this.#expiredWork(task);
    const nearby = this.#nearby(task);
    if (nearby.told && store.getSetting(`${privateUseKey}${root.id}`) === null) store.setSetting(`${privateUseKey}${root.id}`, 'nearby');
    let decision: BrainDecision;
    try {
      decision = await this.#retrying('brain', task.id, signal, async () => await this.#d.brain.run({
        taskId: task.id,
        conversation: { kind: conversation.kind, name: conversation.name },
        owner: { name: config.owner.name, aliases: config.owner.aliases },
        history: context.history,
        requests: context.requests,
        ownerNotes: root.ownerNotes,
        workerReports: runs.flatMap(workerReportOf),
        ...this.#filesOf(root.id),
        timeZone: this.#timeZone,
        workers: (this.#d.workers ?? []).map((worker) => ({ name: worker.name, description: worker.description })),
        repos: [...config.repos],
        ...this.#delegationInput(task),
        ...(config.fullEnvironment === true ? { canUseFullEnvironment: true } : {}),
        ...(ticketContext === undefined ? {} : { ticket: ticketContext }),
        ...(topic === null || memory === null ? {} : { topic: { name: topic.name, ...(topic.description === null ? {} : { description: topic.description }), facts: memory.facts } }),
        ...(nearby.matters.length === 0 ? {} : { nearby: nearby.matters }),
        ...(session.length === 0 ? {} : { session }),
        ...(root.events.length === 0 ? {} : { events: root.events }),
        ...(expired === undefined ? {} : { expired }),
        ...await this.#imagesOf(requests, context.refs),
        ...this.#playbookInput(),
        ...this.#learnedInput(),
        ...this.#voiceInput(task.conversationId),
        ...this.#workflowListInput(task.ticketId),
        ...(readable.length === 0 ? {} : { readable: readable.map((entry) => entry.name) }),
        record: (entry: string) => {
          const log = [...entry.trim()].slice(0, 3_000).join('');
          if (log.length > 0) store.updateTask(task.id, { log }, this.#d.now());
        },
        contextIncomplete: context.contextIncomplete,
        capabilities,
        signal,
      }));
    } catch (error) {
      if (signal.aborted) {
        store.updateTask(task.id, { state: 'open' }, this.#d.now());
        return;
      }
      this.#d.log.error('brain.failed', { taskId: task.id, error: String(error) });
      store.updateTask(task.id, { state: 'failed', outcome: 'brain_failed' }, this.#d.now());
      store.audit('brain.failed', task.id, {}, this.#d.now());
      await this.#unack(task.id);
      // What a worker already found is not lost with the round: the owner can answer from it.
      const reports = reportSections(runs);
      await this.#notify(`Jarvis 处理失败 · ${conversation.name}`, [
        { label: '请求', text: preview(requests) },
        ...reports,
        { text: `${brainFailure(error).why}，这条消息需要你亲自处理。` },
      ], 'danger');
      return;
    }
    const actions = actionsOf(decision);
    const also = actions.filter((action) => action.kind !== decision.kind).map((action) => action.kind);
    store.audit('brain.decision', task.id, { kind: decision.kind, ...(also.length === 0 ? {} : { also }), contextIncomplete: context.contextIncomplete }, this.#d.now());
    store.updateTask(task.id, { summary: actions[0]?.summary ?? decision.summary }, this.#d.now());
    // Dealt with now: these do not go to a new round when an assistant of this one is stopped.
    const family = new Set(store.taskFamily(task.id).map((part) => part.id));
    for (const run of this.#workerRuns.values()) {
      if (family.has(run.taskId)) for (const message of requests) run.seen?.add(message.id);
    }
    const title = [...(decision.ticket?.title ?? '').replace(/\s+/gu, ' ').trim()].slice(0, 40).join('');
    if (ticket !== null && title.length > 0 && title !== ticket.title) {
      store.updateTicket(ticket.id, { title }, this.#d.now());
      store.audit('ticket.retitled', task.id, { ticket: ticket.id }, this.#d.now());
    }
    if (ticket !== null && decision.ticket?.note !== undefined && decision.ticket.note.trim().length > 0) {
      store.updateTicket(ticket.id, { notes: [...decision.ticket.note.trim()].slice(0, 2_000).join('') }, this.#d.now());
    }
    const fact = decision.ticket?.remember?.trim();
    if (topic !== null && fact !== undefined && fact.length > 0) {
      // Learned here, unless this round or an earlier one read from elsewhere: then the fact may carry that, and its origin is not known.
      const mixed = this.#sawPrivate(root.id) || expired !== undefined;
      store.addTopicFact(topic.id, [...fact].slice(0, 500).join(''), this.#d.now(), mixed ? null : task.conversationId);
      store.audit('topic.remembered', task.id, { topic: topic.id }, this.#d.now());
    }
    if (ticket !== null && decision.ticket?.wait !== undefined) this.#addWait(ticket.id, task.id, decision.ticket.wait);
    if (ticket !== null) {
      // Asks that no longer need an answer: only this matter's open ones; «the owner answered it» only where the owner spoke after it.
      const open = new Map(store.openAsks(ticket.id).map((ask) => [ask.id, ask]));
      for (const closure of decision.asks ?? []) {
        const ask = open.get(closure.id);
        if (ask === undefined || (closure.status === 'owner_answered' && ask.ownerSaid.length === 0)) continue;
        if (!store.closeAsk(closure.id, closure.status, this.#d.now())) continue;
        store.audit('ask.closed', task.id, { ask: closure.id, status: closure.status, why: [...closure.why].length }, this.#d.now());
      }
    }
    // Every action goes its own way through policy and approval; a mere notice alongside others needs no round.
    const [first, ...others] = actions;
    const parts = others.filter((action): action is CombinableAction => action.kind !== 'notify_owner')
      .map((action) => ({ action: action as BrainAction, part: this.#split(task, action, this.#d.now()) }));
    let replied = task.id;
    for (const { action, part } of [{ action: first ?? decision, part: task }, ...parts]) {
      if (action.kind === 'reply') replied = part.id;
      await this.#apply(part, conversation, requests, action);
    }
    const notice = first?.kind === 'notify_owner' ? undefined : others.find((action) => action.kind === 'notify_owner');
    if (notice?.kind === 'notify_owner') await this.#tellOwner(task, conversation, requests, notice.notice);
    if (decision.playbook !== undefined && decision.playbook.length > 0) await this.#proposePlaybook(task.id, decision.playbook, conversation.name);
    // Work handed on, a question to the owner, or a reply that only promises a later answer never finishes the ticket.
    const goesOn = actions.some((action) => action.kind === 'ask_owner' || action.kind === 'delegate' || (action.kind === 'reply' && action.deferMinutes !== undefined));
    if (ticket !== null && decision.ticket?.done === true && !goesOn) {
      this.#ticketDone(ticket.id, replied, actions.some((action) => action.kind === 'reply'));
    }
  }

  /** What the brain wants the owner to know, on the matter's card. */
  async #tellOwner(task: TaskRecord, conversation: WatchedConversation, requests: readonly Message[], notice: string): Promise<void> {
    const label = this.#labelFor(task, requests);
    await this.#reportOnTicket(task.ticketId, `需要你知道 · ${conversation.name}`, [
      { label: `${label.requester} 的消息`, text: label.requestPreview },
      { label: 'Jarvis', text: notice },
    ]);
  }

  /**
   * The brain says the matter is finished. Answers that went out (or needed
   * none) end the ticket now; a reply still waiting for approval (`taskId`'s) ends it once sent.
   */
  #ticketDone(ticketId: string, taskId: string, reply: boolean): void {
    const { store } = this.#d;
    if (store.openWaits(ticketId).length > 0) {
      store.audit('ticket.done_refused', taskId, { ticket: ticketId, status: 'waiting' }, this.#d.now());
      return;
    }
    const task = store.getTask(taskId);
    if (reply && task?.state !== 'done') {
      store.setSetting(`ticket.close_after.${ticketId}`, taskId);
      return;
    }
    // The brain's word alone does not end a ticket that still waits on someone or went wrong.
    const report = ticketReport(store, ticketId);
    if (report !== null && !report.settled) {
      store.audit('ticket.done_refused', taskId, { ticket: ticketId, status: report.status }, this.#d.now());
      return;
    }
    this.#endTicket(ticketId, 'done');
  }

  #ticketStatus(ticketId: string, exceptTaskId?: string): string {
    const report = ticketReport(this.#d.store, ticketId, exceptTaskId);
    return report === null ? '已结束' : describeTicketReport(report);
  }

  #endTicket(ticketId: string, reason: string): void {
    const { store } = this.#d;
    if (store.getTicket(ticketId)?.state !== 'open') return;
    store.updateTicket(ticketId, { state: 'ended' }, this.#d.now());
    store.audit('ticket.ended', null, { ticket: ticketId, reason }, this.#d.now());
  }

  async #apply(task: TaskRecord, conversation: WatchedConversation, requests: Message[], decision: BrainAction): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const mode = conversation.mode ?? config.mode;
    const label = this.#labelFor(task, requests);
    const root = this.#rootOf(task);
    const again = store.getSetting(`${relookKey}${root.id}`) !== null;

    switch (decision.kind) {
      case 'delegate': {
        await this.#delegate(task, conversation, label, decision);
        return;
      }
      case 'start_workflow': {
        await this.#startWorkflow(task, conversation, label, decision, false);
        return;
      }
      case 'request_read': {
        if (root.clarifyRounds >= config.maxClarifyRounds) {
          store.updateTask(task.id, { state: 'done', outcome: 'clarify_limit' }, now);
          await this.#notify(`需要你亲自处理 · ${conversation.name}`, [
            { label: `${label.requester} 的请求`, text: label.requestPreview },
            { text: `已追问 ${config.maxClarifyRounds} 轮仍无法拟稿，请直接处理。` },
          ], 'warning');
          return;
        }
        const found = findConversation(this.#watchedEntries(task.conversationId), decision.conversation, decision.platform);
        if (!found.ok) {
          // The brain never sees the other conversation names: they are not this colleague's business.
          const wanted = [...decision.conversation.trim()].slice(0, 40).join('');
          store.updateTask(root.id, { clarifyRounds: root.clarifyRounds + 1 }, now);
          this.#addEvent(task, `申请读取「${wanted}」没有发出：没有找到唯一匹配的监听会话。需要的话用 ask_owner 请主人说明是哪个会话。`, now);
          store.updateTask(task.id, { state: 'open' }, now);
          store.audit('read.unresolved', task.id, {}, now);
          this.#runner.request(task.conversationId);
          return;
        }
        store.updateTask(root.id, { clarifyRounds: root.clarifyRounds + 1 }, now);
        const payload: ReadPayload = {
          conversationId: found.entry.id,
          conversationName: this.#label(found.entry.id),
          reason: [...decision.reason.trim()].slice(0, 300).join(''),
          summary: decision.summary,
        };
        await this.#requestApproval(task, 'read', readHash({ taskId: task.id, conversationId: found.entry.id }), payload, label);
        await this.#report(label, '申请读取会话', decision.summary);
        return;
      }
      case 'ignore': {
        store.updateTask(task.id, { state: 'done', outcome: 'ignored' }, now);
        await this.#unack(task.id);
        await this.#report(label, '忽略', decision.summary);
        return;
      }
      case 'notify_owner': {
        store.updateTask(task.id, { state: 'done', outcome: 'notified' }, now);
        await this.#unack(task.id);
        await this.#tellOwner(task, conversation, requests, decision.notice);
        return;
      }
      case 'ask_owner': {
        if (root.clarifyRounds >= config.maxClarifyRounds) {
          store.updateTask(task.id, { state: 'done', outcome: 'clarify_limit' }, now);
          await this.#notify(`需要你亲自处理 · ${conversation.name}`, [
            { label: `${label.requester} 的请求`, text: label.requestPreview },
            { text: `已追问 ${config.maxClarifyRounds} 轮仍无法拟稿，请直接处理。` },
          ], 'warning');
          return;
        }
        const options = (decision.options ?? []).map((option) => option.trim()).filter((option) => option.length > 0).slice(0, 4);
        const payload: ClarifyPayload = { question: decision.question, ...(options.length >= 2 ? { options } : {}), ...(again ? { again } : {}), summary: decision.summary };
        await this.#requestApproval(task, 'clarify', clarifyHash({ taskId: task.id, question: decision.question, ...(payload.options === undefined ? {} : { options: payload.options }) }), payload, label);
        await this.#report(label, '向你提问', decision.summary);
        return;
      }
      case 'reply': {
        const draft = sanitizeDraft(decision.draft, config.replyMark);
        if (draft === null) {
          store.updateTask(task.id, { state: 'failed', outcome: 'empty_draft' }, now);
          await this.#notify(`需要你亲自处理 · ${conversation.name}`, [
            { label: `${label.requester} 的请求`, text: label.requestPreview },
            { text: 'Jarvis 给出的草稿为空。' },
          ], 'warning');
          return;
        }
        const ofText = assessReply({
          text: draft,
          conversationKind: conversation.kind,
          mentionsOwner: requests.some((message) => message.mentions.some((m) => m.id === config.owner.id)),
          riskHint: decision.riskHint,
        });
        // Files only raise the level (R4): unreadable ones need the owner, credential-like ones never go out.
        const attached = this.#attachmentsOf(root.id, decision.attachments, conversation.platform ?? 'lark');
        const assessment = { level: maxRisk(ofText.level, attached.level), reasons: [...ofText.reasons, ...attached.reasons] };
        const lastOwnerAt = store.lastOwnerMessageAt(task.conversationId, config.owner.id);
        // The asks it answers decide where it goes: on the latest of their messages, @ing the other askers.
        // Only this matter's open asks count; without any, the latest message that speaks to the owner.
        const answered = task.ticketId === null ? [] : store.openAsks(task.ticketId).filter((ask) => (decision.resolves ?? []).includes(ask.id));
        // Answering what the owner already spoke after (待核对): the card says so, and the owner decides.
        const spokeAfter = answered.some((ask) => ask.ownerSaid.length > 0);
        const verdict = decideReply({
          mode,
          level: assessment.level,
          confidence: decision.confidence,
          threshold: config.autoConfidenceThreshold,
          ownerActive: lastOwnerAt !== null && lastOwnerAt >= now - config.ownerActiveWindowMs,
          // After reading another conversation or private material, or on a second look at what expired, nothing goes out without
          // the owner's approval. Whatever part of the round, or earlier round of the matter, it was that did.
          ownerClarified: root.ownerNotes.length > 0 || this.#sawPrivate(root.id) || again,
          ownerSpokeAfter: spokeAfter,
        });
        store.audit('reply.assessed', task.id, { level: assessment.level, reasons: assessment.reasons, verdict, mode, ...(spokeAfter ? { ownerSpoke: true } : {}) }, now);
        const askMessages = answered.flatMap((ask) => ask.messageIds.flatMap((id) => store.getMessage(id) ?? []))
          .filter((message) => message.conversationId === task.conversationId)
          .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
        const addressesOwner = (message: Message) => message.mentions.some((mention) => mention.id === config.owner.id)
          || (message.parentId !== null && store.getMessage(message.parentId)?.senderId === config.owner.id);
        const lastRequest = askMessages.at(-1) ?? [...requests].reverse().find(addressesOwner) ?? requests.at(-1);
        const inThread = lastRequest !== undefined && lastRequest.threadId !== null;
        const mentions = conversation.kind !== 'group' ? [] : [...new Map(answered
          // People only: Lark open IDs or Slack member IDs (never a bot, a chat or anything else).
          .filter((ask) => ask.askerId !== lastRequest?.senderId && ask.askerId !== config.owner.id && /^(?:ou_[A-Za-z0-9_-]+|[UW][A-Z0-9]{2,20})$/u.test(ask.askerId))
          .map((ask) => [ask.askerId, { id: ask.askerId, name: ask.askerName }])).values()];
        const defer = decision.deferMinutes === undefined ? undefined : Math.min(7 * 24 * 60, Math.max(5, Math.round(decision.deferMinutes)));
        const payload: ReplyPayload = {
          draft,
          replyToMessageId: (conversation.kind === 'group' || inThread) && lastRequest !== undefined ? lastRequest.id : null,
          inThread,
          level: assessment.level,
          reasons: assessment.reasons,
          summary: decision.summary,
          ...(defer === undefined ? {} : { deferMinutes: defer }),
          ...(decision.then === undefined || decision.then.brief.trim() === '' ? {} : { then: decision.then }),
          ...(answered.length === 0 ? {} : {
            askIds: answered.map((ask) => ask.id),
            answers: answered.map((ask) => ({ from: ask.askerName ?? '对方', summary: ask.summary })),
          }),
          ...(mentions.length === 0 ? {} : { mentions }),
          ...(spokeAfter ? { stillNeeded: [...(decision.stillNeeded ?? '').trim()].slice(0, 300).join('') || '（未说明）' } : {}),
          ...(attached.files.length === 0 ? {} : { attachments: attached.files }),
          ...(again ? { again } : {}),
        };
        if (verdict === 'deny') {
          store.updateTask(task.id, { state: 'done', outcome: 'reply_denied' }, now);
          await this.#notify(`已拦截回复 · ${conversation.name}`, [
            { label: `${label.requester} 的请求`, text: label.requestPreview },
            { label: '原因', text: describeReasons(assessment.reasons) },
            { text: '草稿触及禁止项，Jarvis 不会发送，也不能审批放行。' },
          ], 'danger');
          return;
        }
        const hash = this.#replyHashOf(task, payload);
        if (verdict === 'require_approval') {
          const id = await this.#requestApproval(task, 'reply', hash, payload, label);
          if (store.getApproval(id)?.status === 'pending') await this.#replaceDrafts(task, payload);
          return;
        }
        await this.#report(label, '自动回复', decision.summary);
        await this.#deliver(task, null, payload);
        return;
      }
    }
  }

  /** The worker the owner named cannot take this: say why and let the owner decide (no silent switch). */
  async #chosenUnavailable(task: TaskRecord, label: ConversationLabel, name: string, why: string): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    store.updateTask(task.id, { state: 'done', outcome: 'delegate_refused' }, now);
    store.audit('worker.refused', task.id, { worker: name, reason: 'owner_choice_unavailable' }, now);
    await this.#notify(`你指定的 ${name} 用不了 · ${label.name}`, [
      { label: `${label.requester} 的请求`, text: label.requestPreview },
      { label: '原因', text: why },
      { text: `要换别的助手，在 Bot 私聊里告诉 Jarvis（例如「换 codex 查」）；不换就不用管。` },
    ], 'warning');
  }

  /** Delegations this task's round has used, all parts of it together, against the limit. */
  #delegationsOf(taskId: string): DelegationBudget {
    return { used: this.#d.store.familyRuns(taskId).length, limit: this.#d.config.maxDelegations };
  }

  /** What a round is told about delegating: whether it still may, how much of the limit is left, and whether an assistant is at it. */
  #delegationInput(task: TaskRecord): { canDelegate: boolean; delegations?: DelegationBudget } {
    if ((this.#d.workers ?? []).length === 0) return { canDelegate: false };
    const delegations = this.#delegationsOf(task.id);
    const busy = this.#delegationsOn(task.ticketId).length > 0;
    const declined = this.#declinedRun(task);
    return {
      canDelegate: delegations.used < delegations.limit && !busy && declined?.answered !== false,
      delegations: { ...delegations, ...(busy ? { busy } : {}), ...(declined === null ? {} : { declined }) },
    };
  }

  // A "no" on a run's card holds for the whole matter, whoever writes in it next and whatever the run is called: the
  // brain gets no further delegation there, so the owner is not asked the same again. No answer in time counts too.
  // The owner's own later word on the matter opens it again.

  #declinedKeyOf(task: TaskRecord): string {
    return `${declinedKey}${task.ticketId ?? rootId(task)}`;
  }

  #declinedRun(task: TaskRecord): DeclinedRun | null {
    const saved = this.#d.store.getSetting(this.#declinedKeyOf(task));
    return saved === null || saved === '' ? null : JSON.parse(saved) as DeclinedRun;
  }

  /** Keeps what the owner's answer (or silence) on a run's card means for the matter's next runs. */
  #settleDeclined(task: TaskRecord, brief: string, acting: boolean, answer: OwnerAnswer): void {
    const { store } = this.#d;
    if (answer.approved) {
      if (this.#declinedRun(task) !== null) store.setSetting(this.#declinedKeyOf(task), '');
      return;
    }
    // For an investigation the other button picks the sandbox: an answer, not a no.
    if (answer.by === undefined || (answer.by === 'owner' && !acting)) return;
    const declined: DeclinedRun = { brief: [...brief].slice(0, 300).join(''), by: answer.by, answered: false };
    store.setSetting(this.#declinedKeyOf(task), JSON.stringify(declined));
    store.audit('delegate.closed', task.id, { by: answer.by }, this.#d.now());
  }

  /** The owner has had a say on the matter since the no: the brain may delegate again if that is what it asks for. */
  #answeredSinceDeclined(task: TaskRecord): void {
    const declined = this.#declinedRun(task);
    if (declined !== null) this.#d.store.setSetting(this.#declinedKeyOf(task), JSON.stringify({ ...declined, answered: true } satisfies DeclinedRun));
  }

  /** The delegations of a matter that run or wait their turn, in the order they were started. */
  #delegationsOn(ticketId: string | null): { done: Promise<void> }[] {
    return ticketId === null ? [] : [...this.#workerRuns.values()].filter((run) => run.ticketId === ticketId);
  }

  async #delegate(
    task: TaskRecord,
    conversation: WatchedConversation,
    label: ConversationLabel,
    decision: Extract<BrainDecision, { kind: 'delegate' }>,
    tainted = false,
  ): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const workers = this.#d.workers ?? [];
    const underLimit = (name: string) => {
      const limit = config.workerDailyLimits?.[name];
      return limit === undefined || store.countWorkerRunsSince(name, now - 86_400_000) < limit;
    };
    // The owner may name the worker (Bot chat, or an answer on this task's card); a colleague's word for it is only data (R2).
    const ownerTrustedTask = task.conversationId === store.getSetting(ownerChatKey);
    const chosen = decision.ownerChose === true && (ownerTrustedTask || this.#rootOf(task).ownerNotes.length > 0)
      ? decision.worker
      : null;
    const fallbackName = config.defaultWorker ?? 'codex';
    let worker: Worker | undefined;
    // Continue one of the owner's own sessions with its assistant, when it checks out (and is the named one, if any).
    let session: { id: string; cwd: string | null; source: string; title?: string | null } | null = null;
    if (decision.session !== undefined && decision.session.trim() !== '') {
      const found = this.#d.workSessions?.find(decision.session) ?? null;
      const owner = found === null ? undefined : workers.find((candidate) => candidate.name === found.source);
      let reason = found === null ? 'unknown' : owner === undefined ? 'no_worker'
        : chosen !== null && found.source !== chosen ? 'not_chosen'
          : found.source === 'codex' && config.fullEnvironment !== true ? 'no_full_environment'
            : !underLimit(owner.name) ? 'daily_limit' : null;
      // The session's worker says up front whether it can take this one, so a doomed run is not a delegation spent.
      if (reason === null && found !== null && owner?.check !== undefined) {
        // The repository too: a session opened outside one can still fix in the task's local checkout.
        const checkRepo = decision.repo === null ? null : this.#resolveAllowedRepo(decision.repo);
        const unfit = await owner.check({ mode: decision.mode, session: { id: decision.session, cwd: found.cwd }, repo: checkRepo }).catch(() => '检查失败');
        if (unfit !== null) reason = 'unfit';
      }
      if (found !== null && owner !== undefined && reason === null) {
        worker = owner;
        session = { id: decision.session, cwd: found.cwd, source: found.source, title: found.title ?? null };
      } else {
        store.audit('worker.session_skipped', task.id, { reason }, now);
      }
    }
    if (worker === undefined) {
      // Fresh work: the named worker, else the default one (Codex when the default is not set up).
      const name = chosen ?? fallbackName;
      worker = workers.find((candidate) => candidate.name === name) ?? (chosen === null ? workers.find((candidate) => candidate.name === 'codex') : undefined);
      const unavailable = worker === undefined ? `没有启用 ${name}`
        : chosen !== null && !underLimit(worker.name) ? `${worker.name} 今天的委派次数已到上限`
          : chosen !== null && worker.check !== undefined ? await worker.check({ mode: decision.mode, session: null }).catch(() => '检查失败') : null;
      if (chosen !== null && unavailable !== null) {
        await this.#chosenUnavailable(task, label, chosen, unavailable);
        return;
      }
    }
    const repo = decision.repo === null ? null : this.#resolveAllowedRepo(decision.repo) ?? undefined;
    const { used, limit } = this.#delegationsOf(task.id);
    const refusal = worker === undefined ? `没有名为 ${decision.worker} 的助手`
      : repo === undefined ? `仓库 ${decision.repo ?? ''} 不在白名单内`
        : decision.mode === 'fix' && repo === null ? '修复代码需要指定仓库'
          : used >= limit ? `已达到每个任务最多 ${limit} 次委派的上限`
            : this.#declinedRun(task)?.answered === false ? '这件事你没有同意执行，之后也没有重新要求'
              : null;
    if (worker === undefined || repo === undefined || refusal !== null) {
      store.updateTask(task.id, { state: 'done', outcome: 'delegate_refused' }, now);
      store.audit('worker.refused', task.id, { worker: decision.worker, reason: refusal }, now);
      await this.#notify(`需要你亲自处理 · ${conversation.name}`, [
        { label: `${label.requester} 的请求`, text: label.requestPreview },
        { text: `Jarvis 想委派处理，但${refusal ?? '委派无效'}。` },
      ], 'warning');
      return;
    }
    // Owner work from the bot chat has no ticket: its chain keys the worker's workdir instead.
    const workKey = task.ticketId ?? (task.conversationId === store.getSetting(ownerChatKey)
      ? this.#ownerChain(task, { brief: decision.brief, worker: worker.name, ...(decision.continueWork === undefined ? {} : { continueWork: decision.continueWork }) })
      : null);
    const runId = this.#d.newId();
    store.insertWorkerRun({ id: runId, taskId: task.id, worker: worker.name, repo, brief: decision.brief, createdAt: now });
    store.updateTask(task.id, { state: 'working', outcome: 'delegated' }, now);
    store.audit('worker.started', task.id, { worker: worker.name, mode: decision.mode, repo, brief: decision.brief, ...(session === null ? {} : { session: session.source }) }, now);
    const seen = new Set(store.taskMessages(task.id).map((message) => message.id));
    const cancelNonce = this.#d.newId();
    const ownerTrusted = ownerTrustedTask;
    // Acting is done as the owner: it needs the full environment, and for a colleague the owner's own yes (R3 as amended).
    const acting = decision.mode === 'act';
    // Claude has no sandbox: it runs in the owner's environment by nature, like a continued session.
    const sandboxable = worker.name === 'codex';
    // Continuing an owner session is the owner's environment by nature; otherwise only when full environments are on.
    const fullAllowed = session !== null || !sandboxable || config.fullEnvironment === true;
    // Where the brain may judge for this assistant, the full environment is the default: low risk runs there,
    // high risk goes to the owner to choose. Otherwise only when asked for.
    const wantsFull = acting || session !== null || !sandboxable || ('fullEnvironment' in decision && decision.fullEnvironment === true)
      || store.getSetting(`${repoDeniedKey}${rootId(task)}`) !== null || this.#judges(worker.name);
    // The owner's own tasks use the full environment; a colleague's only with the owner's yes on a card (or the brain's verdict).
    const trusted = fullAllowed && ownerTrusted && !(tainted && acting);
    const toDecide = !trusted && fullAllowed && wantsFull;
    // One card for the whole run: what it does, whether it may be stopped, and how it ended.
    const runCard = (name: string, more: OwnerCard['sections'] = [], now = '执行中…'): OwnerCard => ({
      title: `已委派 ${workerTitle(name)}${decision.mode === 'fix' ? ' 修复' : acting ? ' 执行' : ' 排查'} · ${conversation.name}`,
      tone: 'neutral',
      sections: [
        { label: `${label.requester} 的请求`, text: label.requestPreview },
        { label: acting ? '要做的事' : '委派说明', text: decision.brief },
        ...(repo === null ? [] : [{ label: '代码', text: repo }]),
        // Which of the owner's sessions it carries on: for the owner's eyes only (this card goes to the bot chat).
        ...(session === null ? [] : [{ label: '接着的会话', text: sessionLabel(session) }]),
        ...more,
      ],
      buttons: [
        { label: '中止本次委派', style: 'danger', value: { verb: 'cancel_worker', nonce: cancelNonce } },
      ],
      footnote: `${now} 只有你本人点击中止有效。`,
    });
    const sendRunCard = async (card: OwnerCard): Promise<string | null> => {
      try {
        return (await this.#d.channel.sendOwnerCard({ card, idempotencyKey: `worker-start-${runId}`, signal: this.#abort.signal })).messageId;
      } catch (error) {
        this.#d.log.warn('notify.failed', { error: String(error) });
        return null;
      }
    };
    const progressCard = this.#delegationsOn(task.ticketId).length === 0
      ? runCard(worker.name)
      : runCard(worker.name, [], '排队中：这件事的上一次委派结束后开始。');
    // When the owner may have to agree first, nothing says it was handed over yet: the question's card, sent when
    // this run's turn comes, becomes the run's.
    const progressCardId = toDecide ? null : await sendRunCard(progressCard);

    const controller = new AbortController();
    // Its time starts when its turn comes, not while it waits for an earlier assistant on the matter.
    const timeout = new AbortController();
    const timeoutMs = workerTimeoutMs(config, worker.name, decision.mode);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signal = AbortSignal.any([controller.signal, this.#abort.signal, timeout.signal]);
    // Workers run with their own setup (their MCP servers, tools, reviewer): no hub session (the hub is the brain's).
    // Registered before the run starts: a run that fails before its first await must still be removed.
    let began = false;
    let outcome = '';
    let cancelledPath = false;
    /** The owner's card says already that nothing was run. */
    let declined = false;
    /** How the conversation is looked at again once this run is over, if it is. */
    let again = null as RunKind | null;
    let cardState: { tone: OwnerCard['tone']; footnote: string; title?: string } | null = null;
    const formatElapsed = (ms: number): string => {
      const sec = Math.max(0, Math.round(ms / 1_000));
      if (sec < 60) return `${sec} 秒`;
      const min = Math.floor(sec / 60);
      const rem = sec % 60;
      return rem === 0 ? `${min} 分钟` : `${min} 分 ${rem} 秒`;
    };
    const entry = {
      controller,
      done: Promise.resolve(),
      taskId: task.id,
      mode: decision.mode,
      workerName: worker.name,
      brief: decision.brief,
      nonce: cancelNonce,
      startedAt: now,
      cardMessageId: progressCardId,
      card: progressCard,
      cancelledByOwner: false,
      ticketId: task.ticketId,
      seen,
    };
    const ahead = this.#delegationsOn(task.ticketId).map((run) => run.done);
    this.#workerRuns.set(runId, entry);
    entry.done = (async () => {
      try {
        if (ahead.length > 0) {
          await Promise.race([Promise.all(ahead), new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }); })]);
          if (signal.aborted) throw new Error('aborted');
          entry.startedAt = this.#d.now();
        }
        began = true;
        timer = setTimeout(() => timeout.abort(), timeoutMs);
        timer.unref();
        let environment: 'sandbox' | 'full' = 'sandbox';
        let byBrain = false;
        let answer: OwnerAnswer | null = null;
        const why = { reason: '' };
        const check = { brief: decision.brief, repo, mode: decision.mode, ownerTask: ownerTrusted, continuesSession: session !== null, signal };
        if (trusted) environment = 'full';
        else if (toDecide) {
          if (ownerTrusted && tainted && acting) {
            // Tainted owner DM requesting arbitrary `act` execution in full env: require owner card (R2/M3).
            why.reason = '本轮已读取外部不可信内容，执行前需主人确认';
          } else {
            byBrain = await this.#judgeLocal(task, { ...check, kind: 'environment' }, worker.name, why);
          }
          // What "no" really means for this assistant, so the card can say it (mirrors the sandbox branch below).
          const otherwise: FullEnvironmentRunner['otherwise'] = sandboxable ? (session === null ? 'sandbox' : 'sandbox_fresh')
            : chosen === null && workers.some((candidate) => candidate.name === 'codex') ? 'codex_fresh' : 'stop';
          const runner = { name: worker.name, session: session !== null, otherwise };
          if (!byBrain) {
            answer = await this.#askFullEnvironment(task, label, decision.brief, repo, signal, runner, acting, why.reason);
            declined = answer.closed;
            this.#settleDeclined(task, decision.brief, acting, answer);
          }
          environment = byBrain || answer?.approved === true ? 'full' : 'sandbox';
        }
        if (acting && environment !== 'full') {
          throw new Error(fullAllowed ? (answer?.by === 'timeout' ? '主人没有回应执行申请，这件事没有执行' : '主人没有同意以他的身份在完整环境里执行这件事') : '执行需要完整环境，而完整环境没有开启（workers.codex.full_environment）');
        }
        let runner = worker;
        if (environment === 'sandbox' && runner.name !== 'codex' && chosen !== null) {
          // The owner named a worker that cannot run in the sandbox: ask, do not switch (owner's rule).
          throw new ChosenUnavailable(`${runner.name} 只能在完整环境里运行，而这次没有允许完整环境`);
        }
        if (environment === 'sandbox' && (session !== null || runner.name !== 'codex')) {
          // No full environment: no session; only Codex runs in the sandbox.
          session = null;
          if (runner.name !== 'codex') {
            const codex = workers.find((candidate) => candidate.name === 'codex');
            if (codex === undefined) throw new Error('主人没有允许用完整环境，而这个助手只能在完整环境里运行');
            runner = codex;
            store.audit('worker.fallback', task.id, { from: worker.name, to: 'codex' }, this.#d.now());
          }
        }
        store.audit('worker.environment', task.id, { worker: runner.name, environment, ...(byBrain ? { via: 'brain' } : {}) }, this.#d.now());
        if (toDecide) {
          entry.card = runCard(runner.name, answer === null ? [] : [
            ...(why.reason === '' ? [] : [{ label: '大脑判断的风险', text: why.reason }]),
            ...(answer.words === '' ? [] : [{ label: '你的选择', text: answer.words }]),
          ]);
          // The question is settled: from here on its card is the run's, and the button on it stops the run.
          entry.cardMessageId = answer?.cardId ?? null;
          const shown = entry.cardMessageId !== null && await this.#updateRunCard(entry.cardMessageId, entry.card);
          if (!shown) entry.cardMessageId = await sendRunCard(entry.card);
        }
        // Its commands beyond its own sandbox are for the assistant's own automatic reviewer (owner's amendment, 2026-11-25).
        // Finished files to hand over go in an empty directory of the kernel's own (DESIGN-FILES.md).
        const deliverDir = this.#d.attachments?.prepare(runId);
        const result = await runner.run({
          taskId: task.id, ticketId: workKey, mode: decision.mode, brief: decision.brief, repo, ownerTrusted, environment, signal,
          ...(session === null ? {} : { session: { id: session.id, cwd: session.cwd } }),
          ...(deliverDir === undefined ? {} : { deliverDir }),
        });
        const refused = this.#collectFiles(rootId(task), runId);
        const report = [...result.report].slice(0, 8_000).join('') + refused;
        outcome = report;
        const finishedAt = this.#d.now();
        store.finishWorkerRun(runId, { status: 'succeeded', report }, finishedAt);
        store.audit('worker.succeeded', task.id, { worker: worker.name, report, change: result.change === undefined ? 0 : result.change.files.length }, finishedAt);
        cardState = {
          tone: 'success',
          footnote: `已完成 · 用时 ${formatElapsed(finishedAt - entry.startedAt)}`,
          ...(acting ? { title: `已代你执行 · ${conversation.name}` } : {}),
        };
        const waiting = result.change !== undefined && decision.mode === 'fix'
          ? await this.#submitChange(task, result.change, conversation, label)
          : false;
        if (!waiting) {
          store.updateTask(task.id, { state: 'open' }, this.#d.now());
          // Re-thinking with a worker's report is background work.
          again = 'background';
        }
      } catch (error) {
        const failedAt = this.#d.now();
        if (entry.cancelledByOwner) {
          cancelledPath = true;
          const reason = '已被主人中止';
          store.finishWorkerRun(runId, { status: 'failed', error: reason }, failedAt);
          outcome = reason;
          // R6: aborting an act/fix run leaves external/local mutation state unknown; only read-only investigate, or a run
          // whose turn had not come, closes cleanly.
          const uncertain = began && (decision.mode === 'act' || decision.mode === 'fix');
          store.updateTask(task.id, { state: uncertain ? 'uncertain' : 'done', outcome: 'worker_cancelled' }, failedAt);
          await this.#unack(task.id);
          // Any messages that arrived and attached while the worker ran (e.g. quote-replying the progress card) must not be stranded.
          // Those another part of the round has dealt with, or a question before the owner holds, stay with it.
          const held = store.taskFamily(task.id).some((part) => part.id !== task.id && unfinished(part));
          const lateMessages = held ? [] : store.taskMessages(task.id).filter((message) => !seen.has(message.id));
          if (lateMessages.length > 0) {
            store.releaseMessages(rootId(task), lateMessages.map((message) => message.id));
            again = 'human';
          }
          cardState = uncertain
            ? { tone: 'warning', footnote: `已中止（用时 ${formatElapsed(failedAt - entry.startedAt)}）· 改动或外部操作状态不明，请亲自确认` }
            : { tone: 'neutral', footnote: `已中止排查 · 用时 ${formatElapsed(failedAt - entry.startedAt)}` };
          return;
        }
        if (error instanceof ChosenUnavailable) {
          store.finishWorkerRun(runId, { status: 'failed', error: error.message }, failedAt);
          await this.#unack(task.id);
          cardState = { tone: 'warning', footnote: `未运行 · ${error.message}` };
          await this.#chosenUnavailable(task, label, worker.name, error.message);
          return;
        }
        const reason = signal.aborted ? (controller.signal.aborted ? '已被暂停' : this.#abort.signal.aborted ? 'Jarvis 正在停止' : '超时')
          : [...String(error instanceof Error ? error.message : error)].slice(0, 300).join('');
        store.finishWorkerRun(runId, { status: 'failed', error: reason }, failedAt);
        store.audit('worker.failed', task.id, { worker: worker.name, reason }, failedAt);
        outcome = `没有办成：${reason}`;
        cardState = {
          tone: 'warning',
          footnote: `未完成（${reason}）· 用时 ${formatElapsed(failedAt - entry.startedAt)}`,
          title: `没办成 · ${conversation.name}`,
        };
        if (controller.signal.aborted || this.#abort.signal.aborted) {
          // Paused or stopping: nothing more happens on this task.
          store.updateTask(task.id, { state: 'done', outcome: 'worker_failed' }, failedAt);
          await this.#unack(task.id);
        } else {
          // The brain thinks again with the failure (answer itself, ask, or try otherwise)
          // instead of dropping the request on the owner.
          store.updateTask(task.id, { state: 'open' }, failedAt);
          again = 'background';
        }
      } finally {
        clearTimeout(timer);
        // Off the list before the next thought is asked for, or that thought still counts this one as running.
        this.#workerRuns.delete(runId);
        if (again !== null && !isPaused(store)) this.#runner.request(task.conversationId, again);
        // A failed run's half-made files are not kept.
        try {
          this.#d.attachments?.clear(runId);
        } catch (error) {
          this.#d.log.warn('attachment.clear_failed', { error: String(error) });
        }
        if (cardState !== null) {
          // Done in the owner's name: the owner sees what was done, on whose word and with what result.
          const result = acting && outcome !== '' && !cancelledPath ? [{ label: '结果', text: [...outcome].slice(0, 600).join('') }] : [];
          const card: OwnerCard = {
            ...entry.card,
            title: cardState.title ?? entry.card.title,
            tone: cardState.tone,
            sections: [...entry.card.sections, ...result],
            buttons: [],
            footnote: cardState.footnote,
          };
          const shown = entry.cardMessageId !== null && !this.#abort.signal.aborted && await this.#updateRunCard(entry.cardMessageId, card);
          // The run's card cannot show the result: the owner gets it on a card of its own.
          if (!shown && result.length > 0 && !declined) await this.#notify(card.title, card.sections, card.tone);
        }
      }
    })();
  }

  /** Whether a run's card now shows this. */
  async #updateRunCard(messageId: string, card: OwnerCard): Promise<boolean> {
    try {
      await this.#d.channel.updateOwnerCard({ messageId, card, signal: this.#abort.signal });
      return true;
    } catch (error) {
      this.#d.log.warn('worker.card_update_failed', { error: String(error) });
      return false;
    }
  }

  /**
   * The brain's verdict on a local action, when the owner opted in (R4 as
   * amended): true only for a confident "safe" within the daily limit. A
   * failure or anything else is false, and the owner decides as before. A task
   * with any such approval needs the owner's approval for its reply.
   */
  /** Whether the brain may judge local actions for this assistant (the owner switched it on, and the brain can). */
  #judges(workerName: string): boolean {
    const { config, brain } = this.#d;
    const on = config.autoLocal === true || (Array.isArray(config.autoLocal) && config.autoLocal.includes(workerName));
    return on && brain.judgeLocal !== undefined;
  }

  async #judgeLocal(task: TaskRecord, check: Omit<LocalActionCheck, 'signal'> & { signal: AbortSignal }, workerName = 'codex', why?: { reason: string }): Promise<boolean> {
    const { store, brain } = this.#d;
    const judge = brain.judgeLocal;
    if (!this.#judges(workerName) || judge === undefined) return false;
    let verdict: LocalActionVerdict;
    try {
      verdict = await this.#retrying('judge', task.id, check.signal, async () => await judge(check));
    } catch (error) {
      store.audit('worker.judge_failed', task.id, { kind: check.kind, error: String(error) }, this.#d.now());
      return false;
    }
    const safe = verdict.safe === true;
    // The reason is the brain's own words: kept short, any line that looks like a credential hidden.
    const reason = [...String(verdict.reason ?? '')].slice(0, 300).join('').split('\n')
      .map((line) => (looksLikeCredential(line) ? '[疑似凭据，已隐藏]' : line)).join('\n');
    if (why !== undefined) why.reason = reason;
    store.audit('worker.judged', task.id, { kind: check.kind, safe, reason }, this.#d.now());
    if (safe) store.setSetting(`${autoLocalKey}${task.id}`, '1');
    return safe;
  }

  /**
   * Keeps the channel's user login alive through the owner: when it is lost
   * (at most every half hour) or runs out within a day (at most twice a day),
   * a card links to the official authorization page.
   */
  async #checkLogin(now: number): Promise<void> {
    const { store } = this.#d;
    const login = this.#d.channel.userLogin;
    if (login === undefined || this.#loginPending) return;
    const since = (key: string) => {
      const at = store.getSetting(key);
      return at === null || at === '' ? Number.POSITIVE_INFINITY : now - Number(at);
    };
    const prompted = since(loginPromptedKey);
    if ((store.getSetting('lark.auth_failed_at') ?? '') !== '') {
      if (prompted >= 30 * 60_000) void this.#renewLogin('飞书用户登录失效了：Jarvis 现在读不到同事的会话。', 'lost');
      return;
    }
    if (since(loginCheckedKey) < 30 * 60_000) return;
    store.setSetting(loginCheckedKey, String(now));
    let status: { available: boolean; refreshExpiresAt: number | null };
    try {
      status = await login.status(this.#abort.signal);
    } catch (error) {
      this.#d.log.warn('login.status_failed', { error: String(error) });
      return;
    }
    const left = status.refreshExpiresAt === null ? null : status.refreshExpiresAt - now;
    if (left !== null && left < 86_400_000 && prompted >= 12 * 3_600_000) {
      void this.#renewLogin(`飞书登录将在约 ${Math.max(1, Math.round(left / 3_600_000))} 小时后过期，过期后 Jarvis 读不到同事的会话。`, 'expiring');
    }
  }

  async #renewLogin(why: string, kind: 'lost' | 'expiring' | 'asked'): Promise<void> {
    const { store } = this.#d;
    const login = this.#d.channel.userLogin;
    if (login === undefined || this.#loginPending) return;
    this.#loginPending = true;
    store.setSetting(loginPromptedKey, String(this.#d.now()));
    try {
      const started = await login.start(this.#abort.signal);
      if (!officialLoginPage(started.url)) {
        store.audit('lark.login_refused', null, { reason: 'unofficial_url' }, this.#d.now());
        await this.#notify('飞书重新授权没有发出', [{ text: 'lark-cli 给出的授权链接不是飞书或 Lark 的官方地址，Jarvis 没有转发。请在终端运行 lark-cli auth login。' }], 'danger');
        return;
      }
      store.audit('lark.login_started', null, { why: kind }, this.#d.now());
      const minutes = Math.max(1, Math.round((started.expiresAt - this.#d.now()) / 60_000));
      const titles = { lost: '飞书登录失效 · 点此重新授权', expiring: '飞书登录即将过期 · 点此续期', asked: '飞书重新授权' } as const;
      await this.#d.channel.sendOwnerCard({
        card: {
          title: titles[kind],
          tone: 'warning',
          sections: [
            { text: why },
            { text: `点「去飞书授权」，用你自己的飞书账号确认。链接 ${minutes} 分钟内有效，申请的权限和之前一样；授权完成后 Jarvis 自动恢复。` },
          ],
          buttons: [],
          links: [{ label: '去飞书授权', url: started.url }],
        },
        idempotencyKey: this.#d.newId(),
        signal: this.#abort.signal,
      });
      const result = await started.result;
      store.audit(`lark.login_${result}`, null, {}, this.#d.now());
      if (result === 'renewed') {
        store.setSetting('lark.auth_failed_at', '');
        await this.#notify('飞书登录已恢复', [{ text: 'Jarvis 会补读失效期间的消息。' }], 'success');
      } else if (result === 'expired') {
        await this.#notify('飞书授权链接已过期', [{ text: '还需要时，在 Bot 私聊里说「重新登录飞书」。' }], 'warning');
      } else if (result === 'wrong_user') {
        await this.#notify('飞书授权的不是你的账号', [{ text: 'Jarvis 已退出这个账号。请用你自己的飞书账号重新授权。' }], 'danger');
      } else {
        await this.#notify('飞书重新授权失败', [{ text: '请在终端运行 lark-cli auth login。' }], 'warning');
      }
    } catch (error) {
      store.audit('lark.login_failed', null, { error: String(error) }, this.#d.now());
      await this.#notify('飞书重新授权失败', [{ text: '请在终端运行 lark-cli auth login。' }], 'warning');
    } finally {
      this.#loginPending = false;
    }
  }

  #ownerWork(): OwnerWork[] {
    const raw = this.#d.store.getSetting(ownerWorkKey);
    if (raw === null || raw === '') return [];
    try {
      const cutoff = this.#d.now() - this.#d.config.retentionMs;
      return (JSON.parse(raw) as OwnerWork[]).filter((work) => work.at >= cutoff);
    } catch {
      return [];
    }
  }

  /**
   * The work chain an owner delegation runs in: the one this task already
   * has (a quote-reply, or an earlier delegation of this task), else the one
   * the brain names if it exists, else a new one.
   */
  #ownerChain(task: TaskRecord, decision: { brief: string; worker: string; continueWork?: string }): string {
    const { store } = this.#d;
    const works = this.#ownerWork();
    const named = decision.continueWork === undefined ? undefined : works.find((work) => work.id === decision.continueWork);
    const chain = store.getSetting(`${ownerWorkTaskKey}${task.id}`) || named?.id || `ow-${this.#d.newId()}`.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 64);
    store.setSetting(`${ownerWorkTaskKey}${task.id}`, chain);
    const existing = works.find((work) => work.id === chain);
    const next = [{ id: chain, brief: existing?.brief ?? [...decision.brief].slice(0, 200).join(''), worker: decision.worker, at: this.#d.now() }, ...works.filter((work) => work.id !== chain)].slice(0, 20);
    store.setSetting(ownerWorkKey, JSON.stringify(next));
    return chain;
  }

  /** A colleague's delegation asks for the owner's full environment: the owner chooses, the sandbox otherwise. */
  async #askFullEnvironment(task: TaskRecord, label: ConversationLabel, brief: string, repo: string | null, signal: AbortSignal, runner: FullEnvironmentRunner, acting = false, risk = ''): Promise<OwnerAnswer> {
    const riskSection = risk === '' ? [] : [{ label: '大脑判断的风险', text: risk }];
    const name = workerTitle(runner.name);
    const who = runner.session ? `${name}（接着之前的会话）` : name;
    if (acting) {
      return await this.#ownerChoice(task, 'worker.full_environment', 'act', {
        title: `要以你的身份执行？ · ${label.name}`,
        sections: [
          { label: `${label.requester} 的请求`, text: label.requestPreview },
          { label: '助手', text: who },
          { label: '要做的事', text: brief },
          ...(repo === null ? [] : [{ label: '代码', text: repo }]),
          ...riskSection,
          { text: '同意后，助手在你的电脑上、用你自己的配置和登录去办这件事；运行中的每一步由它自带的自动审查决定，Jarvis 不再逐条问你。' },
        ],
        yes: '同意执行',
        no: '不执行',
        note: '不回复就不执行，Jarvis 会另想办法回复对方。',
        answered: { yes: '已同意执行', no: '已拒绝执行' },
        noRuns: false,
      }, signal);
    }
    // "No" is not the same for every assistant: say what it really does.
    const lost = runner.session ? '之前会话里的上下文不会带过去。' : '';
    const sandbox = '沙箱隔离运行，看不到你的家目录与凭据。';
    const no = {
      sandbox: { label: '在沙箱里', text: `在沙箱里：${name} ${sandbox}`, note: '不回复就在沙箱里运行。', answered: '已选择沙箱' },
      sandbox_fresh: { label: '在沙箱里新开', text: `在沙箱里新开：${name} 在沙箱里从头开始，${sandbox}${lost}`, note: '不回复就在沙箱里新开。', answered: '已选择在沙箱里新开' },
      codex_fresh: { label: '改用 Codex 在沙箱里新开', text: `改用 Codex 在沙箱里新开：${name} 不能在沙箱里运行，改由 Codex 从头开始，${sandbox}${lost}`, note: '不回复就改用 Codex 在沙箱里新开。', answered: '已选择改用 Codex' },
      stop: { label: '不运行', text: `不运行：${name} 不能在沙箱里运行，这件事先不办，Jarvis 会告诉你。`, note: '不回复就不运行。', answered: '已选择不运行' },
    }[runner.otherwise];
    return await this.#ownerChoice(task, 'worker.full_environment', 'full', {
      title: `用完整环境运行？ · ${label.name}`,
      sections: [
        { label: `${label.requester} 的请求`, text: label.requestPreview },
        { label: '助手', text: who },
        { label: '委派说明', text: brief },
        ...(repo === null ? [] : [{ label: '代码', text: repo }]),
        ...riskSection,
        { text: `用完整环境：${who}在你的电脑上运行，用你的本机仓库、工具与登录；越界操作由它自带的自动审查决定。\n${no.text}` },
      ],
      yes: '用完整环境',
      no: no.label,
      note: no.note,
      answered: { yes: '已选择完整环境', no: no.answered },
      noRuns: runner.otherwise !== 'stop',
    }, signal);
  }

  /**
   * One owner decision on a card with two buttons, answered by the owner only
   * (R2). No answer within the timeout, a stop or a failed card count as no.
   * The audit keeps the kind and the answer, never the card's text. The card is
   * closed here only when nothing runs after the answer (`noRuns`: "no" still
   * runs, another way); otherwise the caller goes on with it.
   */
  async #ownerChoice(
    task: TaskRecord,
    auditType: string,
    kind: string,
    spec: { title: string; sections: OwnerCard['sections']; yes: string; no: string; note: string; answered: { yes: string; no: string }; noRuns: boolean },
    signal: AbortSignal,
  ): Promise<OwnerAnswer> {
    const { store, config } = this.#d;
    const unasked: OwnerAnswer = { approved: false, words: '', cardId: null, closed: false };
    if (signal.aborted || isPaused(store)) return unasked;
    const now = this.#d.now();
    const timeout = config.workerApprovalTimeoutMs ?? 10 * 60_000;
    const nonce = this.#d.newId();
    const card: OwnerCard = {
      title: spec.title,
      tone: 'warning',
      sections: spec.sections,
      buttons: [
        { label: spec.yes, style: 'primary', value: { verb: 'approve', nonce } },
        { label: spec.no, style: 'default', value: { verb: 'reject', nonce } },
      ],
      footnote: `${Math.round(timeout / 60_000)} 分钟内不回复视为「${spec.no}」。${spec.note}`,
    };
    store.audit(`${auditType}_requested`, task.id, { kind }, now);
    let messageId: string;
    try {
      messageId = (await this.#d.channel.sendOwnerCard({ card, idempotencyKey: nonce, signal: this.#abort.signal })).messageId;
    } catch (error) {
      this.#d.log.error('owner_choice.card_failed', { error: String(error) });
      store.audit(auditType, task.id, { kind, approved: false, via: 'card_failed' }, this.#d.now());
      return unasked;
    }
    return await new Promise<OwnerAnswer>((resolve) => {
      const settle = (approved: boolean, via: 'owner' | 'timeout' | 'stopped') => {
        if (!this.#workerApprovals.delete(messageId)) return;
        store.audit(auditType, task.id, { kind, approved, via }, this.#d.now());
        const footnote = via === 'owner' ? (approved ? spec.answered.yes : spec.answered.no) : via === 'timeout' ? `超时，按「${spec.no}」处理` : '任务已结束';
        const runs = via !== 'stopped' && (approved || spec.noRuns);
        resolve({ approved, ...(via === 'stopped' ? {} : { by: via }), words: footnote, cardId: runs ? messageId : null, closed: !runs });
        if (runs) return;
        void this.#d.channel.updateOwnerCard({ messageId, card: { ...card, buttons: [], tone: 'neutral', footnote }, signal: this.#abort.signal })
          .catch((error: unknown) => this.#d.log.warn('owner_choice.card_update_failed', { error: String(error) }));
      };
      this.#workerApprovals.set(messageId, { nonce, deadline: now + timeout, settle });
      signal.addEventListener('abort', () => settle(false, 'stopped'), { once: true });
    });
  }

  /** Refuses worker approval requests the owner did not answer in time. */
  #expireWorkerApprovals(now: number): void {
    for (const pending of [...this.#workerApprovals.values()]) {
      if (now >= pending.deadline) pending.settle(false, 'timeout');
    }
  }

  /** The owner's answer on a worker approval card: only the owner, only with the card's nonce (R2). */
  #handleWorkerApproval(action: CardAction): boolean {
    const pending = this.#workerApprovals.get(action.cardMessageId);
    if (pending === undefined) return false;
    const verb = action.value.verb;
    if (action.operatorId !== this.#d.config.owner.id || action.value.nonce !== pending.nonce || (verb !== 'approve' && verb !== 'reject')) {
      this.#d.store.audit('card.rejected', null, { reason: action.operatorId !== this.#d.config.owner.id ? 'not_owner' : 'binding_mismatch', card: 'worker_approval' }, this.#d.now());
      return true;
    }
    pending.settle(verb === 'approve', 'owner');
    return true;
  }

  /**
   * Turns a worker's change into a Draft PR through the hub. Returns true when
   * the owner must approve first (the task then waits for that decision).
   */
  async #submitChange(task: TaskRecord, change: ProposedChange, conversation: WatchedConversation, label: ConversationLabel): Promise<boolean> {
    const { store } = this.#d;
    const now = this.#d.now();
    if (change.flags.includes('secret')) {
      store.appendWorkerReport(task.id, '[提交结果] 修改中疑似包含密钥，Jarvis 拒绝提交，未创建 PR。');
      store.audit('change.refused', task.id, { reason: 'secret' }, now);
      await this.#notify(`已拦截代码提交 · ${conversation.name}`, [
        { label: `${label.requester} 的请求`, text: label.requestPreview },
        { text: '助手的修改中疑似包含密钥，Jarvis 不会提交，也不能审批放行。' },
      ], 'danger');
      return false;
    }
    const changeId = this.#d.newId();
    const contentHash = hashOf(change);
    store.insertChange(changeId, task.id, contentHash, change, now);
    store.audit('change.proposed', task.id, { repo: change.repo, branch: change.branch, files: change.files.length, flags: change.flags }, now);
    const draftCap = this.#draftChangeCapability(task);
    const session = this.#d.hub.session(
      {
        taskId: task.id,
        conversationId: task.conversationId,
        caller: 'kernel',
        signal: this.#abort.signal,
        requestApproval: async (intent) => await this.#requestActionApproval(task.id, intent, true),
      },
      [draftCap],
    );
    const result = await session.invoke(draftCap, { change_id: changeId, content_hash: contentHash });
    if (result.status === 'pending_approval') return true;
    store.appendWorkerReport(task.id, result.status === 'ok'
      ? `[Draft PR 已创建] ${JSON.stringify(result.data)}`
      : `[Draft PR 未创建] ${result.reason}`);
    if (result.status === 'ok') this.#followPull(task, change.repo, result.data);
    return false;
  }

  #draftChangeCapability(task: TaskRecord): 'forge.draft_change.create' | 'github.draft_pr.create' {
    const probe = this.#d.hub.session(
      { taskId: task.id, conversationId: task.conversationId, caller: 'kernel', signal: this.#abort.signal },
      ['forge.draft_change.create'],
    );
    return probe.capabilities.some((cap) => cap.name === 'forge.draft_change.create') ? 'forge.draft_change.create' : 'github.draft_pr.create';
  }

  /** The ticket follows a pull/merge request Jarvis opened for it, so its merge or CI result comes back (M7). */
  #followPull(task: TaskRecord, repo: string, data: unknown): void {
    const record = typeof data === 'object' && data !== null ? (data as { number?: unknown; forgeId?: unknown; repo?: unknown }) : undefined;
    const number = record?.number;
    const forgeId = typeof record?.forgeId === 'string' && record.forgeId !== '' ? record.forgeId : 'github';
    const canonicalRepo = typeof record?.repo === 'string' && record.repo !== '' ? record.repo : parseScopedRepo(repo).repo;
    if (task.ticketId === null || typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return;
    this.#d.store.subscribe(task.ticketId, forgeKey(canonicalRepo, number, forgeId), this.#d.now());
  }

  /** Registers an L2 capability call as an owner approval; deduplicated by its hash. */
  async #requestActionApproval(taskId: string, intent: CapabilityIntent, resumeTask: boolean, display?: ActionPayload['display']): Promise<string> {
    const { store } = this.#d;
    const task = store.getTask(taskId);
    if (task === null) throw new Error('unknown task');
    const hash = actionHash({ taskId, capability: intent.capability, args: intent.args });
    const existing = store.pendingApprovals(taskId).find((approval) => approval.hash === hash);
    if (existing !== undefined) return existing.id;
    const payload: ActionPayload = {
      capability: intent.capability,
      args: intent.args,
      targets: intent.targets,
      level: intent.level,
      description: intent.description,
      resumeTask,
      ...(display === undefined ? {} : { display }),
    };
    return await this.#requestApproval(task, 'action', hash, payload, this.#labelFor(task, store.taskMessages(task.id)), resumeTask);
  }

  /** Records the outcome of an action approval and, if the task waited for it, wakes the brain. */
  #actionDecided(approval: ApprovalRecord, note: string): void {
    const { store } = this.#d;
    const payload = approval.payload as ActionPayload | null;
    store.appendWorkerReport(approval.taskId, note);
    if (payload?.resumeTask !== true) return;
    const task = store.getTask(approval.taskId);
    if (task === null || task.state !== 'waiting_owner') return;
    store.updateTask(task.id, { state: 'open' }, this.#d.now());
    if (!isPaused(store)) this.#runner.request(task.conversationId);
  }

  async #requestApproval(
    task: TaskRecord,
    kind: ApprovalRecord['kind'],
    hash: string,
    payload: ReplyPayload | ClarifyPayload | ActionPayload | ReadPayload,
    label: ConversationLabel,
    blocksTask = true,
  ): Promise<string> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const approval: NewApproval = {
      id: this.#d.newId(),
      taskId: task.id,
      kind,
      hash,
      nonce: this.#d.newId(),
      payload,
      createdAt: now,
      expiresAt: now + config.approvalTtlMs,
    };
    store.transaction(() => {
      store.insertApproval(approval);
      if (blocksTask) store.updateTask(task.id, { state: 'waiting_owner' }, now);
    });
    store.audit('approval.requested', task.id, {
      kind,
      level: kind === 'clarify' || kind === 'read' ? null : (payload as ReplyPayload | ActionPayload).level,
      ...(kind === 'action' ? { capability: (payload as ActionPayload).capability } : {}),
    }, now);
    const card = kind === 'reply'
      ? buildReplyApprovalCard(approval, payload as ReplyPayload, label)
      : kind === 'clarify'
        ? buildClarifyCard(approval, payload as ClarifyPayload, label)
        : kind === 'read'
          ? buildReadCard(approval, payload as ReadPayload, label)
          : buildActionApprovalCard(approval, payload as ActionPayload, label);
    try {
      const sent = await this.#d.channel.sendOwnerCard({ card, idempotencyKey: approval.id, signal: this.#abort.signal });
      store.setApprovalCard(approval.id, sent.messageId);
      // The files themselves go to the owner too, to open before deciding (owner, 2026-12-14).
      if (kind === 'reply') await this.#sendOwnerFiles((payload as ReplyPayload).attachments ?? [], approval.id);
    } catch (error) {
      // Without a card the owner cannot act: close the approval and say so plainly.
      this.#d.log.error('approval.card_failed', { taskId: task.id, error: String(error) });
      const failedAt = this.#d.now();
      store.resolveApproval(approval.id, 'cancelled', failedAt);
      store.markApprovalSynced(approval.id);
      if (blocksTask) store.updateTask(task.id, { state: 'done', outcome: 'card_failed' }, failedAt);
      store.audit('approval.card_failed', task.id, { kind }, failedAt);
      const what = kind === 'reply' ? '回复审批' : kind === 'clarify' ? '补充信息' : kind === 'read' ? '读取申请' : '操作审批';
      await this.#notify(`需要你亲自处理 · ${label.name}`, [
        { label: `${label.requester} 的请求`, text: label.requestPreview },
        { text: `Jarvis 无法发送${what}卡片，${kind === 'action' ? '该操作不会执行' : '这条请求已取消'}，请直接处理。` },
      ], 'danger');
    }
    return approval.id;
  }

  // -- owner actions ---------------------------------------------------------

  /**
   * Claims a card event synchronously and runs its handler asynchronously on a
   * per-card queue so slow replies/uploads never block inbound message events.
   */
  #dispatchCardAction(action: CardAction): void {
    const now = this.#d.now();
    if (!this.#d.store.claimEvent(action.eventId, now)) return;
    const key = action.cardMessageId;
    const previous = this.#cardChains.get(key);
    const work = (previous === undefined
      ? this.#handleCardActionBody(action, now)
      : previous.then(() => this.#handleCardActionBody(action, now)))
      .then(() => {
        if (action.operatorId === this.#d.config.owner.id) this.#ownerSeen(now, this.#d.now());
      })
      .catch((error) => {
        this.#d.log.error('card.action_failed', { error: String(error) });
      });
    this.#cardTasks.add(work);
    this.#cardChains.set(key, work);
    void work.finally(() => {
      this.#cardTasks.delete(work);
      if (this.#cardChains.get(key) === work) this.#cardChains.delete(key);
    });
  }

  /** Work the tick starts without waiting for it (`idle()` does); a failure is audited by a fixed word. */
  #inBackground(work: Promise<void>, failed: string): void {
    const task = work.catch((error) => {
      this.#d.log.error(failed, { error: String(error) });
      this.#d.store.audit(failed, null, {}, this.#d.now());
    });
    this.#cardTasks.add(task);
    void task.finally(() => this.#cardTasks.delete(task));
  }

  /** Owner clicking the cancel button on a running delegation progress card (R2). */
  #handleWorkerCancel(action: CardAction, now: number): boolean {
    const run = [...this.#workerRuns.values()].find((entry) => entry.cardMessageId !== null && entry.cardMessageId === action.cardMessageId);
    if (run === undefined) return false;
    const { store, config } = this.#d;
    if (action.operatorId !== config.owner.id || action.value.nonce !== run.nonce || action.value.verb !== 'cancel_worker') {
      store.audit('card.rejected', run.taskId, { reason: action.operatorId !== config.owner.id ? 'not_owner' : 'binding_mismatch', card: 'worker' }, now);
      return true;
    }
    if (!run.cancelledByOwner) {
      run.cancelledByOwner = true;
      store.audit('worker.cancelled', run.taskId, { worker: run.workerName, mode: run.mode }, now);
      run.controller.abort();
    }
    return true;
  }

  async #handleCardActionBody(action: CardAction, now: number): Promise<void> {
    const { store, config } = this.#d;
    if (action.cardMessageId === store.getSetting(controlCardKey)) {
      await this.#handleControlAction(action);
      return;
    }
    const followUp = store.followUpByCard(action.cardMessageId);
    if (followUp !== null) {
      await this.#handleFollowUpAction(action, followUp);
      return;
    }
    if (this.#handleWorkerCancel(action, now)) return;
    if (this.#handleWorkerApproval(action)) return;
    const proposals = this.#playbookProposals();
    if (proposals.messageId !== null && proposals.messageId === action.cardMessageId) {
      await this.#handlePlaybookCard(action, proposals);
      return;
    }
    const watchCard = store.getSetting(`watch.card.${action.cardMessageId}`);
    if (watchCard !== null && watchCard !== '') {
      await this.#handleWatchCard(action, JSON.parse(watchCard) as WatchCardData);
      return;
    }
    if (await this.#handleMcpOAuthCancel(action)) return;
    const mcpCard = store.getSetting(`mcp.card.${action.cardMessageId}`);
    if (mcpCard !== null && mcpCard !== '') {
      await this.#handleMcpCard(action, JSON.parse(mcpCard) as McpCardData);
      return;
    }
    const ruleCard = store.getSetting(`rule.card.${action.cardMessageId}`);
    if (ruleCard !== null && ruleCard !== '') {
      await this.#handleRuleCard(action, JSON.parse(ruleCard) as RuleCardData & { card: OwnerCard });
      return;
    }
    const proposal = store.getSetting(`topic.proposal.${action.cardMessageId}`);
    if (proposal !== null && proposal !== '') {
      await this.#handleTopicProposal(action, JSON.parse(proposal) as TopicProposal);
      return;
    }
    const approval = store.approvalByCard(action.cardMessageId);
    if (approval === null) {
      store.audit('card.unknown', null, {}, now);
      return;
    }
    if (action.value.verb === 'feedback') {
      const given = verifyFeedback({ action, approval, ownerId: config.owner.id });
      if (!given.ok) {
        store.audit('card.rejected', approval.taskId, { reason: given.reason }, now);
        return;
      }
      if (!store.setApprovalFeedback(approval.id, given.code)) return;
      store.audit('reply.feedback', approval.taskId, { reason: given.code }, now);
      await this.#syncCard(store.getApproval(approval.id) ?? approval);
      return;
    }
    const verdict = verifyCardAction({ action, approval, ownerId: config.owner.id, now });
    if (!verdict.ok) {
      if (verdict.reason === 'expired' || (verdict.reason === 'already_expired' && approval.relook === 'waiting')) {
        // The owner's own tap on this card, only too late: read what it said as if in time.
        const late = verifyCardAction({ action, approval: { ...approval, status: 'pending' }, ownerId: config.owner.id, now: approval.createdAt });
        const said = !late.ok ? null
          : late.verb === 'reject' || late.verb === 'cancel' ? 'no'
            : late.answer === null ? null : { question: this.#askedOn(approval), answer: late.answer };
        await this.#actedLate(approval, said, now);
        return;
      }
      store.audit('card.rejected', approval.taskId, { reason: verdict.reason }, now);
      if (verdict.reason.startsWith('already_')) await this.#syncCard(store.getApproval(approval.id) ?? approval);
      return;
    }
    if (isPaused(store)) {
      store.audit('card.rejected', approval.taskId, { reason: 'paused' }, now);
      return;
    }
    const task = store.getTask(approval.taskId);
    if (task === null) return;

    if (approval.kind === 'action') {
      await this.#decideAction(approval, verdict.verb === 'approve', now);
      return;
    }
    if (approval.kind === 'read') {
      await this.#decideRead(approval, verdict.verb === 'approve', now);
      return;
    }
    if (approval.kind === 'workflow') {
      await this.#decideWorkflow(approval, verdict.verb, now);
      return;
    }
    switch (verdict.verb) {
      case 'approve': {
        const payload = approval.payload as ReplyPayload | null;
        const valid = payload !== null && this.#replyHashOf(task, payload) === approval.hash;
        if (!valid) {
          store.audit('card.rejected', task.id, { reason: 'payload_mismatch' }, now);
          return;
        }
        if (!store.resolveApproval(approval.id, 'approved', now)) return;
        store.audit('approval.approved', task.id, { kind: approval.kind }, now);
        const result = await this.#deliver(task, approval, payload);
        await this.#syncCard(store.getApproval(approval.id) ?? approval, result);
        return;
      }
      case 'run_only': {
        const payload = approval.payload as ReplyPayload | null;
        const then = payload?.then;
        if (payload === null || then === undefined || this.#replyHashOf(task, payload) !== approval.hash) {
          store.audit('card.rejected', task.id, { reason: 'payload_mismatch' }, now);
          return;
        }
        if (!store.resolveApproval(approval.id, 'approved', now)) return;
        store.audit('approval.approved', task.id, { kind: approval.kind, skipReply: true }, now);
        if (task.ticketId !== null && store.getSetting(`ticket.close_after.${task.ticketId}`) === task.id) {
          store.setSetting(`ticket.close_after.${task.ticketId}`, '');
        }
        const watched = config.conversations.get(task.conversationId);
        if (watched === undefined) {
          store.updateTask(task.id, { state: 'done', outcome: 'unwatched' }, now);
          await this.#unack(task.id);
          await this.#syncCard(store.getApproval(approval.id) ?? approval, '会话已不在监听中，未发送也未执行');
          return;
        }
        this.#answeredSinceDeclined(task);
        await this.#delegate(task, watched, this.#labelFor(task, store.taskMessages(task.id)), {
          kind: 'delegate',
          worker: then.worker,
          mode: then.mode,
          brief: then.brief,
          repo: then.repo,
          summary: payload.summary,
          ...(then.session === undefined ? {} : { session: then.session }),
        });
        const refused = store.getTask(task.id)?.outcome === 'delegate_refused';
        if (refused) await this.#unack(task.id);
        await this.#syncCard(store.getApproval(approval.id) ?? approval, refused ? '未发送回复，委派未能启动' : '未发送回复，已转去执行');
        return;
      }
      case 'reject':
      case 'cancel': {
        if (!store.resolveApproval(approval.id, 'rejected', now)) return;
        store.updateTask(task.id, { state: 'done', outcome: 'owner_rejected' }, now);
        await this.#unack(task.id);
        store.audit('approval.rejected', task.id, { kind: approval.kind }, now);
        await this.#syncCard(store.getApproval(approval.id) ?? approval);
        return;
      }
      case 'answer': {
        if (verdict.answer === null) return;
        await this.#answerClarify(approval, verdict.answer, 'card', now);
        return;
      }
      case 'revise': {
        if (verdict.answer === null) return;
        await this.#reviseReply(approval, verdict.answer, 'card', now);
        return;
      }
    }
  }

  /**
   * Supersedes a pending reply approval card with the owner's revision note
   * and schedules a fresh brain pass (producing a brand-new card & nonce, R4).
   */
  async #reviseReply(approval: ApprovalRecord, note: string, via: 'card' | 'quote', now: number): Promise<void> {
    const { store } = this.#d;
    const task = store.getTask(approval.taskId);
    const payload = approval.payload as ReplyPayload | null;
    if (task === null || payload === null || approval.kind !== 'reply' || approval.status !== 'pending') return;
    if (isPaused(store)) {
      store.audit('card.rejected', task.id, { reason: 'paused' }, now);
      if (via === 'quote') await this.#notify('修改意见未生效', [{ text: 'Jarvis 当前已暂停，请恢复后再修改或重新处理。' }], 'warning');
      return;
    }
    if (this.#replyHashOf(task, payload) !== approval.hash) {
      store.audit('card.rejected', task.id, { reason: 'payload_mismatch' }, now);
      if (via === 'quote') await this.#notify('修改意见未生效', [{ text: '原审批卡片内容已失效，无法按意见重拟。' }], 'warning');
      return;
    }
    if (now >= approval.expiresAt) {
      await this.#actedLate(approval, { question: reviseQuestion, answer: note }, now);
      const relook = store.getApproval(approval.id)?.relook ?? null;
      if (via === 'quote' && (relook === null || relook === 'dropped')) await this.#notify('修改意见未生效', [{ text: '这张回复审批卡片已过期，请直接处理或重新发起。' }], 'warning');
      return;
    }
    if (looksLikeCredential(note)) {
      store.audit('reply.revision_secret_refused', task.id, { via }, now);
      await this.#notify('修改意见没有收下 · 疑似凭据', [
        { text: '你写的修改意见像是密钥或令牌，Jarvis 没有收下，也没有交给模型。凭据请你直接私下发给对方。' },
        { text: '原来的回复审批卡片仍然有效，可以换个说法再改，或直接同意/不发送。' },
      ], 'warning');
      return;
    }
    if (!store.resolveApproval(approval.id, 'superseded', now)) return;
    store.updateTask(task.id, { state: 'open' }, now);
    this.#noteOwner(task, { question: reviseQuestion, answer: note }, now);
    store.audit('reply.revised', task.id, { via }, now);
    await this.#syncCard(store.getApproval(approval.id) ?? approval, '已收到你的修改意见，正在重拟');
    this.#runner.request(task.conversationId);
  }

  /**
   * Records the owner's answer to a pending question, however it came (card,
   * quote-reply in the bot chat, thumbs-up), after checking the question's hash.
   */
  async #answerClarify(approval: ApprovalRecord, answer: string, via: 'card' | 'quote' | 'reaction', now: number): Promise<void> {
    const { store } = this.#d;
    const task = store.getTask(approval.taskId);
    const payload = approval.payload as ClarifyPayload | null;
    if (task === null || payload === null || approval.kind !== 'clarify' || approval.status !== 'pending') return;
    if (clarifyHash({ taskId: task.id, question: payload.question, ...(payload.options === undefined ? {} : { options: payload.options }) }) !== approval.hash) {
      store.audit('card.rejected', task.id, { reason: 'payload_mismatch' }, now);
      return;
    }
    if (now >= approval.expiresAt) {
      await this.#actedLate(approval, { question: payload.question, answer }, now);
      return;
    }
    if (looksLikeCredential(answer)) {
      // Credentials never go into the store or the model: the question stays open for another answer.
      store.audit('clarify.secret_refused', task.id, { via }, now);
      await this.#notify('补充没有收下 · 疑似凭据', [
        { text: '你补充的内容像是密钥或令牌，Jarvis 没有收下，也没有交给模型。凭据请你直接私下发给对方。' },
        { text: '原来的问题仍然有效，可以换个说法再补充（例如「我直接发给他」），或选择卡片上的选项。' },
      ], 'warning');
      return;
    }
    if (!store.resolveApproval(approval.id, 'approved', now)) return;
    store.updateTask(task.id, { state: 'open' }, now);
    this.#noteOwner(task, { question: payload.question, answer }, now);
    this.#answeredSinceDeclined(task);
    store.updateTask(rootId(task), { clarifyRounds: this.#rootOf(task).clarifyRounds + 1 }, now);
    store.audit('clarify.answered', task.id, { answer, via }, now);
    await this.#syncCard(store.getApproval(approval.id) ?? approval);
    this.#runner.request(task.conversationId);
  }

  /**
   * The owner's thumbs-up on a question card that offered options picks the
   * first one. It never approves anything sent in the owner's name.
   */
  async #handleReaction(reaction: { eventId: string; messageId: string; operatorId: string; emoji: string }): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    if (!store.claimEvent(reaction.eventId, now)) return;
    if (reaction.operatorId !== config.owner.id) return;
    const approval = store.approvalByCard(reaction.messageId);
    const first = (approval?.payload as ClarifyPayload | null | undefined)?.options?.[0];
    if (reaction.emoji === 'THUMBSUP' && approval !== null && approval.kind === 'clarify' && first !== undefined) {
      await this.#answerClarify(approval, first, 'reaction', now);
    }
    this.#ownerSeen(now, now);
  }

  /** Conversations the owner allowed this task to read that are still watched, with their current names. */
  #readable(originId: string): { id: string; name: string }[] {
    const saved = this.#d.store.getSetting(`${readGrantKey}${originId}`);
    if (saved === null || saved === '') return [];
    return (JSON.parse(saved) as string[]).flatMap((id) => {
      const watched = this.#d.config.conversations.get(id);
      return watched === undefined ? [] : [{ id, name: this.#label(id) }];
    });
  }

  /**
   * Whether a round (by its origin) saw what the other side may not know: a
   * mark, or any conversation the owner let it read. By the record of that:
   * what was read stays known once the conversation is no longer watched.
   */
  #sawPrivate(originId: string): boolean {
    const { store } = this.#d;
    return store.getSetting(`${privateUseKey}${originId}`) !== null || (store.getSetting(`${readGrantKey}${originId}`) ?? '') !== '';
  }

  /** The owner's answer on a read card: grants exactly the bound conversation to this task, then the task thinks again. */
  async #decideRead(approval: ApprovalRecord, approved: boolean, now: number): Promise<void> {
    const { store } = this.#d;
    const payload = approval.payload as ReadPayload | null;
    const task = store.getTask(approval.taskId);
    if (payload === null || task === null) return;
    if (readHash({ taskId: task.id, conversationId: payload.conversationId }) !== approval.hash) {
      store.audit('card.rejected', task.id, { reason: 'payload_mismatch' }, now);
      return;
    }
    if (!store.resolveApproval(approval.id, approved ? 'approved' : 'rejected', now)) return;
    if (approved) {
      const key = `${readGrantKey}${rootId(task)}`;
      const saved = store.getSetting(key);
      const ids = saved === null || saved === '' ? [] : JSON.parse(saved) as string[];
      if (!ids.includes(payload.conversationId)) store.setSetting(key, JSON.stringify([...ids, payload.conversationId]));
      store.updateTask(task.id, { state: 'open' }, now);
      store.audit('read.granted', task.id, { conversation: payload.conversationId }, now);
    } else {
      store.updateTask(task.id, { state: 'open' }, now);
      this.#noteOwner(task, { question: `可以读取「${payload.conversationName}」吗？`, answer: '不允许读取这个会话。' }, now);
      store.audit('read.refused', task.id, { conversation: payload.conversationId }, now);
    }
    await this.#syncCard(store.getApproval(approval.id) ?? approval);
    this.#runner.request(task.conversationId);
  }

  /** Executes exactly the approved call through the hub, or records the refusal (R4). */
  async #decideAction(approval: ApprovalRecord, approved: boolean, now: number): Promise<void> {
    const { store } = this.#d;
    const payload = approval.payload as ActionPayload | null;
    const task = store.getTask(approval.taskId);
    if (payload === null || task === null) return;
    if (actionHash({ taskId: task.id, capability: payload.capability, args: payload.args }) !== approval.hash) {
      store.audit('card.rejected', task.id, { reason: 'payload_mismatch' }, now);
      return;
    }
    if (!store.resolveApproval(approval.id, approved ? 'approved' : 'rejected', now)) return;
    store.audit(approved ? 'approval.approved' : 'approval.rejected', task.id, { kind: 'action', capability: payload.capability }, now);
    if (!approved) {
      const update = toolUpdateArgs(payload);
      // The owner said no to this version: not offered again (a newer one is).
      if (update !== null) store.setSetting(`${toolSkippedKey}${update.tool}`, update.to);
      await this.#syncCard(store.getApproval(approval.id) ?? approval);
      this.#actionDecided(approval, `[主人拒绝] ${payload.description}`);
      return;
    }
    const result = await this.#d.hub.executeApproved(
      { taskId: task.id, conversationId: task.conversationId, caller: 'kernel', signal: this.#abort.signal },
      payload.capability,
      payload.args,
    );
    const outcome = result.status === 'ok'
      ? `已执行：${[...JSON.stringify(result.data ?? null)].slice(0, 300).join('')}`
      // No automatic retry (R6): the owner checks and decides.
      : `执行失败（${result.reason}），Jarvis 不会自动重试，请到目标系统确认`;
    await this.#syncCard(store.getApproval(approval.id) ?? approval, outcome);
    if (result.status === 'ok' && (payload.capability === 'forge.draft_change.create' || payload.capability === 'github.draft_pr.create')) {
      const changeId = (payload.args as { change_id?: unknown } | null)?.change_id;
      const change = typeof changeId === 'string' ? store.getChange(changeId) : null;
      const repo = (change?.payload as { repo?: unknown } | undefined)?.repo;
      if (typeof repo === 'string') this.#followPull(task, repo, result.data);
      await this.#onWorkflowDraftApproved(task, result.data);
    }
    this.#actionDecided(approval, `[已批准操作] ${payload.description}：${outcome}`);
  }

  // -- delivery --------------------------------------------------------------

  async #deliver(task: TaskRecord, approval: ApprovalRecord | null, payload: ReplyPayload): Promise<string> {
    const { store, channel, config } = this.#d;
    if (approval === null) {
      // Last check before an unapproved send: has the owner stepped in?
      const since = this.#d.now() - config.ownerActiveWindowMs;
      const latest = await channel.history({ conversationId: task.conversationId, sinceMs: since, signal: this.#abort.signal });
      if (latest.some((message) => message.senderId === config.owner.id)) {
        store.audit('reply.owner_active', task.id, {}, this.#d.now());
        const requests = store.taskMessages(task.id);
        await this.#requestApproval(task, 'reply', this.#replyHashOf(task, payload), payload, this.#labelFor(task, requests));
        return '主人已介入，转为审批';
      }
    }
    const target = this.#replyTarget(task, payload);
    // The files go out exactly as approved: each re-read and checked against its hash first (R4), or nothing goes out.
    const files: { file: ReplyAttachment; data: Buffer }[] = [];
    for (const file of payload.attachments ?? []) {
      const data = this.#d.attachments?.read(file.sha256) ?? null;
      if (data === null || file.verdict === 'secret' || this.#d.channel.sendFile === undefined) {
        const now = this.#d.now();
        store.updateTask(task.id, { state: 'failed', outcome: 'attachment_changed' }, now);
        store.audit('reply.attachment_mismatch', task.id, { sha256: file.sha256 }, now);
        await this.#notify(`附件已变化，回复没有发出 · ${this.#label(target)}`, [
          { label: '附件', text: file.name },
          { text: data === null ? '存档里的文件已不在或内容变了，和审批时的不一致。Jarvis 没有发出这条回复，请亲自处理。' : '这个附件不能发出，Jarvis 没有发出这条回复，请亲自处理。' },
        ], 'danger');
        return '附件已变化，没有发送';
      }
      files.push({ file, data });
    }
    if (isPaused(store)) {
      const now = this.#d.now();
      store.updateTask(task.id, { state: 'done', outcome: 'cancelled_by_pause' }, now);
      store.audit('reply.paused', task.id, {}, now);
      await this.#unack(task.id);
      return 'Jarvis 已暂停，未发送';
    }
    const outboxId = this.#d.newId();
    store.insertOutbox({
      id: outboxId,
      taskId: task.id,
      approvalId: approval?.id ?? null,
      conversationId: target,
      idempotencyKey: outboxId,
      createdAt: this.#d.now(),
    });
    try {
      const sent = await channel.reply({
        conversationId: target,
        text: payload.draft,
        ...(payload.replyToMessageId === null ? {} : { replyToMessageId: payload.replyToMessageId }),
        ...(payload.inThread === true ? { inThread: true } : {}),
        ...(payload.mentions === undefined || payload.mentions.length === 0 ? {} : { mentions: payload.mentions.map((mention) => mention.id) }),
        idempotencyKey: outboxId,
        signal: this.#abort.signal,
      });
      const now = this.#d.now();
      store.finishOutbox(outboxId, 'sent', sent.messageId, now);
      // In the topic: a group's, or the one the reply went into; a private chat gets plain replies under the text.
      const inTopic = payload.inThread === true || config.conversations.get(target)?.kind === 'group';
      const filesSent = await this.#sendReplyFiles(task, target, sent.messageId, inTopic, outboxId, files);
      // The asks it answered are answered now that it is out; a promise of a later answer answers nothing yet.
      if (payload.deferMinutes === undefined) {
        for (const askId of payload.askIds ?? []) {
          if (store.closeAsk(askId, 'answered', now, outboxId)) store.audit('ask.closed', task.id, { ask: askId, status: 'answered' }, now);
        }
      }
      store.updateTask(task.id, { state: 'done', outcome: 'replied' }, now);
      await this.#unack(task.id);
      if (task.ticketId !== null) {
        // A promise of a later answer is owed until a real reply goes out on the ticket.
        store.setSetting(`ticket.owed.${task.ticketId}`, payload.deferMinutes === undefined ? '' : JSON.stringify({
          dueAt: now + payload.deferMinutes * 60_000,
          request: preview(store.taskMessages(task.id)),
          reminded: false,
        }));
      }
      if (task.ticketId !== null && store.getSetting(`ticket.close_after.${task.ticketId}`) === task.id) {
        store.setSetting(`ticket.close_after.${task.ticketId}`, '');
        // Something of the matter still under way (an assistant, a question, another draft) finishes it instead.
        if (store.ticketBusy(task.ticketId)) store.audit('ticket.done_refused', task.id, { ticket: task.ticketId, status: 'progress' }, now);
        else this.#endTicket(task.ticketId, 'done');
      }
      await this.#replaceDrafts(task, payload);
      store.audit('reply.sent', task.id, { approved: approval !== null, length: [...payload.draft].length, ...(files.length === 0 ? {} : { files: filesSent }) }, now);
      // The reply said it would be done: hand it on now, so the promise is kept.
      const watched = config.conversations.get(task.conversationId);
      if (payload.then !== undefined && watched !== undefined) {
        const then = payload.then;
        // The card said what is done after sending: the owner's yes to it is their latest word.
        if (approval !== null) this.#answeredSinceDeclined(task);
        await this.#delegate(task, watched, this.#labelFor(task, store.taskMessages(task.id)), {
          kind: 'delegate', worker: then.worker, mode: then.mode, brief: then.brief, repo: then.repo, summary: payload.summary,
          ...(then.session === undefined ? {} : { session: then.session }),
        });
      }
      return '已发送';
    } catch (error) {
      const now = this.#d.now();
      const rejected = error instanceof DeliveryRejectedError;
      store.finishOutbox(outboxId, rejected ? 'failed' : 'uncertain', null, now);
      store.updateTask(task.id, rejected ? { state: 'failed', outcome: 'send_failed' } : { state: 'uncertain', outcome: 'send_uncertain' }, now);
      store.audit(rejected ? 'reply.failed' : 'reply.uncertain', task.id, { error: String(error) }, now);
      this.#d.log.error('reply.delivery', redact({ taskId: task.id, rejected, error: String(error) }) as Record<string, unknown>);
      await this.#notify(rejected ? '回复发送失败' : '回复结果不明', [
        { text: rejected
          ? `回复未能发送（${this.#label(target)}），请亲自处理。`
          : `无法确认回复是否已送达（${this.#label(target)}）。请到会话中确认，Jarvis 不会自动重发。` },
      ], 'danger');
      return rejected ? '发送失败' : '结果不明，请到会话确认';
    }
  }

  /**
   * After the text is out: each file under it, in its topic or thread, with its
   * own idempotency key. A refused file did not go out; one whose fate is
   * unknown is not sent again (R6). The owner hears about either. Returns how
   * many went out.
   */
  async #sendReplyFiles(task: TaskRecord, target: string, afterMessageId: string, inThread: boolean, outboxId: string, files: readonly { file: ReplyAttachment; data: Buffer }[]): Promise<number> {
    const { store, channel } = this.#d;
    const sendFile = channel.sendFile?.bind(channel);
    if (files.length === 0 || sendFile === undefined) return 0;
    const refused: string[] = [];
    const unknown: string[] = [];
    let sent = 0;
    for (const [index, { file, data }] of files.entries()) {
      try {
        await sendFile({ conversationId: target, afterMessageId, inThread, name: file.name, data, idempotencyKey: `${outboxId}-f${index + 1}`, signal: this.#abort.signal });
        sent += 1;
      } catch (error) {
        const rejected = error instanceof DeliveryRejectedError;
        (rejected ? refused : unknown).push(file.name);
        this.#d.log.error('reply.file_delivery', redact({ taskId: task.id, rejected, error: String(error) }) as Record<string, unknown>);
      }
    }
    if (refused.length + unknown.length > 0) {
      store.audit('reply.files_failed', task.id, { refused: refused.length, unknown: unknown.length }, this.#d.now());
      await this.#notify(`附件没有全部发出 · ${this.#label(target)}`, [
        { text: '回复正文已发出。' },
        ...(refused.length === 0 ? [] : [{ label: '没有发出', text: `${refused.join('、')}\n平台拒收（例如超过飞书单个文件 30 MB 的上限），请亲自补发。` }]),
        ...(unknown.length === 0 ? [] : [{ label: '结果不明', text: `${unknown.join('、')}\n无法确认是否已送达，请到会话中确认，Jarvis 不会自动重发。` }]),
      ], 'danger');
    }
    return sent;
  }

  // -- cards & notices -------------------------------------------------------

  #watchedEntries(excludeId?: string): NamedConversation[] {
    return [...this.#d.config.conversations.entries()]
      .filter(([id]) => id !== excludeId)
      .map(([id, conversation]) => ({
        id,
        name: conversation.name,
        kind: conversation.kind,
        platform: conversation.platform ?? 'lark',
      }));
  }

  #label(conversationId: string): string {
    if (conversationId === this.#d.store.getSetting(ownerChatKey)) return '你的请求';
    const conversation = this.#d.config.conversations.get(conversationId);
    if (conversation === undefined) return '未知会话';
    if (conversation.platform === 'slack') return formatConversationName(conversation.name, 'slack');
    const lower = conversation.name.toLocaleLowerCase();
    const sharedWithOtherPlatform = [...this.#d.config.conversations.entries()].some(
      ([id, other]) => id !== conversationId && (other.platform ?? 'lark') !== 'lark' && other.name.toLocaleLowerCase() === lower,
    );
    return sharedWithOtherPlatform ? formatConversationName(conversation.name, 'lark') : conversation.name;
  }

  /** `target`: where a reply goes when it is not the task's own conversation (owner-requested messages). */
  #labelFor(task: TaskRecord, requests: readonly Message[], target?: string): ConversationLabel {
    if (task.conversationId === this.#d.store.getSetting(ownerChatKey)) {
      return { name: target === undefined ? '你的请求' : this.#label(target), requester: '你', requestPreview: preview(requests) };
    }
    const names = [...new Set(requests.map((message) => message.senderName ?? '未知成员'))];
    // A group may have several matters going at once: say which one.
    const matter = this.#d.config.conversations.get(task.conversationId)?.kind === 'group' && task.ticketId !== null
      ? this.#d.store.getTicket(task.ticketId)?.title
      : undefined;
    return {
      name: this.#label(task.conversationId),
      requester: names.length === 0 ? '对方' : names.slice(0, 3).join('、'),
      requestPreview: preview(requests),
      ...(matter === undefined ? {} : { matter }),
    };
  }

  /** The approval hash of a reply payload: everything that decides what goes out, where, and to whom. */
  #replyHashOf(task: TaskRecord, payload: ReplyPayload): string {
    return replyHash({
      taskId: task.id,
      conversationId: this.#replyTarget(task, payload),
      draft: payload.draft,
      replyToMessageId: payload.replyToMessageId,
      inThread: payload.inThread === true,
      ...(payload.then === undefined ? {} : { then: payload.then }),
      ...(payload.askIds === undefined ? {} : { askIds: payload.askIds }),
      ...(payload.mentions === undefined ? {} : { mentions: payload.mentions.map((mention) => mention.id) }),
      ...(payload.attachments === undefined ? {} : { attachments: payload.attachments }),
    });
  }

  /** The conversation a reply payload is bound to. */
  #replyTarget(task: TaskRecord, payload: ReplyPayload): string {
    return payload.conversationId ?? task.conversationId;
  }

  /**
   * How the owner writes in this conversation and what they made of earlier
   * drafts here. Texts never cross conversations; only reason counts do.
   */
  #voiceInput(conversationId: string): { voice?: OwnerVoice } {
    const { store, config } = this.#d;
    const clip = (value: string, max: number) => {
      const chars = [...value.replace(/\s+/gu, ' ').trim()];
      return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
    };
    const samples: string[] = [];
    for (const message of store.ownerMessages(conversationId, config.owner.id, 40)) {
      if (samples.length >= 8) break;
      const raw = message.text ?? '';
      // Sent by Jarvis though not in the outbox (another install, an earlier database): it carries the mark.
      if (raw.includes(config.replyMark) || looksLikeCredential(raw)) continue;
      const own = clip(splitQuote(raw).own, 200);
      if ([...own].length < 4 || /^(?:\[[^\]]*\]\s*)+$/u.test(own) || samples.includes(own)) continue;
      samples.push(own);
    }
    const decided = (['approved', 'rejected'] as const)
      .flatMap((status) => store.decidedReplies(conversationId, status, 4).map((approval) => ({ approval, status })))
      .sort((a, b) => (a.approval.decidedAt ?? 0) - (b.approval.decidedAt ?? 0));
    const drafts = decided.map(({ approval, status }) => ({
      verdict: status,
      ...(approval.feedback === null ? {} : { reason: feedbackLabel(approval.feedback) }),
      draft: clip((approval.payload as ReplyPayload).draft.replaceAll(config.replyMark, ''), 200),
    }));
    const rejected = store.feedbackCounts(this.#d.now() - 30 * 24 * 60 * 60_000).map((entry) => ({ reason: feedbackLabel(entry.code), count: entry.count }));
    return samples.length + drafts.length + rejected.length === 0 ? {} : { voice: { samples: samples.reverse(), drafts, rejected } };
  }

  /** An approval's card as first sent, built again from what is stored. */
  #approvalCard(approval: ApprovalRecord): OwnerCard {
    const { store } = this.#d;
    const task = store.getTask(approval.taskId);
    const label = task === null
      ? { name: '未知会话', requester: '对方', requestPreview: '（已过保留期）' }
      : this.#labelFor(task, store.taskMessages(task.id), approval.kind === 'reply' ? (approval.payload as ReplyPayload | null)?.conversationId : undefined);
    return approval.payload === null
      ? buildNoticeCard(label.name, [{ text: '（内容已过保留期）' }])
      : approval.kind === 'reply'
        ? buildReplyApprovalCard(approval, approval.payload as ReplyPayload, label)
        : approval.kind === 'clarify'
          ? buildClarifyCard(approval, approval.payload as ClarifyPayload, label)
          : approval.kind === 'read'
            ? buildReadCard(approval, approval.payload as ReadPayload, label)
            : approval.kind === 'workflow'
              ? this.#workflowCardForApproval(approval)
              : buildActionApprovalCard(approval, approval.payload as ActionPayload, label);
  }

  async #syncCard(approval: ApprovalRecord, detail?: string): Promise<void> {
    const { store } = this.#d;
    if (approval.status === 'pending' || approval.cardMessageId === null) return;
    const resolved = withRelook(buildResolvedCard(this.#approvalCard(approval), approval.status as Exclude<ApprovalStatus, 'pending'>, detail), approval);
    // A draft for a colleague that the owner turned down: one tap says why, for later drafts.
    const asksWhy = approval.kind === 'reply' && approval.status === 'rejected'
      && approval.payload !== null && (approval.payload as ReplyPayload).conversationId === undefined;
    try {
      await this.#d.channel.updateOwnerCard({
        messageId: approval.cardMessageId,
        card: asksWhy ? withFeedback(resolved, approval) : resolved,
        signal: this.#abort.signal,
      });
      store.markApprovalSynced(approval.id);
    } catch (error) {
      // A card that can never be edited again (too old, or left on the platform the controls moved from) is let go.
      if (error instanceof OwnerCardExpiredError) store.markApprovalSynced(approval.id);
      this.#d.log.warn('approval.card_update_failed', { approvalId: approval.id, error: String(error) });
    }
  }

  /**
   * An unaddressed group message from a person that mentions a topic's keyword
   * or repo waits in the inbox for the next digest; it wakes nothing.
   */
  #hold(message: Message): void {
    const { store, config } = this.#d;
    if (message.senderIsBot || message.senderId === config.owner.id || message.recalled) return;
    const digest = (config.digestIntervalMs ?? 0) > 0;
    const topicRules = store.rules().filter((rule) => rule.trigger.kind === 'topic');
    if (!digest && topicRules.length === 0) return;
    const text = (message.text ?? '').toLocaleLowerCase();
    if (text.length === 0) return;
    const topic = store.topics().find((candidate) => [...candidate.keywords, ...candidate.repos]
      .some((word) => word.trim().length > 0 && text.includes(word.toLocaleLowerCase())));
    if (topic === undefined) return;
    if (digest) store.addToInbox(message.id, topic.id, this.#d.now());
    for (const rule of topicRules) {
      if (rule.trigger.kind === 'topic' && rule.trigger.topic === topic.name) {
        this.#fireRule(rule.id, `主题「${topic.name}」· ${this.#label(message.conversationId)} · ${message.senderName ?? '某人'}：${message.text ?? ''}`);
      }
    }
  }

  /** One report card per interval with what the inbox held, grouped by topic. */
  async #digest(now: number): Promise<void> {
    const { store, config } = this.#d;
    const interval = config.digestIntervalMs ?? 0;
    if (interval <= 0) return;
    const last = store.getSetting('digest.last');
    if (last === null) {
      store.setSetting('digest.last', String(now));
      return;
    }
    if (now - Number(last) < interval) return;
    const held = store.undigestedInbox();
    store.setSetting('digest.last', String(now));
    if (held.length === 0) return;
    const names = new Map(store.topics().map((topic) => [topic.id, topic.name]));
    const sections: { label: string; text: string }[] = [];
    for (const [topicId, name] of names) {
      const items = held.filter((item) => item.topicId === topicId);
      if (items.length === 0) continue;
      const lines: string[] = [];
      const perConversation = new Map<string, number>();
      for (const { message } of items) {
        const seen = (perConversation.get(message.conversationId) ?? 0) + 1;
        perConversation.set(message.conversationId, seen);
        if (seen > 5) continue;
        const text = [...(message.text ?? '').replace(/\s+/gu, ' ').trim()];
        lines.push(`${this.#label(message.conversationId)} · ${message.senderName ?? '成员'}：${text.slice(0, 60).join('')}${text.length > 60 ? '…' : ''}`);
      }
      for (const [conversationId, count] of perConversation) {
        if (count > 5) lines.push(`${this.#label(conversationId)} 另有 ${count - 5} 条`);
      }
      sections.push({ label: name, text: lines.join('\n') });
    }
    await this.#notify(`收件箱摘要 · ${held.length} 条`, sections);
    store.markDigested(held.map((item) => item.messageId), now);
    store.audit('digest.sent', null, { messages: held.length }, now);
  }

  /** Promised later answers that came due with nothing sent since: one report per promise. */
  async #remindOwedAnswers(now: number): Promise<void> {
    const { store } = this.#d;
    for (const ticket of store.openTickets()) {
      const saved = store.getSetting(`ticket.owed.${ticket.id}`);
      if (saved === null || saved === '') continue;
      const owed = JSON.parse(saved) as { dueAt: number; request: string; reminded: boolean };
      if (owed.reminded || owed.dueAt > now) continue;
      store.setSetting(`ticket.owed.${ticket.id}`, JSON.stringify({ ...owed, reminded: true }));
      const chat = conversationOfKey(ticket.basis.thread) ?? '';
      await this.#reportOnTicket(ticket.id, `答应稍后回复 · ${this.#label(chat)}`, [
        { label: '对方的请求', text: owed.request },
        { text: '当时答应了对方稍后回复，现在到时间了，还没有给出答复。可以在私聊里让 Jarvis 跟进，或亲自回复。' },
      ]);
    }
  }

  /** «Got it» on a request (as the owner for colleagues, or as the bot in the owner chat). Best effort: a failure only logs. */
  async #ack(taskId: string, messageId: string, asBot = false): Promise<void> {
    const task = this.#d.store.getTask(taskId);
    const isSlack = asBot
      ? this.#d.config.controlPlatform === 'slack'
      : (task !== null && this.#d.config.conversations.get(task.conversationId)?.platform === 'slack')
        || /^[CDG][A-Z0-9]{2,20}\/\d+\.\d+$/u.test(messageId);
    const emoji = isSlack ? (this.#d.config.slackAckEmoji ?? this.#d.config.ackEmoji) : this.#d.config.ackEmoji;
    if (emoji === undefined || emoji === '') return;
    try {
      const { reactionId } = await this.#d.channel.addReaction({ messageId, emoji, ...(asBot ? { asBot: true } : {}), signal: this.#abort.signal });
      this.#d.store.setSetting(`ack.${taskId}`, JSON.stringify({ messageId, reactionId, ...(asBot ? { asBot: true } : {}) }));
    } catch (error) {
      this.#d.log.warn('ack.add_failed', { error: String(error) });
    }
  }

  /** Takes the «got it» back once the request was answered or needs nothing more, by any part of its round. */
  async #unack(taskId: string): Promise<void> {
    const { store } = this.#d;
    const family = store.taskFamily(taskId);
    if (family.some((part) => part.id !== taskId && unfinished(part))) return;
    const key = `ack.${family.find((part) => part.id === taskId)?.originId ?? taskId}`;
    const saved = store.getSetting(key);
    if (saved === null || saved === '') return;
    store.setSetting(key, '');
    try {
      const { messageId, reactionId, asBot } = JSON.parse(saved) as { messageId: string; reactionId: string; asBot?: boolean };
      await this.#d.channel.removeReaction({ messageId, reactionId, ...(asBot === true ? { asBot: true } : {}), signal: this.#abort.signal });
    } catch (error) {
      this.#d.log.warn('ack.remove_failed', { error: String(error) });
    }
  }

  #learnedInput(): { learned?: PlaybookNote[] } {
    try {
      const notes = this.#d.learnedPlaybook?.notes() ?? [];
      return notes.length === 0 ? {} : { learned: notes };
    } catch (error) {
      this.#d.log.warn('playbook.learned_unreadable', { error: String(error instanceof Error ? error.message : error) });
      return {};
    }
  }

  #playbookProposals(): PlaybookProposals {
    const saved = this.#d.store.getSetting(playbookProposalsKey);
    if (saved === null || saved === '') return { messageId: null, nonce: '', items: [] };
    return JSON.parse(saved) as PlaybookProposals;
  }

  #playbookCard(proposals: PlaybookProposals, notes: readonly PlaybookNote[]): OwnerCard {
    return {
      title: `手册提议 · ${proposals.items.length} 条`,
      tone: 'info',
      sections: [
        { label: '提议', text: proposals.items.map((item, index) => `${index + 1}. ${describePlaybookEdit(item.edit, notes)}\n　来自：${item.source}`).join('\n') },
        { text: '这些是 Jarvis 从同事会话、助手报告或图片里整理的「去哪查什么」。采纳后写进学习手册（playbook.learned.md），之后每轮都会参考，请确认内容无误。只想要其中几条：全部采纳后，在私聊里说「删掉手册 n…」。' },
      ],
      buttons: [
        { label: '全部采纳', style: 'primary', value: { verb: 'approve', nonce: proposals.nonce } },
        { label: '全部丢弃', style: 'default', value: { verb: 'reject', nonce: proposals.nonce } },
      ],
    };
  }

  /**
   * Queues learned-playbook edits for the owner's approval on one card, which
   * grows as more come (with a fresh nonce, so a click on an older version
   * binds to nothing). Returns how many were queued.
   */
  async #proposePlaybook(taskId: string, edits: readonly PlaybookEdit[], source: string): Promise<number> {
    const { store } = this.#d;
    const learned = this.#d.learnedPlaybook;
    if (learned === undefined) return 0;
    let notes: PlaybookNote[];
    try {
      notes = learned.notes();
    } catch (error) {
      this.#d.log.warn('playbook.learned_unreadable', { error: String(error instanceof Error ? error.message : error) });
      return 0;
    }
    const proposals = this.#playbookProposals();
    const same = (a: PlaybookEdit, b: PlaybookEdit) => a.id === b.id && a.text === b.text;
    const fresh = checkPlaybookEdits(edits, notes).edits
      .filter((edit) => !proposals.items.some((item) => same(item.edit, edit)))
      .slice(0, Math.max(0, playbookLimits.maxPending - proposals.items.length));
    if (fresh.length === 0) return 0;
    const sourceLabel = [...source].slice(0, 60).join('');
    const next: PlaybookProposals = { ...proposals, nonce: this.#d.newId(), items: [...proposals.items, ...fresh.map((edit) => ({ edit, source: sourceLabel }))] };
    const card = this.#playbookCard(next, notes);
    try {
      if (next.messageId === null) throw new Error('no card yet');
      await this.#d.channel.updateOwnerCard({ messageId: next.messageId, card, signal: this.#abort.signal });
    } catch {
      try {
        const sent = await this.#d.channel.sendOwnerCard({ card, idempotencyKey: next.nonce, signal: this.#abort.signal });
        next.messageId = sent.messageId;
      } catch (error) {
        this.#d.log.error('playbook.card_failed', { error: String(error) });
        return 0;
      }
    }
    store.setSetting(playbookProposalsKey, JSON.stringify(next));
    store.audit('playbook.proposed', taskId, { count: fresh.length }, this.#d.now());
    return fresh.length;
  }

  /** The owner's answer on the playbook card: only the owner, only with the card's current nonce (R2). */
  async #handlePlaybookCard(action: CardAction, proposals: PlaybookProposals): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const verb = action.value.verb;
    if (action.operatorId !== config.owner.id || action.value.nonce !== proposals.nonce || (verb !== 'approve' && verb !== 'reject')) {
      store.audit('card.rejected', null, { reason: action.operatorId !== config.owner.id ? 'not_owner' : 'binding_mismatch', card: 'playbook' }, now);
      return;
    }
    store.setSetting(playbookProposalsKey, '');
    const learned = this.#d.learnedPlaybook;
    let notes: PlaybookNote[] = [];
    let footnote = '已丢弃';
    let tone: OwnerCard['tone'] = 'neutral';
    if (verb === 'approve' && learned !== undefined) {
      try {
        notes = learned.notes();
        // The file may have changed since the card went out: check again against it.
        const checked = checkPlaybookEdits(proposals.items.map((item) => item.edit), notes);
        if (checked.edits.length > 0) await learned.apply(checked.edits);
        store.audit('playbook.edited', null, { count: checked.edits.length, via: 'owner_card' }, now);
        footnote = `已采纳 ${checked.edits.length} 条${checked.refused.length === 0 ? '' : `；没有采用：${checked.refused.join('；')}`}`;
        tone = 'success';
      } catch (error) {
        this.#d.log.error('playbook.write_failed', { error: String(error instanceof Error ? error.message : error) });
        footnote = '没有写入：学习手册文件读写失败';
        tone = 'danger';
      }
    } else {
      store.audit('playbook.discarded', null, { count: proposals.items.length }, now);
    }
    try {
      await this.#d.channel.updateOwnerCard({ messageId: action.cardMessageId, card: { ...this.#playbookCard(proposals, notes), buttons: [], tone, footnote }, signal: this.#abort.signal });
    } catch (error) {
      this.#d.log.error('playbook.card_update_failed', { error: String(error) });
    }
  }

  #playbookInput(): { playbook?: string } {
    try {
      const text = this.#d.playbook?.() ?? null;
      return text === null || text.trim() === '' ? {} : { playbook: text };
    } catch (error) {
      this.#d.log.warn('playbook.unreadable', { error: String(error instanceof Error ? error.message : error) });
      return {};
    }
  }

  /**
   * The images of the messages a round handles, for the brain to look at: in
   * order, at most three, each tied to its message's ref. One that cannot be
   * fetched is skipped (the brain still sees its [图片] placeholder).
   */
  async #imagesOf(messages: readonly Message[], refs: ReadonlyMap<string, string>): Promise<{ images?: BrainImage[] }> {
    const download = this.#d.channel.downloadImage?.bind(this.#d.channel);
    if (download === undefined) return {};
    const images: BrainImage[] = [];
    for (const message of messages) {
      const ref = refs.get(message.id);
      if (ref === undefined || message.recalled) continue;
      for (const imageKey of message.images ?? []) {
        if (images.length >= 3) return { images };
        try {
          const image = await download({ messageId: message.id, imageKey, signal: this.#abort.signal });
          images.push({ ref, ...image });
        } catch (error) {
          this.#d.log.warn('image.download_failed', { error: String(error instanceof Error ? error.message : error) });
        }
      }
    }
    return images.length === 0 ? {} : { images };
  }

  #forge(): RoutedForge | undefined {
    if (this.#d.forge !== undefined) return this.#d.forge;
    if (this.#d.github !== undefined) return new RoutedForge([githubWatchToForge(this.#d.github, this.#d.config.repos)]);
    return undefined;
  }

  #resolveAllowedRepo(input: string): string | null {
    const parsed = parseScopedRepo(input);
    const forge = this.#forge();
    if (forge !== undefined) {
      const resolved = forge.resolveRepo(input);
      if (resolved.status === 'ok') return resolved.repo;
    }
    const plainRepos = this.#d.config.repos.map((entry) => parseScopedRepo(entry).repo);
    return matchRepo(plainRepos, parsed.repo);
  }

  /** Records a condition the brain wants to wait for, if it can be checked and its target is allowed. */
  #addWait(ticketId: string, taskId: string, requested: WaitSpec): void {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const checked = normalizeWait(requested, config.repos, config.probeUrls ?? []);
    const probe = requested.kind === 'http_ok' ? this.#d.http : this.#forge();
    const reason = !checked.ok ? checked.reason : probe === undefined ? 'no_probe' : store.openWaits(ticketId).length >= 3 ? 'too_many' : null;
    if (!checked.ok || reason !== null) {
      store.audit('wait.refused', taskId, { ticket: ticketId, kind: requested.kind, reason }, now);
      return;
    }
    store.addWait({ id: this.#d.newId(), ticketId, spec: checked.spec, createdAt: now, deadlineAt: now + checked.spec.hours * 3_600_000 });
    store.audit('wait.added', taskId, { ticket: ticketId, kind: checked.spec.kind }, now);
  }

  /** Zero-token checks of open waits: each at most every `probeIntervalMs`; a met or expired wait wakes its ticket once. */
  async #checkWaits(now: number): Promise<void> {
    const { store, config } = this.#d;
    const every = config.probeIntervalMs ?? 2 * 60_000;
    const forge = this.#forge();
    for (const wait of store.openWaits()) {
      const ticket = store.getTicket(wait.ticketId);
      if (ticket === null || ticket.state !== 'open') {
        store.resolveWait(wait.id, 'cancelled', now);
        continue;
      }
      const url = wait.spec.kind === 'http_ok'
        ? wait.spec.url
        : forge?.changeUrl(wait.spec.repo, wait.spec.number, wait.spec.forgeId) ?? `https://github.com/${wait.spec.repo}/pull/${wait.spec.number}`;
      if (now >= wait.deadlineAt) {
        if (!store.resolveWait(wait.id, 'expired', now)) continue;
        store.audit('wait.expired', null, { ticket: ticket.id, kind: wait.spec.kind }, now);
        if (wait.workflowRunId !== null) {
          await this.#onWorkflowWaitResolved(wait, 'expired', `等待超时：${describeWait(wait.spec)}（等了 ${wait.spec.hours} 小时）`);
        } else {
          await this.#ticketEvent(ticket, `等待超时：${describeWait(wait.spec)}（等了 ${wait.spec.hours} 小时）`, url, false);
        }
        continue;
      }
      if (wait.checkedAt !== null && now - wait.checkedAt < every) continue;
      store.markWaitChecked(wait.id, now);
      const met = await this.#probe(wait.spec);
      if (met === null || !store.resolveWait(wait.id, 'met', now)) continue;
      store.audit('wait.met', null, { ticket: ticket.id, kind: wait.spec.kind }, now);
      if (wait.workflowRunId !== null) {
        await this.#onWorkflowWaitResolved(wait, 'met', met);
      } else {
        await this.#ticketEvent(ticket, `条件满足：${met}`, url, false);
      }
    }
  }

  /** What happened, in words, once the condition holds (or can no longer hold); null while it does not. */
  async #probe(spec: WaitSpec): Promise<string | null> {
    const signal = this.#abort.signal;
    try {
      if (spec.kind === 'http_ok') {
        const status = await this.#d.http?.status(spec.url, signal) ?? null;
        return status !== null && status >= 200 && status < 300 ? `${spec.url} 已返回 ${status}` : null;
      }
      const pull = await this.#forge()?.change(spec.repo, spec.number, signal, spec.forgeId) ?? null;
      if (pull === null) return null;
      const name = `${spec.repo}#${spec.number}`;
      if (spec.kind === 'pr_merged') {
        if (pull.state === 'merged') return `${name} 已合并`;
        return pull.state === 'closed' ? `${name} 已关闭（未合并）` : null;
      }
      if (pull.checks === 'success') return `${name} 的 CI 通过`;
      return pull.checks === 'failure' ? `${name} 的 CI 失败` : null;
    } catch (error) {
      this.#d.log.warn('wait.probe_failed', { kind: spec.kind, error: String(error) });
      return null;
    }
  }

  /**
   * Code forges as a source (M7 / CodeForge), at most once per `forgePollMs`:
   * owner notifications on allowlisted repositories, then the PRs/MRs open
   * tickets follow. Read-only; nothing is written to any forge.
   */
  async #pollForges(now: number): Promise<void> {
    const { store, config, log } = this.#d;
    const forge = this.#forge();
    const every = config.forgePollMs ?? config.githubPollMs;
    if (forge === undefined || every === undefined || every <= 0) return;
    const saved = store.getSetting('github.polled_at');
    const last = saved === null || saved === '' ? null : Number(saved);
    if (last !== null && now - last < every) return;
    store.setSetting('github.polled_at', String(now));
    const signal = this.#abort.signal;
    try {
      for (const notice of await forge.notifications(last ?? now - every, signal)) await this.#onNotice(notice, forge, now);
    } catch (error) {
      log.warn('github.notifications_failed', { error: String(error) });
    }
    const followed = new Set<string>();
    for (const ticket of store.openTickets()) {
      for (const key of store.ticketSubscriptions(ticket.id)) if (parseForgeKey(key) !== null) followed.add(key);
    }
    for (const key of [...followed].slice(0, 30)) {
      const ref = parseForgeKey(key);
      if (ref === null) continue;
      let state: ChangeState | null;
      try {
        state = await forge.change(ref.repo, ref.number, signal, ref.forgeId);
      } catch (error) {
        log.warn('github.pull_failed', { forge: ref.forgeId, error: String(error) });
        continue;
      }
      if (state === null) continue;
      const seenKey = `github.seen.${key}`;
      const before = store.getSetting(seenKey);
      store.setSetting(seenKey, JSON.stringify(state));
      // The first look is only a baseline.
      if (before === null || before === '') continue;
      const prev = JSON.parse(before) as ChangeState;
      const changes = changeEvents(prev, state);
      if (changes.length === 0) continue;
      const label = forge.labelOf(ref.forgeId);
      const text = `${label} ${ref.repo}#${ref.number}「${clipTitle(state.title)}」：${changes.join('、')}`;
      store.audit('github.changed', null, { forge: ref.forgeId, thread: key, changes }, now);
      this.#forgeRules(ref.forgeId, ref.repo, changeEventKinds(prev, state), `${text}\n${state.url}`);
      for (const ticket of store.ticketsForThread(key).filter((candidate) => candidate.state === 'open')) {
        await this.#ticketEvent(ticket, text, state.url, state.state !== 'open', label);
      }
    }
  }

  async #onNotice(notice: ForgeNotice, forge: RoutedForge, now: number): Promise<void> {
    const { store } = this.#d;
    const seen = notice.forgeId === 'github' ? `github.notice.${notice.id}` : `forge.notice.${notice.forgeId}.${notice.id}`;
    if (store.getSetting(seen) === String(notice.updatedAt)) return;
    store.setSetting(seen, String(notice.updatedAt));
    const key = forgeKey(notice.repo, notice.number, notice.forgeId);
    const label = forge.labelOf(notice.forgeId);
    const following = store.ticketsForThread(key).filter((ticket) => ticket.state === 'open');
    const text = `${label} ${notice.repo}#${notice.number}「${clipTitle(notice.title)}」：${forgeEventLabels[notice.reason]}`;
    this.#forgeRules(notice.forgeId, notice.repo, [notice.reason], `${text}\n${notice.url}`);
    if (following.length > 0) {
      for (const ticket of following) await this.#ticketEvent(ticket, text, notice.url, false, label);
      return;
    }
    const source = notice.forgeId === 'github' ? 'github' : 'forge';
    const ticket = store.createTicket({
      id: this.#d.newId(),
      title: clipTitle(notice.title),
      topicId: null,
      basis: { source, thread: key, requesterId: '', strength: 'explicit', requestedAt: notice.updatedAt },
      createdAt: now,
    });
    store.subscribe(ticket.id, key, now);
    store.audit('ticket.opened', null, { ticket: ticket.id, source, forge: notice.forgeId, reason: notice.reason }, now);
    await this.#reportOnTicket(ticket.id, `${label} · ${forgeEventLabels[notice.reason]} · ${notice.repo}#${notice.number}`, [
      { label: notice.kind === 'change' ? 'PR / MR' : 'Issue', text: notice.title },
      { text: notice.url },
    ]);
  }

  /**
   * Something happened on a code forge that a ticket follows. A ticket from a
   * watched conversation gets a new round there (background work); others are
   * reported to the owner on the ticket's card, and a forge ticket ends with
   * its PR/MR.
   */
  async #ticketEvent(ticket: TicketRecord, text: string, url: string, finished: boolean, sourceLabel = 'GitHub'): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const chat = conversationOfKey(ticket.basis.thread);
    if ((ticket.basis.source === 'lark' || ticket.basis.source === 'slack') && chat !== null && config.conversations.has(chat)) {
      const active = store.activeTasks(chat);
      const own = active.find((task) => task.ticketId === ticket.id);
      if (own !== undefined) {
        this.#addEvent(own, text, now);
      } else if (active.length === 0) {
        const task = store.createTask(this.#d.newId(), chat, now, ticket.id);
        store.updateTask(task.id, { events: [text] }, now);
        store.audit('task.created', task.id, { events: 1, ticket: ticket.id }, now);
      } else {
        await this.#reportOnTicket(ticket.id, `${sourceLabel} 更新 · ${ticket.title}`, [{ text }, { text: url }]);
        return;
      }
      store.updateTicket(ticket.id, {}, now);
      if (!isPaused(store)) this.#runner.request(chat, 'background');
      return;
    }
    store.updateTicket(ticket.id, {}, now);
    await this.#reportOnTicket(ticket.id, `${sourceLabel} 更新 · ${ticket.title}`, [{ text }, { text: url }]);
    if (finished && (ticket.basis.source === 'github' || ticket.basis.source === 'forge')) this.#endTicket(ticket.id, 'github_finished');
  }

  /**
   * Takes a finished run's delivered files into the archive and records them
   * for the task; returns a line for the report naming the files refused.
   * Names stay out of the audit (they may carry message content).
   */
  #collectFiles(taskId: string, runId: string): string {
    const { store } = this.#d;
    const archive = this.#d.attachments;
    if (archive === undefined) return '';
    let collected: ReturnType<AttachmentArchive['collect']>;
    try {
      collected = archive.collect(runId, this.#d.config.attachmentMaxBytes ?? defaultAttachmentMaxBytes);
    } catch (error) {
      store.audit('attachment.failed', taskId, { error: String(error) }, this.#d.now());
      return '\n\n（交付目录里的文件没能收下，Jarvis 出错了。）';
    }
    const now = this.#d.now();
    if (collected.accepted.length > 0) {
      store.insertAttachments(taskId, runId, collected.accepted, now, this.#d.newId);
      store.audit('attachment.collected', taskId, {
        files: collected.accepted.map((file) => ({ kind: file.kind, size: file.size, sha256: file.sha256, verdict: file.verdict })),
      }, now);
    }
    if (collected.rejected.length === 0) return '';
    store.audit('attachment.rejected', taskId, { reasons: collected.rejected.map((file) => file.reason) }, now);
    return `\n\n（交付目录里没收下的文件：${collected.rejected.map((file) => `${file.name}：${rejectionWords[file.reason]}`).join('；')}）`;
  }

  /** Delivered files go after the retention period; an archived file once no kept record uses it. */
  #purgeAttachments(cutoff: number): void {
    const { store } = this.#d;
    const archive = this.#d.attachments;
    for (const file of store.attachmentsBefore(cutoff)) {
      store.purgeAttachment(file.id, this.#d.now());
      if (archive !== undefined && !store.attachmentInUse(file.sha256)) {
        try {
          archive.remove(file.sha256);
        } catch (error) {
          this.#d.log.warn('attachment.remove_failed', { error: String(error) });
        }
      }
    }
  }

  /** A task's delivered files, as the brain sees them. */
  #filesOf(taskId: string): { files?: BrainFile[] } {
    const files = this.#d.store.taskAttachments(taskId).map((file) => ({
      label: file.label, name: file.name, kind: file.kind, size: file.size, verdict: file.verdict, summary: file.summary, preview: file.preview,
    }));
    return files.length === 0 ? {} : { files };
  }

  /** Workers keep a workdir per ticket while it is open or ended within the retention period. */
  async #pruneWorkdirs(): Promise<void> {
    const { store } = this.#d;
    const ownerWork = new Set(this.#ownerWork().map((work) => work.id));
    const isLive = (ticketId: string) => {
      if (ownerWork.has(ticketId)) return true;
      const ticket = store.getTicket(ticketId);
      if (ticket === null) return false;
      return ticket.state === 'open' || ticket.updatedAt >= this.#d.now() - this.#d.config.retentionMs;
    };
    for (const worker of this.#d.workers ?? []) {
      try {
        await worker.prune?.(isLive);
      } catch (error) {
        this.#d.log.warn('worker.prune_failed', { worker: worker.name, error: String(error) });
      }
    }
  }

  /** The board: only what waits on the owner, or one line when nothing does. */
  #buildBoard(now: number): OwnerCard {
    const { store } = this.#d;
    const clip = (text: string) => {
      const chars = [...text.replace(/\s+/gu, ' ').trim()];
      return chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : chars.join('');
    };
    const labelOf = (approval: ApprovalRecord) => {
      const task = store.getTask(approval.taskId);
      if (task === null) return '未知会话';
      const target = approval.kind === 'reply' ? (approval.payload as ReplyPayload | null)?.conversationId : undefined;
      return this.#labelFor(task, store.taskMessages(task.id), target).name;
    };
    const pending = store.pendingApprovals();
    const questions = pending.filter((approval) => approval.kind === 'clarify' || approval.kind === 'read')
      .map((approval) => `${labelOf(approval)}：${clip(approval.kind === 'read'
        ? `可以读取「${(approval.payload as ReadPayload | null)?.conversationName ?? '另一个会话'}」吗？`
        : (approval.payload as ClarifyPayload | null)?.question ?? '（问题已过保留期）')}`);
    const approvals = pending.filter((approval) => approval.kind !== 'clarify' && approval.kind !== 'read').map((approval) => {
      const text = approval.kind === 'reply'
        ? (approval.payload as ReplyPayload | null)?.draft
        : (approval.payload as ActionPayload | null)?.description;
      return `${labelOf(approval)}：${clip(text ?? '（内容已过保留期）')}`;
    });
    const uncertain = store.tasksInState('uncertain').map((task) => `${this.#label(task.conversationId)}：发送结果不明，请到会话确认`);
    const soon = store.openFollowUps().filter((followUp) => followUp.dueAt <= now + 86_400_000)
      .map((followUp) => `${formatLocalTime(followUp.dueAt, this.#timeZone)} ${clip(followUp.what ?? '')}`);
    // Unknown sends have their own line above; other stuck or failed tickets go here.
    const stuck = store.openTickets().flatMap((ticket) => {
      const report = ticketReport(store, ticket.id);
      if (report === null || (report.status !== 'failed' && report.status !== 'blocked')) return [];
      if (store.ticketTasks(ticket.id).some((task) => task.state === 'uncertain')) return [];
      return [`${clip(ticket.title)}：${report.reason}`];
    });
    // Shadow rules: what they would have done in the last day (7.3).
    const shadowed = store.ruleRuns(now - 86_400_000).filter((run) => run.state === 'shadow').slice(-5).map((run) => {
      const rule = store.getRule(run.ruleId);
      return `「${clip(rule?.text ?? '')}」${run.summary ?? ''}`;
    });
    const groups: [string, string[]][] = [['待你回答', questions], ['待你审批', approvals], ['结果不明', uncertain], ['受阻', stuck], ['24 小时内的提醒', soon], ['影子规则（24 小时）', shadowed]];
    const sections = groups.filter(([, items]) => items.length > 0).map(([label, items]) => ({ label: `${label}（${items.length}）`, text: items.join('\n') }));
    return {
      title: 'Jarvis 看板',
      tone: sections.length === 0 ? 'success' : 'warning',
      sections: sections.length === 0 ? [{ text: '一切正常，没有需要你处理的事。' }] : sections,
      buttons: [],
      footnote: '只列出需要你处理的事；在私聊里发「看板」可以重发一张。',
    };
  }

  /** Keeps the one board card current: sent once (or on request), updated only when it changed. */
  async #syncBoard(now: number): Promise<void> {
    const { store } = this.#d;
    if (isPaused(store)) return;
    const card = this.#buildBoard(now);
    const fingerprint = hashOf({ tone: card.tone, sections: card.sections });
    let existing = store.getSetting('board.card');
    try {
      if (existing !== null && existing !== '' && store.getSetting('board.request') !== '1' && store.getSetting('board.hash') !== fingerprint) {
        try {
          await this.#d.channel.updateOwnerCard({ messageId: existing, card, signal: this.#abort.signal });
          store.setSetting('board.hash', fingerprint);
          return;
        } catch (error) {
          if (!(error instanceof OwnerCardExpiredError)) throw error;
          // Too old to edit (Lark allows edits for a limited time): a fresh card replaces it, once.
          store.audit('board.renewed', null, {}, now);
          existing = null;
        }
      }
      if (existing === null || existing === '' || store.getSetting('board.request') === '1') {
        const sent = await this.#d.channel.sendOwnerCard({ card, idempotencyKey: this.#d.newId(), signal: this.#abort.signal });
        store.setSetting('board.card', sent.messageId);
        store.setSetting('board.hash', fingerprint);
        store.setSetting('board.request', '');
      }
    } catch (error) {
      this.#d.log.error('board.sync_failed', { error: String(error) });
    }
  }

  /**
   * A report (no answer needed). Reports on the same ticket within a day
   * update one card in place instead of piling up new ones.
   */
  async #reportOnTicket(ticketId: string | null, title: string, sections: OwnerCard['sections']): Promise<void> {
    const { store } = this.#d;
    if (ticketId === null) {
      await this.#notify(title, sections);
      return;
    }
    const now = this.#d.now();
    const key = `report.card.${ticketId}`;
    const saved = store.getSetting(key);
    const previous = saved === null || saved === '' ? null : JSON.parse(saved) as { messageId: string; at: number; count: number };
    try {
      if (previous !== null && now - previous.at < 86_400_000) {
        const count = previous.count + 1;
        await this.#d.channel.updateOwnerCard({
          messageId: previous.messageId,
          card: { ...buildNoticeCard(title, sections), footnote: `同一件事的第 ${count} 次通知，这是最新进展` },
          signal: this.#abort.signal,
        });
        store.setSetting(key, JSON.stringify({ ...previous, count }));
        return;
      }
      const sent = await this.#d.channel.sendOwnerCard({ card: buildNoticeCard(title, sections), idempotencyKey: this.#d.newId(), signal: this.#abort.signal });
      store.setSetting(key, JSON.stringify({ messageId: sent.messageId, at: now, count: 1 }));
    } catch (error) {
      this.#d.log.error('notice.failed', { error: String(error) });
    }
  }

  async #notify(title: string, sections: OwnerCard['sections'], tone: OwnerCard['tone'] = 'info'): Promise<void> {
    try {
      await this.#d.channel.sendOwnerCard({
        card: buildNoticeCard(title, sections, tone),
        idempotencyKey: this.#d.newId(),
        signal: this.#abort.signal,
      });
    } catch (error) {
      this.#d.log.error('notice.failed', { error: String(error) });
    }
  }

  async #report(label: ConversationLabel, decision: string, summary: string): Promise<void> {
    if (!this.#d.config.reportAllDecisions) return;
    await this.#notify(`决策记录 · ${label.name}`, [
      { label: `${label.requester} 的消息`, text: label.requestPreview },
      { label: '决策', text: decision },
      { label: '理由', text: summary },
    ], 'neutral');
  }

  // -- generic multi-stage workflows (DESIGN-FORGE-WORKFLOW.md §5) -----------

  #workerCapabilitiesInput(): { workerCapabilities?: WorkerCapabilityCatalog } {
    try {
      const catalog = this.#d.workerCapabilities?.() ?? null;
      return catalog === null ? {} : { workerCapabilities: catalog };
    } catch {
      return {};
    }
  }

  #workflowListInput(ticketId?: string | null): {
    workflows?: { id: string; name: string; description: string; suggestWhen?: string }[];
    activeWorkflow?: { id: string; name: string; repo: string; state: string; stage: string; step: string; changeUrl?: string | null };
  } {
    const specs = this.#d.config.workflows ?? [];
    const workflows = specs.length === 0 ? undefined : specs.map((spec) => ({
      id: spec.id,
      name: spec.name,
      description: spec.description,
      ...(spec.suggestWhen === undefined ? {} : { suggestWhen: spec.suggestWhen }),
    }));
    const active = ticketId === undefined || ticketId === null ? null : this.#d.store.activeWorkflowRunForTicket(ticketId);
    let activeWorkflow: { id: string; name: string; repo: string; state: string; stage: string; step: string; changeUrl?: string | null } | undefined;
    if (active !== null) {
      const idx = Math.max(0, active.spec.stages.findIndex((s) => s.id === active.currentStageId));
      const stage = active.spec.stages[idx];
      activeWorkflow = {
        id: active.workflowId,
        name: active.spec.name,
        repo: active.repo,
        state: active.state,
        stage: stage?.name ?? active.currentStageId,
        step: `${idx + 1}/${active.spec.stages.length}`,
        ...(active.context.changeUrl ? { changeUrl: active.context.changeUrl } : {}),
      };
    }
    return {
      ...(workflows === undefined ? {} : { workflows }),
      ...(activeWorkflow === undefined ? {} : { activeWorkflow }),
    };
  }

  #workflowCardForApproval(approval: ApprovalRecord): OwnerCard {
    const payload = approval.payload as WorkflowApprovalPayload | null;
    if (payload === null) return buildNoticeCard('工作流确认', [{ text: '（内容已过保留期）' }]);
    const run = this.#d.store.getWorkflowRun(payload.runId);
    const idx = run === null ? 0 : Math.max(0, run.spec.stages.findIndex((s) => s.id === payload.stageId));
    const stage: WorkflowStageSpec = run?.spec.stages[idx] ?? {
      id: payload.stageId,
      name: payload.stageName,
      kind: payload.stageKind,
      approval: 'ask',
    };
    const bundledStages = run === null ? undefined : collectBundledStages(run.spec.stages, idx);
    const canReworkOnQuote = run !== null && run.spec.stages.slice(0, idx).some((s) => s.kind === 'delegate' && s.mode === 'fix');
    return buildWorkflowStageCard({
      workflowName: payload.workflowName,
      stageIndex: idx,
      totalStages: run?.spec.stages.length ?? 1,
      stage,
      ...(bundledStages === undefined ? {} : { bundledStages }),
      canReworkOnQuote,
      repo: payload.repo,
      context: run?.context ?? { summary: payload.summary },
      nonce: approval.nonce,
    });
  }

  async #startWorkflow(
    task: TaskRecord,
    conversation: WatchedConversation,
    label: ConversationLabel,
    decision: { workflow: string; repo: string; summary: string },
    ownerInitiated: boolean,
    tainted = false,
  ): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const spec = (config.workflows ?? []).find((candidate) => candidate.id === decision.workflow);
    const repo = this.#resolveAllowedRepo(decision.repo);
    const refusal = spec === undefined ? `没有名为 ${decision.workflow} 的工作流`
      : repo === null ? `仓库 ${decision.repo} 不在白名单内`
        : task.ticketId !== null && store.activeWorkflowRunForTicket(task.ticketId) !== null ? '该工单已有正在执行的工作流'
          : null;
    if (spec === undefined || repo === null || refusal !== null) {
      store.updateTask(task.id, { state: 'done', outcome: 'delegate_refused' }, now);
      store.audit('workflow.refused', task.id, { workflow: decision.workflow, reason: refusal }, now);
      await this.#unack(task.id);
      if (ownerInitiated) {
        await this.#answerOwner(task, store.taskMessages(task.id), `没有启动工作流：${refusal ?? '参数无效'}。`, 'workflow_refused');
      } else {
        await this.#notify(`无法启动工作流 · ${conversation.name}`, [
          { label: `${label.requester} 的请求`, text: label.requestPreview },
          { text: `Jarvis 想启动工作流「${decision.workflow}」，但${refusal ?? '参数无效'}。` },
        ], 'warning');
      }
      return;
    }

    let ticketId = task.ticketId;
    if (ticketId === null) {
      ticketId = this.#d.newId();
      store.createTicket({
        id: ticketId,
        title: clipTitle(`${spec.name} · ${repo}`),
        topicId: null,
        basis: { source: 'owner', thread: `owner:workflow:${ticketId}`, requesterId: config.owner.id, strength: 'explicit', requestedAt: now },
        createdAt: now,
      });
    }

    const resolved = resolveWorkflowForRepo(spec, repo);
    const firstStage = resolved.stages[0];
    if (firstStage === undefined) return;
    const runId = this.#d.newId();
    store.insertWorkflowRun({
      id: runId,
      ticketId,
      taskId: task.id,
      conversationId: task.conversationId,
      workflowId: spec.id,
      repo,
      state: 'running',
      currentStageId: firstStage.id,
      stageAttempts: {},
      context: { summary: decision.summary, ownerInitiated, completedStages: [] },
      spec: resolved,
      createdAt: now,
    });
    store.updateTask(task.id, { state: 'done', outcome: 'workflow_started', summary: `启动工作流 ${spec.name}` }, now);
    store.audit('workflow.started', task.id, { runId, workflow: spec.id, repo, ownerInitiated }, now);
    if (ownerInitiated) {
      await this.#unack(task.id);
      await this.#answerOwner(task, store.taskMessages(task.id), `已启动工作流「${spec.name}」（目标仓库：${repo}）。`, 'workflow_started');
    }

    // Colleague start policy (owner confirmed 2026-12-15):
    // Safe prep stages (sandbox investigate or sandbox fix with `approval: auto`)
    // start without interrupting the owner; act / full-env / L2 stage 1 asks first.
    // Tainted owner DM (S2): high-risk first stages (`act` or `full` environment) also ask first.
    const firstStageHighRisk = firstStage.kind === 'delegate'
      && (firstStage.mode === 'act' || firstStage.environment === 'full');
    const forceFirstAsk = (ownerInitiated && tainted && firstStageHighRisk) || (!ownerInitiated && !(
      firstStage.kind === 'delegate'
      && ((firstStage.mode ?? 'investigate') === 'investigate' || firstStage.mode === 'fix')
      && (firstStage.environment ?? 'sandbox') !== 'full'
      && firstStage.approval === 'auto'
    ));
    await this.#advanceWorkflow(runId, { forceAsk: forceFirstAsk });
  }

  async #advanceWorkflow(
    runId: string,
    opts: { approved?: boolean; forceAsk?: boolean; ownerExtraInstruction?: string } = {},
  ): Promise<void> {
    const { store } = this.#d;
    if (isPaused(store)) return;
    const run = store.getWorkflowRun(runId);
    if (run === null || (run.state !== 'running' && run.state !== 'waiting_approval' && run.state !== 'waiting_condition')) return;
    const stageIndex = run.spec.stages.findIndex((s) => s.id === run.currentStageId);
    const stage = stageIndex >= 0 ? run.spec.stages[stageIndex] : undefined;
    if (stage === undefined) {
      await this.#completeWorkflow(run);
      return;
    }

    if (stage.kind === 'wait' && stage.skipIfEmpty === 'url' && (stage.url === undefined || stage.url.trim() === '')) {
      store.audit('workflow.stage_skipped', run.taskId, { runId: run.id, stage: stage.id, reason: 'empty_url' }, this.#d.now());
      await this.#moveToNextWorkflowStage(run, stageIndex);
      return;
    }

    const preApproved = run.context.approvedStages?.includes(stage.id) === true;
    const needsApproval = opts.approved !== true && !preApproved && (
      opts.forceAsk === true
      || isAlwaysL2Stage(stage)
      || stage.approval === 'ask'
      || stage.approval === 'stop'
      || (stage.kind === 'delegate' && stage.environment === 'full' && run.context.ownerInitiated !== true)
    );
    if (needsApproval) {
      await this.#requestWorkflowStageApproval(run, stageIndex, stage);
      return;
    }

    await this.#runWorkflowStage(run, stageIndex, stage, opts.ownerExtraInstruction);
  }

  async #moveToNextWorkflowStage(run: WorkflowRunRecord, currentIndex: number): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    const nextStage = run.spec.stages[currentIndex + 1];
    if (nextStage === undefined) {
      await this.#completeWorkflow(run);
      return;
    }
    store.updateWorkflowRun(run.id, { state: 'running', currentStageId: nextStage.id }, now);
    await this.#advanceWorkflow(run.id);
  }

  async #requestWorkflowStageApproval(run: WorkflowRunRecord, stageIndex: number, stage: WorkflowStageSpec): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const attempt = (run.stageAttempts[stage.id] ?? 0) + 1;
    const bundledStages = collectBundledStages(run.spec.stages, stageIndex);
    const bundledStageIds = bundledStages.length > 1 ? bundledStages.map((s) => s.id) : undefined;
    const hash = workflowStageHash({
      runId: run.id,
      stageId: stage.id,
      attempt,
      repo: run.repo,
      action: stage.action,
      changeNumber: run.context.changeNumber,
      headSha: run.context.headSha,
      method: stage.method,
      skill: stage.skill,
      prompt: stage.prompt,
      bundledStages,
    });
    const payload: WorkflowApprovalPayload = {
      runId: run.id,
      workflowId: run.workflowId,
      workflowName: run.spec.name,
      stageId: stage.id,
      stageName: stage.name,
      stageKind: stage.kind,
      attempt,
      repo: run.repo,
      ...(run.context.changeNumber != null ? { changeNumber: run.context.changeNumber } : {}),
      ...(run.context.headSha != null ? { headSha: run.context.headSha } : {}),
      ...(stage.method === undefined ? {} : { method: stage.method }),
      ...(bundledStageIds === undefined ? {} : { bundledStageIds }),
      summary: run.context.summary,
    };
    const approval: NewApproval = {
      id: this.#d.newId(),
      taskId: run.taskId,
      kind: 'workflow',
      hash,
      nonce: this.#d.newId(),
      payload,
      createdAt: now,
      expiresAt: now + config.approvalTtlMs,
    };
    store.transaction(() => {
      store.insertApproval(approval);
      store.updateWorkflowRun(run.id, { state: 'waiting_approval' }, now);
    });
    store.audit('workflow.stage_approval_requested', run.taskId, { runId: run.id, stage: stage.id, attempt, bundled: bundledStageIds?.length ?? 1 }, now);
    const canReworkOnQuote = run.spec.stages.slice(0, stageIndex).some((s) => s.kind === 'delegate' && s.mode === 'fix');
    const card = buildWorkflowStageCard({
      workflowName: run.spec.name,
      stageIndex,
      totalStages: run.spec.stages.length,
      stage,
      bundledStages,
      canReworkOnQuote,
      repo: run.repo,
      context: run.context,
      nonce: approval.nonce,
    });
    try {
      const sent = await this.#d.channel.sendOwnerCard({ card, idempotencyKey: approval.id, signal: this.#abort.signal });
      store.setApprovalCard(approval.id, sent.messageId);
    } catch (error) {
      this.#d.log.error('workflow.card_failed', { runId: run.id, error: String(error) });
      const failedAt = this.#d.now();
      store.resolveApproval(approval.id, 'cancelled', failedAt);
      store.markApprovalSynced(approval.id);
      store.updateWorkflowRun(run.id, { state: 'failed' }, failedAt);
      await this.#unack(run.taskId);
    }
  }

  async #runWorkflowStage(
    run: WorkflowRunRecord,
    stageIndex: number,
    stage: WorkflowStageSpec,
    ownerExtraInstruction?: string,
  ): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    const attempts = { ...run.stageAttempts, [stage.id]: (run.stageAttempts[stage.id] ?? 0) + 1 };
    store.updateWorkflowRun(run.id, { state: 'running', stageAttempts: attempts }, now);
    const updated = store.getWorkflowRun(run.id) ?? run;
    store.audit('workflow.stage_started', run.taskId, { runId: run.id, stage: stage.id, kind: stage.kind, attempt: attempts[stage.id] }, now);

    if (stage.kind === 'delegate') {
      await this.#runWorkflowDelegate(updated, stageIndex, stage, ownerExtraInstruction);
      return;
    }
    if (stage.kind === 'forge_action') {
      await this.#runWorkflowForgeAction(updated, stageIndex, stage);
      return;
    }
    // stage.kind === 'wait'
    const hours = stage.timeoutHours ?? 2;
    const waitKind = stage.wait ?? 'checks_done';
    let requested: WaitSpec;
    if (waitKind === 'http_ok') {
      requested = { kind: 'http_ok', url: stage.url ?? '', hours };
    } else {
      const changeNumber = updated.context.changeNumber;
      if (typeof changeNumber !== 'number' || changeNumber <= 0) {
        await this.#failWorkflow(updated, stage, '没有可等待的 PR / MR 编号（前置阶段未创建或未记录 PR/MR）');
        return;
      }
      requested = {
        kind: waitKind,
        repo: updated.repo,
        number: changeNumber,
        hours,
        ...(updated.context.forgeId ? { forgeId: updated.context.forgeId } : {}),
      };
    }
    const checked = normalizeWait(requested, this.#d.config.repos, this.#d.config.probeUrls ?? []);
    const probe = requested.kind === 'http_ok' ? this.#d.http : this.#forge();
    if (!checked.ok || probe === undefined) {
      await this.#failWorkflow(updated, stage, `无法挂起等待：${!checked.ok ? checked.reason : '未配置检查器'}`);
      return;
    }
    store.addWait({
      id: this.#d.newId(),
      ticketId: updated.ticketId,
      workflowRunId: updated.id,
      spec: checked.spec,
      createdAt: now,
      deadlineAt: now + checked.spec.hours * 3_600_000,
    });
    store.updateWorkflowRun(updated.id, { state: 'waiting_condition' }, now);
    store.audit('workflow.waiting', updated.taskId, { runId: updated.id, stage: stage.id, kind: checked.spec.kind }, now);
  }

  async #runWorkflowDelegate(
    run: WorkflowRunRecord,
    stageIndex: number,
    stage: WorkflowStageSpec,
    ownerExtraInstruction?: string,
  ): Promise<void> {
    const { store, config } = this.#d;
    const workers = this.#d.workers ?? [];
    const wanted = stage.worker ?? config.defaultWorker ?? 'codex';
    const worker = workers.find((w) => w.name === wanted) ?? workers[0];
    if (worker === undefined) {
      await this.#failWorkflow(run, stage, `没有可用的助手（${wanted}）`);
      return;
    }
    const mode: WorkerMode = stage.mode ?? 'investigate';
    const environment = stage.environment === 'full' ? 'full' : 'sandbox';
    if (environment === 'full' && worker.name === 'codex' && config.fullEnvironment !== true) {
      await this.#failWorkflow(run, stage, '阶段要求完整环境，但未开启 workers.codex.full_environment');
      return;
    }
    const brief = buildStageBrief({
      workflowName: run.spec.name,
      stage,
      repo: run.repo,
      context: run.context,
      ...(ownerExtraInstruction === undefined ? {} : { ownerExtraInstruction }),
    });
    const workerRunId = this.#d.newId();
    const now = this.#d.now();
    store.insertWorkerRun({ id: workerRunId, taskId: run.taskId, worker: worker.name, repo: run.repo, brief, createdAt: now });
    const cancelNonce = this.#d.newId();
    const progressCard: OwnerCard = {
      title: `工作流执行中 · ${run.spec.name}（${stageIndex + 1}/${run.spec.stages.length}：${stage.name}）`,
      tone: 'info',
      sections: [
        { label: '目标仓库', text: run.repo },
        { label: '助手', text: `${worker.name}（${mode} / ${environment}${stage.skill ? ` / Skill: ${stage.skill}` : ''}）` },
      ],
      buttons: [{ label: '中止任务', style: 'danger', value: { verb: 'cancel_worker', nonce: cancelNonce } }],
    };
    let cardMessageId: string | null = run.context.progressCardMessageId ?? null;
    try {
      if (cardMessageId !== null) {
        await this.#d.channel.updateOwnerCard({ messageId: cardMessageId, card: progressCard, signal: this.#abort.signal });
      } else {
        const sent = await this.#d.channel.sendOwnerCard({ card: progressCard, idempotencyKey: `wf-${run.id}`, signal: this.#abort.signal });
        cardMessageId = sent.messageId;
        store.updateWorkflowRun(run.id, { context: { ...run.context, progressCardMessageId: cardMessageId } }, now);
      }
    } catch {
      // Progress card failure never blocks stage execution.
    }

    const controller = new AbortController();
    const onStop = () => controller.abort();
    this.#abort.signal.addEventListener('abort', onStop, { once: true });
    const timeoutMs = config.workerTimeoutsMs?.[worker.name] ?? config.workerTimeoutMs;
    const entry = {
      controller,
      done: Promise.resolve(),
      taskId: run.taskId,
      mode,
      workerName: worker.name,
      brief: `${run.spec.name} · ${stage.name}`,
      nonce: cancelNonce,
      startedAt: now,
      cardMessageId,
      card: progressCard,
      cancelledByOwner: false,
    };

    const execute = async (): Promise<void> => {
      let cancelledPath = false;
      let outcomeNote = '阶段完成';
      let outcomeTone: OwnerCard['tone'] = 'success';
      try {
        const result = await worker.run({
          taskId: run.taskId,
          mode,
          brief,
          repo: run.repo,
          ownerTrusted: run.context.ownerInitiated === true,
          ticketId: run.ticketId,
          environment,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
        });
        const finishedAt = this.#d.now();
        store.finishWorkerRun(workerRunId, { status: 'succeeded', report: result.report }, finishedAt);
        const latest = store.getWorkflowRun(run.id) ?? run;
        const nextContext = {
          ...latest.context,
          lastReport: result.report,
          lastCiFailure: null,
          completedStages: [...(latest.context.completedStages ?? []), stage.id],
        };
        if (result.change !== undefined) {
          const changeId = this.#d.newId();
          const contentHash = hashOf(result.change);
          store.insertChange(changeId, run.taskId, contentHash, result.change, finishedAt);
          store.audit('change.proposed', run.taskId, { repo: result.change.repo, branch: result.change.branch, files: result.change.files.length, flags: result.change.flags }, finishedAt);
          nextContext.lastChangeId = changeId;
          nextContext.lastChangeHash = contentHash;
          nextContext.branch = result.change.branch;
        }
        store.updateWorkflowRun(run.id, { context: nextContext }, finishedAt);
        store.audit('workflow.stage_done', run.taskId, { runId: run.id, stage: stage.id }, finishedAt);
        if (mode === 'act' && environment === 'full') {
          await this.#notify(`已代你执行 · ${run.spec.name} · ${stage.name}`, [
            { label: '目标仓库', text: run.repo },
            { label: '结果', text: clipNote(result.report, 500) },
          ], 'info');
        }
        await this.#moveToNextWorkflowStage(store.getWorkflowRun(run.id) ?? latest, stageIndex);
      } catch (error) {
        const finishedAt = this.#d.now();
        store.finishWorkerRun(workerRunId, { status: 'failed', error: String(error) }, finishedAt);
        if (entry.cancelledByOwner) {
          cancelledPath = true;
          outcomeTone = 'neutral';
          const risky = mode !== 'investigate';
          store.updateWorkflowRun(run.id, { state: risky ? 'uncertain' : 'cancelled' }, finishedAt);
          store.audit('workflow.cancelled', run.taskId, { runId: run.id, stage: stage.id, uncertain: risky }, finishedAt);
          await this.#unack(run.taskId);
          outcomeNote = risky ? '已中止（可能已产生部分副作用，请人工确认）' : '已由你中止';
          return;
        }
        if (this.#abort.signal.aborted) return;
        outcomeTone = 'danger';
        outcomeNote = '执行失败';
        const latest = store.getWorkflowRun(run.id) ?? run;
        if (stage.onFailure !== undefined && (latest.stageAttempts[stage.id] ?? 0) <= stage.onFailure.maxRetries) {
          store.updateWorkflowRun(run.id, {
            state: 'running',
            currentStageId: stage.onFailure.goto,
            context: { ...latest.context, lastReport: `阶段 ${stage.name} 失败：${String(redact(String(error)))}`, approvedStages: [] },
          }, finishedAt);
          store.audit('workflow.loop_back', run.taskId, { runId: run.id, from: stage.id, to: stage.onFailure.goto }, finishedAt);
          await this.#advanceWorkflow(run.id);
          return;
        }
        await this.#failWorkflow(latest, stage, String(redact(String(error))));
      } finally {
        this.#abort.signal.removeEventListener('abort', onStop);
        this.#workerRuns.delete(workerRunId);
        if (cardMessageId !== null && !this.#abort.signal.aborted) {
          await this.#d.channel.updateOwnerCard({
            messageId: cardMessageId,
            card: { ...progressCard, buttons: [], tone: outcomeTone, footnote: cancelledPath ? outcomeNote : outcomeNote },
            signal: this.#abort.signal,
          }).catch(() => undefined);
        }
      }
    };

    entry.done = execute();
    this.#workerRuns.set(workerRunId, entry);
  }

  async #runWorkflowForgeAction(run: WorkflowRunRecord, stageIndex: number, stage: WorkflowStageSpec): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    const task = store.getTask(run.taskId);
    if (task === null) {
      await this.#failWorkflow(run, stage, '找不到对应任务');
      return;
    }

    if (stage.action === 'create_draft') {
      const changeId = run.context.lastChangeId;
      const contentHash = run.context.lastChangeHash;
      if (!changeId || !contentHash) {
        await this.#failWorkflow(run, stage, '前置修复阶段未产出可提交的代码变更');
        return;
      }
      const draftCap = this.#draftChangeCapability(task);
      const session = this.#d.hub.session(
        {
          taskId: task.id,
          conversationId: task.conversationId,
          caller: 'kernel',
          signal: this.#abort.signal,
          requestApproval: async (intent) => await this.#requestActionApproval(task.id, intent, false),
        },
        [draftCap],
      );
      const result = await session.invoke(draftCap, { change_id: changeId, content_hash: contentHash });
      if (result.status === 'pending_approval') {
        store.updateWorkflowRun(run.id, { state: 'waiting_approval' }, now);
        return;
      }
      if (result.status !== 'ok') {
        await this.#failWorkflow(run, stage, `创建 Draft PR / MR 失败：${result.reason}`);
        return;
      }
      this.#followPull(task, run.repo, result.data);
      const updated = this.#recordDraftResult(run, result.data, stage.id, now);
      store.audit('workflow.stage_done', run.taskId, { runId: run.id, stage: stage.id }, now);
      await this.#moveToNextWorkflowStage(updated, stageIndex);
      return;
    }

    if (stage.action === 'mark_ready') {
      const changeNumber = run.context.changeNumber;
      if (typeof changeNumber !== 'number' || changeNumber <= 0) {
        await this.#failWorkflow(run, stage, '没有可转为 Ready 的 PR / MR 编号');
        return;
      }
      const result = await this.#d.hub.executeApproved(
        { taskId: task.id, conversationId: task.conversationId, caller: 'kernel', signal: this.#abort.signal },
        'forge.change.ready',
        { repo: run.repo, number: changeNumber },
      );
      if (result.status !== 'ok') {
        store.updateWorkflowRun(run.id, { state: 'uncertain' }, now);
        store.audit('workflow.uncertain', run.taskId, { runId: run.id, stage: stage.id, reason: result.reason }, now);
        await this.#unack(run.taskId);
        await this.#notify(`工作流状态不明 · ${run.spec.name}`, [
          { label: '阶段', text: `${stage.name}（${run.repo}#${changeNumber}）` },
          { text: `执行未确认成功（${result.reason}），Jarvis 不会自动重试，请到代码托管平台确认。` },
        ], 'danger');
        return;
      }
      store.audit('workflow.stage_done', run.taskId, { runId: run.id, stage: stage.id }, now);
      await this.#moveToNextWorkflowStage(run, stageIndex);
      return;
    }

    if (stage.action === 'merge') {
      const changeNumber = run.context.changeNumber;
      const headSha = run.context.headSha;
      if (typeof changeNumber !== 'number' || changeNumber <= 0 || !headSha) {
        await this.#failWorkflow(run, stage, '缺少 PR / MR 编号或 head_sha，拒绝合并（R4）');
        return;
      }
      const result = await this.#d.hub.executeApproved(
        { taskId: task.id, conversationId: task.conversationId, caller: 'kernel', signal: this.#abort.signal },
        'forge.change.merge',
        { repo: run.repo, number: changeNumber, head_sha: headSha, method: stage.method ?? 'squash' },
      );
      if (result.status !== 'ok') {
        store.updateWorkflowRun(run.id, { state: 'uncertain' }, now);
        store.audit('workflow.uncertain', run.taskId, { runId: run.id, stage: stage.id, reason: result.reason }, now);
        await this.#unack(run.taskId);
        await this.#notify(`工作流状态不明 · ${run.spec.name}`, [
          { label: '阶段', text: `合并 ${run.repo}#${changeNumber}` },
          { text: `合并未确认成功（${result.reason}），Jarvis 不会自动重试，请到代码托管平台确认。` },
        ], 'danger');
        return;
      }
      store.audit('workflow.stage_done', run.taskId, { runId: run.id, stage: stage.id }, now);
      await this.#moveToNextWorkflowStage(run, stageIndex);
    }
  }

  #recordDraftResult(run: WorkflowRunRecord, data: unknown, stageId: string, now: number): WorkflowRunRecord {
    const rec = typeof data === 'object' && data !== null ? (data as { number?: unknown; url?: unknown; branch?: unknown; headSha?: unknown; forgeId?: unknown }) : {};
    const nextContext = {
      ...run.context,
      ...(typeof rec.forgeId === 'string' ? { forgeId: rec.forgeId } : {}),
      ...(typeof rec.number === 'number' ? { changeNumber: rec.number } : {}),
      ...(typeof rec.url === 'string' ? { changeUrl: rec.url } : {}),
      ...(typeof rec.branch === 'string' ? { branch: rec.branch } : {}),
      ...(typeof rec.headSha === 'string' ? { headSha: rec.headSha } : {}),
      completedStages: [...(run.context.completedStages ?? []), stageId],
    };
    this.#d.store.updateWorkflowRun(run.id, { context: nextContext }, now);
    return this.#d.store.getWorkflowRun(run.id) ?? { ...run, context: nextContext };
  }

  async #onWorkflowDraftApproved(task: TaskRecord, data: unknown): Promise<void> {
    if (task.ticketId === null) return;
    const run = this.#d.store.activeWorkflowRunForTicket(task.ticketId);
    if (run === null || run.state !== 'waiting_approval') return;
    const idx = run.spec.stages.findIndex((s) => s.id === run.currentStageId);
    const stage = idx >= 0 ? run.spec.stages[idx] : undefined;
    if (stage?.kind !== 'forge_action' || stage.action !== 'create_draft') return;
    const now = this.#d.now();
    const updated = this.#recordDraftResult(run, data, stage.id, now);
    this.#d.store.audit('workflow.stage_done', run.taskId, { runId: run.id, stage: stage.id }, now);
    await this.#moveToNextWorkflowStage(updated, idx);
  }

  async #onWorkflowWaitResolved(wait: WaitRecord, status: 'met' | 'expired', detail: string): Promise<void> {
    const { store } = this.#d;
    if (wait.workflowRunId === null) return;
    const run = store.getWorkflowRun(wait.workflowRunId);
    if (run === null || run.state !== 'waiting_condition') return;
    const idx = run.spec.stages.findIndex((s) => s.id === run.currentStageId);
    const stage = idx >= 0 ? run.spec.stages[idx] : undefined;
    if (stage === undefined) return;
    const now = this.#d.now();

    const ciFailed = status === 'met' && wait.spec.kind === 'checks_done' && detail.includes('CI 失败');
    const closedWithoutMerge = status === 'met' && wait.spec.kind === 'pr_merged' && detail.includes('未合并');

    if (ciFailed) {
      let failureDetail = detail;
      if (wait.spec.kind === 'checks_done') {
        const items = await this.#forge()?.checks(wait.spec.repo, wait.spec.number, this.#abort.signal, wait.spec.forgeId).catch(() => []) ?? [];
        const failed = items.filter((item) => item.state === 'failure');
        if (failed.length > 0) {
          failureDetail = failed.map((item) => `${item.name}${item.summary ? `: ${item.summary}` : ''}${item.url ? ` (${item.url})` : ''}`).join('\n');
        }
      }
      const retriesUsed = run.stageAttempts[`retry:${stage.id}`] ?? 0;
      if (stage.onFailure !== undefined && retriesUsed < stage.onFailure.maxRetries) {
        const attempts = { ...run.stageAttempts, [`retry:${stage.id}`]: retriesUsed + 1 };
        store.updateWorkflowRun(run.id, {
          state: 'running',
          currentStageId: stage.onFailure.goto,
          stageAttempts: attempts,
          context: { ...run.context, lastCiFailure: failureDetail, approvedStages: [] },
        }, now);
        store.audit('workflow.loop_back', run.taskId, { runId: run.id, from: stage.id, to: stage.onFailure.goto, retry: retriesUsed + 1 }, now);
        await this.#advanceWorkflow(run.id);
        return;
      }
      await this.#failWorkflow(run, stage, `CI 失败（已达重试上限）：\n${failureDetail}`);
      return;
    }

    if (status === 'expired' || closedWithoutMerge) {
      await this.#failWorkflow(run, stage, detail);
      return;
    }

    // Condition met cleanly — refresh latest headSha from forge if available before L2 merge!
    let nextContext = { ...run.context, lastCiFailure: null, completedStages: [...(run.context.completedStages ?? []), stage.id] };
    if (wait.spec.kind === 'checks_done' || wait.spec.kind === 'pr_merged') {
      const latestState = await this.#forge()?.change(wait.spec.repo, wait.spec.number, this.#abort.signal, wait.spec.forgeId).catch(() => null) ?? null;
      if (latestState?.headSha) nextContext = { ...nextContext, headSha: latestState.headSha };
    }
    store.updateWorkflowRun(run.id, { context: nextContext }, now);
    store.audit('workflow.stage_done', run.taskId, { runId: run.id, stage: stage.id }, now);
    await this.#moveToNextWorkflowStage(store.getWorkflowRun(run.id) ?? run, idx);
  }

  async #decideWorkflow(approval: ApprovalRecord, verb: string, now: number): Promise<void> {
    const { store } = this.#d;
    const payload = approval.payload as WorkflowApprovalPayload | null;
    if (payload === null) return;
    const run = store.getWorkflowRun(payload.runId);
    if (run === null) return;
    const idx = run.spec.stages.findIndex((s) => s.id === payload.stageId);
    const stage = idx >= 0 ? run.spec.stages[idx] : undefined;
    if (stage === undefined) return;

    const bundledStages = collectBundledStages(run.spec.stages, idx);
    const expectedHash = workflowStageHash({
      runId: payload.runId,
      stageId: payload.stageId,
      attempt: payload.attempt,
      repo: payload.repo,
      action: stage.action,
      changeNumber: payload.changeNumber,
      headSha: payload.headSha,
      method: payload.method,
      skill: stage.skill,
      prompt: stage.prompt,
      bundledStages,
    });
    if (expectedHash !== approval.hash) {
      store.audit('card.rejected', approval.taskId, { reason: 'payload_mismatch', kind: 'workflow' }, now);
      return;
    }

    if (verb === 'cancel') {
      if (!store.resolveApproval(approval.id, 'rejected', now)) return;
      store.updateWorkflowRun(run.id, { state: 'cancelled' }, now);
      store.audit('workflow.cancelled', approval.taskId, { runId: run.id, stage: stage.id }, now);
      await this.#unack(run.taskId);
      await this.#syncCard(store.getApproval(approval.id) ?? approval, '已结束流程');
      return;
    }
    if (verb === 'skip') {
      if (!store.resolveApproval(approval.id, 'approved', now)) return;
      store.audit('workflow.stage_skipped', approval.taskId, { runId: run.id, stage: stage.id, by: 'owner' }, now);
      await this.#syncCard(store.getApproval(approval.id) ?? approval, '已跳过本步');
      await this.#moveToNextWorkflowStage(run, idx);
      return;
    }
    if (!store.resolveApproval(approval.id, 'approved', now)) return;
    if (verb === 'approve_all' && payload.bundledStageIds && payload.bundledStageIds.length > 1) {
      store.updateWorkflowRun(run.id, { context: { ...run.context, approvedStages: payload.bundledStageIds } }, now);
      store.audit('approval.approved', approval.taskId, { kind: 'workflow', runId: run.id, stage: stage.id, bundled: payload.bundledStageIds.length }, now);
      await this.#syncCard(store.getApproval(approval.id) ?? approval, `已放行，连续执行剩余 ${payload.bundledStageIds.length} 步`);
      await this.#advanceWorkflow(run.id, { approved: true });
      return;
    }
    store.audit('approval.approved', approval.taskId, { kind: 'workflow', runId: run.id, stage: stage.id }, now);
    await this.#syncCard(store.getApproval(approval.id) ?? approval, '继续执行');
    await this.#advanceWorkflow(run.id, { approved: true });
  }

  /**
   * Owner quote-replying a pending workflow stage card (owner confirmed 2026-12-15):
   * - For `delegate` stages: validates owner/pause/expiry/secret filter, approves,
   *   appends the owner's note, and starts the stage immediately.
   * - For L2 `merge` cards when an earlier `fix` stage exists: NEVER merges (R4),
   *   instead supersedes the card and loops back to `fix` with the owner's note
   *   so it re-fixes, re-runs CI, and pushes a fresh Gate Card with the new SHA.
   * - Otherwise for L2 `forge_action`: refuses quote bypass and asks for card button.
   */
  async #handleWorkflowQuote(approval: ApprovalRecord, note: string, now: number): Promise<void> {
    const { store } = this.#d;
    const payload = approval.payload as WorkflowApprovalPayload | null;
    if (payload === null || approval.status !== 'pending') return;
    if (isPaused(store)) {
      store.audit('card.rejected', approval.taskId, { reason: 'paused', kind: 'workflow' }, now);
      await this.#notify('补充指令未生效', [{ text: 'Jarvis 当前已暂停，请恢复后再继续工作流。' }], 'warning');
      return;
    }
    if (now >= approval.expiresAt) {
      store.audit('card.rejected', approval.taskId, { reason: 'expired', kind: 'workflow' }, now);
      if (store.resolveApproval(approval.id, 'expired', now)) {
        store.updateWorkflowRun(payload.runId, { state: 'cancelled' }, now);
        await this.#unack(approval.taskId);
        await this.#syncCard(store.getApproval(approval.id) ?? approval);
      }
      await this.#notify('补充指令未生效', [{ text: '这张工作流确认卡已经过期。' }], 'warning');
      return;
    }
    if (looksLikeCredential(note)) {
      store.audit('workflow.revision_secret_refused', approval.taskId, { runId: payload.runId, stage: payload.stageId }, now);
      await this.#notify('未采用这条补充指令', [{ text: '内容里包含疑似密钥或令牌，Jarvis 不会把凭据放进工作流指令。请改写后再回复。' }], 'warning');
      return;
    }
    if (payload.stageKind !== 'delegate') {
      const run = store.getWorkflowRun(payload.runId);
      const idx = run === null ? -1 : run.spec.stages.findIndex((s) => s.id === payload.stageId);
      const fixStage = run !== null && idx > 0
        ? [...run.spec.stages.slice(0, idx)].reverse().find((s) => s.kind === 'delegate' && s.mode === 'fix')
        : undefined;
      if (run !== null && fixStage !== undefined) {
        if (!store.resolveApproval(approval.id, 'superseded', now)) return;
        store.updateWorkflowRun(run.id, {
          state: 'running',
          currentStageId: fixStage.id,
          context: { ...run.context, approvedStages: [] },
        }, now);
        store.audit('workflow.quote_rework', approval.taskId, { runId: run.id, from: payload.stageId, to: fixStage.id }, now);
        await this.#syncCard(store.getApproval(approval.id) ?? approval, '已按你的意见打回修复，CI 通过后再推新卡');
        await this.#advanceWorkflow(run.id, { approved: true, ownerExtraInstruction: note });
        return;
      }
      store.audit('card.rejected', approval.taskId, { reason: 'l2_requires_button', kind: 'workflow' }, now);
      await this.#notify('请点击卡片按钮确认', [{ text: `阶段「${payload.stageName}」涉及 L2 外部变更（如合并或转 Ready），必须点击原卡片上的确认按钮执行。` }], 'warning');
      return;
    }
    if (!store.resolveApproval(approval.id, 'approved', now)) return;
    store.audit('workflow.quote_approved', approval.taskId, { runId: payload.runId, stage: payload.stageId }, now);
    await this.#syncCard(store.getApproval(approval.id) ?? approval, '已附入你的补充要求，直接开始执行');
    await this.#advanceWorkflow(payload.runId, { approved: true, ownerExtraInstruction: note });
  }

  async #completeWorkflow(run: WorkflowRunRecord): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    store.updateWorkflowRun(run.id, { state: 'done' }, now);
    store.audit('workflow.completed', run.taskId, { runId: run.id, workflow: run.workflowId }, now);
    await this.#unack(run.taskId);
    const sections: OwnerCard['sections'] = [
      { label: '目标仓库', text: run.repo },
      ...(run.context.changeUrl ? [{ label: '关联 PR / MR', text: run.context.changeUrl }] : []),
      ...(run.context.lastReport ? [{ label: '最终阶段报告', text: clipNote(run.context.lastReport, 500) }] : []),
    ];
    await this.#notify(`工作流完成 · ${run.spec.name}`, sections, 'success');
    const ticket = store.getTicket(run.ticketId);
    if (ticket !== null && (ticket.basis.source === 'lark' || ticket.basis.source === 'slack')) {
      const summary = `工作流「${run.spec.name}」已完成（仓库 ${run.repo}${run.context.changeUrl ? `，PR/MR：${run.context.changeUrl}` : ''}）。最终结论：${clipNote(run.context.lastReport ?? '全部阶段已完成', 400)}`;
      await this.#ticketEvent(ticket, summary, run.context.changeUrl ?? '', false, '工作流');
    }
  }

  async #failWorkflow(run: WorkflowRunRecord, stage: WorkflowStageSpec, reason: string): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    const safeReason = String(redact(reason));
    store.updateWorkflowRun(run.id, { state: 'failed' }, now);
    store.audit('workflow.failed', run.taskId, { runId: run.id, stage: stage.id, reason: safeReason }, now);
    await this.#unack(run.taskId);
    await this.#notify(`工作流失败 · ${run.spec.name}`, [
      { label: '仓库与阶段', text: `${run.repo} · ${stage.name}` },
      { label: '原因', text: clipNote(safeReason, 500) },
    ], 'danger');
  }
}

function clipNote(text: string, max: number): string {
  const chars = [...text.trim()];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}
