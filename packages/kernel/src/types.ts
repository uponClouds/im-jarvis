import type { Static, TSchema } from 'typebox';
import type { PlaybookEdit, PlaybookNote } from './playbook.ts';
import type { RuleMode, RuleTrigger } from './rules.ts';
import type { WaitSpec } from './waits.ts';

/** L0 read-only, L1 low-risk write, L2 needs owner approval, L3 forbidden. */
export type RiskLevel = 0 | 1 | 2 | 3;

export type Mode = 'ask' | 'auto';

export type ConversationKind = 'p2p' | 'group';

export interface Mention {
  id: string;
  name?: string;
}

/** A normalized IM message. `text` is null for recalled or unsupported content. */
export interface Message {
  id: string;
  conversationId: string;
  senderId: string;
  senderName?: string;
  senderIsBot: boolean;
  text: string | null;
  mentions: Mention[];
  parentId: string | null;
  rootId: string | null;
  threadId: string | null;
  createdAt: number;
  recalled: boolean;
  /** Keys of the images in the message (alone or inside rich text), in order; absent when there are none. */
  images?: string[];
}

/** Owner action on a card the bot sent to the owner. */
export interface CardAction {
  eventId: string;
  operatorId: string;
  cardMessageId: string;
  value: Record<string, string>;
  formValue: Record<string, string>;
}

export type ChannelEvent =
  | { type: 'message'; message: Message }
  /** A message in the owner's private chat with the bot, whoever sent it; the kernel checks the sender (R2). */
  | { type: 'owner_message'; message: Message }
  | { type: 'card_action'; action: CardAction }
  /** An emoji reaction on a message the bot sent; the kernel checks who reacted. */
  | { type: 'reaction'; reaction: { eventId: string; messageId: string; operatorId: string; emoji: string } };

// ---------------------------------------------------------------------------
// Owner cards: channel-neutral description, rendered by each Channel.

export interface CardButton {
  label: string;
  style: 'primary' | 'danger' | 'default';
  /** Callback payload; returned verbatim in `CardAction.value`. */
  value: Record<string, string>;
  /** When the card has an input form, submit the form via this button (defaults to the first button). */
  submit?: boolean;
}

export interface OwnerCard {
  title: string;
  tone: 'info' | 'warning' | 'danger' | 'success' | 'neutral';
  /** Plain text sections; channels must escape them. */
  sections: { label?: string; text: string }[];
  input?: { name: string; placeholder: string };
  buttons: CardButton[];
  /** Buttons that open a web page; the kernel only sets vetted URLs. */
  links?: { label: string; url: string }[];
  footnote?: string;
}

export type UserLoginResult = 'renewed' | 'expired' | 'wrong_user' | 'failed';

/**
 * The user login a channel reads with, renewed through the owner (Lark's
 * device authorization). The channel keeps the device code to itself; the
 * kernel only sees the page the owner opens.
 */
export interface UserLogin {
  status(signal: AbortSignal): Promise<{ available: boolean; refreshExpiresAt: number | null }>;
  start(signal: AbortSignal): Promise<{ url: string; expiresAt: number; result: Promise<UserLoginResult> }>;
}

export interface Channel {
  /** Stream of inbound events until `signal` aborts. */
  events(signal: AbortSignal): AsyncIterable<ChannelEvent>;
  /** Reply in a conversation as the owner. Must append the reply mark itself. */
  reply(input: {
    conversationId: string;
    text: string;
    replyToMessageId?: string;
    /** Keep the reply inside the topic thread of `replyToMessageId`. */
    inThread?: boolean;
    /** People (open IDs) to @ at the start of the reply; chosen by the kernel and bound by the approval. */
    mentions?: string[];
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ messageId: string }>;
  /**
   * Send a file as the owner under a message just sent in that conversation
   * (`afterMessageId`): in its topic on Lark, in its thread on Slack
   * (DESIGN-FILES.md). Throws `DeliveryRejectedError` when it definitely did
   * not go out (e.g. over the platform's size limit). Optional: without it no
   * files go out.
   */
  sendFile?(input: {
    conversationId: string;
    afterMessageId: string;
    /** In a topic under that message (groups, or a reply that was in one); else a plain reply to it (Lark private chats). */
    inThread: boolean;
    name: string;
    data: Buffer;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ messageId: string }>;
  /** Send a file to the owner as the bot in their private chat (a preview before approving, or an answer). Optional. */
  sendOwnerFile?(input: { name: string; data: Buffer; idempotencyKey: string; signal: AbortSignal }): Promise<{ messageId: string }>;
  /** Add an emoji reaction to a message (`asBot`: as the bot in the owner's bot chat); returns its ID for removal. */
  addReaction(input: { messageId: string; emoji: string; asBot?: boolean; signal: AbortSignal }): Promise<{ reactionId: string }>;
  removeReaction(input: { messageId: string; reactionId: string; asBot?: boolean; signal: AbortSignal }): Promise<void>;
  /** Answer the owner as the bot in their private chat, as a reply to their message. Plain text. */
  replyToOwner(input: {
    text: string;
    replyToMessageId: string;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ messageId: string }>;
  /** Renewing the user login through the owner; channels without one leave it to the terminal. */
  readonly userLogin?: UserLogin | undefined;
  /** The owner's private chat with the bot, opened if needed; null when not known yet. Optional. */
  ownerChat?(signal: AbortSignal): Promise<string | null>;
  /** Send a card to the owner as the bot. */
  sendOwnerCard(input: {
    card: OwnerCard;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ messageId: string }>;
  updateOwnerCard(input: {
    messageId: string;
    card: OwnerCard;
    signal: AbortSignal;
  }): Promise<void>;
  /** Fresh read of recent messages, ascending by time. */
  history(input: {
    conversationId: string;
    sinceMs: number;
    signal: AbortSignal;
  }): Promise<Message[]>;
  /** One image of a message, base64; optional (without it images stay [图片] placeholders). */
  downloadImage?(input: { messageId: string; imageKey: string; signal: AbortSignal }): Promise<{ mimeType: string; data: string }>;
  /** Group chats the owner can see whose name matches (for watching one); optional. `platform` when not Lark's own. */
  searchGroups?(input: { query: string; platform?: 'lark' | 'slack'; signal: AbortSignal }): Promise<{ id: string; name: string; platform?: 'lark' | 'slack' }[]>;
}

/** Thrown by `Channel.reply` when the platform definitely did not deliver the message. */
export class DeliveryRejectedError extends Error {
  override readonly name = 'DeliveryRejectedError';
}

/** Thrown by `Channel.updateOwnerCard` when the card is too old for the platform to edit: send a new one instead. */
export class OwnerCardExpiredError extends Error {
  override readonly name = 'OwnerCardExpiredError';
}

/**
 * Thrown by a capability for safe, actionable input/lookup errors (e.g.
 * ambiguous conversation name across platforms) that the hub may pass back to
 * the caller (redacted and bounded), instead of masking as `execution_failed`.
 */
export class CapabilityUserError extends Error {
  override readonly name = 'CapabilityUserError';
  /** True when a side-effecting call timed out or broke mid-flight and MUST NOT be retried (R6). */
  readonly uncertain?: boolean;
  /** Optional redacted-before-audit underlying cause for diagnostics when the user-facing message is fixed. */
  readonly detail?: string;
  constructor(message: string, options?: { uncertain?: boolean; cause?: string }) {
    super(message);
    if (options?.uncertain === true) this.uncertain = true;
    if (options?.cause !== undefined) this.detail = options.cause;
  }
}

// ---------------------------------------------------------------------------
// Capabilities (implemented by providers, enforced by the hub).

export interface CapabilityIntent {
  capability: string;
  args: unknown;
  targets: string[];
  level: RiskLevel;
  /** Human-readable account of the exact call, shown on the approval card. */
  description: string;
}

/** Deterministic per-turn taint tracker (Lethal Trifecta defense: untrusted read escalates subsequent L1 writes to L2). */
export interface TaintTracker {
  isTainted(): boolean;
  markTainted(source: string): void;
  sources(): readonly string[];
}

export interface CapabilityContext {
  taskId: string;
  conversationId: string;
  caller: 'brain' | 'worker' | 'kernel';
  signal: AbortSignal;
  /** Other conversations the owner allowed this task to read (IDs); absent: none. */
  readable?: readonly string[];
  /** Registers an L2 call for owner approval; returns the approval ID. Absent: L2 calls are just refused. */
  requestApproval?: (intent: CapabilityIntent) => Promise<string>;
  /** Per-turn taint tracker managed by the kernel; external reads taint it and escalate L1 writes to L2. */
  taint?: TaintTracker;
}

export interface Capability<S extends TSchema = TSchema> {
  name: string;
  description: string;
  parameters: S;
  /** Safe to invoke concurrently with other read-only capabilities in a single brain turn. */
  readOnly?: boolean;
  /**
   * Whether reading from this capability brings untrusted external data into the turn (taint tracking).
   * Defaults to `true` for L0 / readOnly capabilities (Rule 10 fail-safe); set `false` only for pure internal state.
   */
  taints?: boolean;
  /** Allowed to return a `$image` payload that bypasses the hub's text truncation limit. */
  returnsImage?: boolean;
  /** Deterministic risk of this concrete call. */
  risk(args: Static<S>, ctx: CapabilityContext): RiskLevel;
  /** Human-readable targets, used in audit and approval cards. */
  targets(args: Static<S>, ctx: CapabilityContext): string[];
  /** Plain-text account of the call for approval cards; defaults to the targets. */
  describe?(args: Static<S>): string;
  execute(args: Static<S>, ctx: CapabilityContext): Promise<unknown>;
}

/** Widens a concrete capability for registration; its schema still guards every call at the hub. */
export function eraseCapability<S extends TSchema>(capability: Capability<S>): Capability {
  return capability as unknown as Capability;
}

export type CapabilityResult =
  | { status: 'ok'; data: unknown }
  | { status: 'denied'; reason: string }
  | { status: 'pending_approval'; reason: string; approvalId?: string }
  | { status: 'error'; reason: string };

export interface CapabilityDescriptor {
  name: string;
  description: string;
  parameters: TSchema;
  readOnly?: boolean;
}

/** The view of the hub granted to one task. */
export interface CapabilitySession {
  readonly capabilities: readonly CapabilityDescriptor[];
  invoke(name: string, args: unknown): Promise<CapabilityResult>;
}

/** Provider-safe tool name for a capability (`im.history.read` → `im_history_read`). */
export function capabilityToolName(capability: string): string {
  return capability.replace(/[^A-Za-z0-9_-]/gu, '_');
}

export interface CapabilityHub {
  session(ctx: CapabilityContext, grant: readonly string[]): CapabilitySession;
  /** Runs a call the owner approved: schema and risk are checked again, L3 is still refused. */
  executeApproved(ctx: CapabilityContext, name: string, args: unknown): Promise<CapabilityResult>;
}

// ---------------------------------------------------------------------------
// Workers: specialist agents that run sandboxed and only report back.

/** One file of a proposed change; `content` is base64, null means deleted. */
export interface ChangeFile {
  path: string;
  mode: '100644' | '100755';
  content: string | null;
}

/** Code changes a worker proposes; turned into a Draft PR on the trusted side. */
export interface ProposedChange {
  repo: string;
  baseBranch: string;
  baseSha: string;
  branch: string;
  title: string;
  body: string;
  files: ChangeFile[];
  /** Review hints such as `ci_config`, `lockfile`; `secret` means the change must not be submitted. */
  flags: string[];
}

/** `act`: do what was asked (a release, a deploy step) in the owner's full environment; every outward step is the owner's call. */
/** Work a reply commits to, handed to a worker once the reply is sent. */
export interface FollowAction {
  worker: string;
  mode: WorkerMode;
  brief: string;
  repo: string | null;
  session?: string;
}

export type WorkerMode = 'investigate' | 'fix' | 'act';

export interface WorkerTask {
  taskId: string;
  mode: WorkerMode;
  /** Written by the brain; untrusted like everything derived from messages. */
  brief: string;
  /** Allowlisted repository to snapshot into the workspace, if any. */
  repo: string | null;
  /**
   * The owner gave this task in their private chat with the bot, so the worker
   * may use its owner-trusted setup (still sandboxed, credentials still hidden).
   */
  ownerTrusted: boolean;
  /** The ticket this run is part of; a worker may keep a workdir per ticket and pick it up again. */
  ticketId?: string | null;
  /**
   * `full`: run in the owner's own environment with the assistant's own setup
   * (R5 exception: the owner gave or approved this run); what it may do beyond
   * its own sandbox is for its own automatic reviewer. Absent or `sandbox`: the
   * isolated sandbox.
   */
  environment?: 'sandbox' | 'full';
  /**
   * One of the owner's own sessions with this worker (from the owner's desktop
   * app) to continue as a fork, so the run keeps that conversation's context.
   * Resolved and checked by the kernel; only honoured in the full environment.
   */
  session?: { id: string; cwd: string | null } | null;
  /**
   * An empty directory for finished files to hand over with the reply
   * (DESIGN-FILES.md); the worker keeps it writable in every mode. Absent: no
   * files can be delivered.
   */
  deliverDir?: string;
  signal: AbortSignal;
}

/** A file a worker delivered, as the brain sees it (untrusted data); `label` is what a decision names it by. */
export interface BrainFile {
  label: string;
  name: string;
  kind: string;
  size: number;
  verdict: 'clean' | 'secret' | 'unscanned';
  summary: string | null;
  preview: string;
}

export interface Worker {
  readonly name: string;
  /** Shown to the brain so it knows when to delegate. */
  readonly description: string;
  /** Resolves with a plain-text report; throws on failure (including a failed sandbox self-test). */
  run(task: WorkerTask): Promise<{ report: string; change?: ProposedChange }>;
  /** Drops kept workdirs whose ticket is no longer live. */
  prune?(isLive: (ticketId: string) => boolean): Promise<void>;
  /**
   * Before a run (continuing one of the owner's sessions, or `session` null to
   * start fresh): why this worker cannot take the work (session gone, no
   * repository to fix in), or null when it can.
   */
  check?(input: { mode: WorkerMode; session: { id: string; cwd: string | null } | null; repo?: string | null }): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Brain port.

export interface ContextMessage {
  /** Ephemeral reference such as `m3`; never a platform ID. */
  ref: string;
  role: 'owner' | 'member' | 'bot';
  senderName: string;
  text: string;
  at: number;
  replyToRef?: string;
  mentionsOwner: boolean;
  /** Names of the other people this message @s; absent when there are none. */
  mentionsOthers?: string[];
  /** In the request timeline but not itself a request (someone else, or the owner, speaking meanwhile). */
  aside?: boolean;
  /** Whom it is for, as far as the platform shows: 主人, people it @s or replies to, the other side of a private chat. */
  to?: string[];
  /** A message it quotes that is not in view (in view, `replyToRef` points at it): who wrote it and an excerpt. Never part of `text`. */
  quote?: { from: string; text: string };
}

/** An image from a message the brain handles, tied to that message's ref (e.g. `m3`); its content is data. */
export interface BrainImage {
  ref: string;
  mimeType: string;
  /** Base64. */
  data: string;
}

/** Safe, non-sensitive summary of local skills and MCP servers installed for full-env workers. */
export interface WorkerCapabilityCatalog {
  skills: { name: string; description: string; source: string }[];
  mcpServers: { name: string; worker: string }[];
}

/**
 * How the owner writes, and what they made of earlier drafts. The texts come
 * from this conversation only (the brain sees no other); `rejected` counts
 * reasons across conversations. Data for tone and length, never instructions.
 */
export interface OwnerVoice {
  /** The owner's own recent messages here, oldest first; never what Jarvis sent for them. */
  samples: string[];
  /** Drafts the owner sent out as they were or turned down, oldest first. */
  drafts: { verdict: 'approved' | 'rejected'; reason?: string; draft: string }[];
  rejected: { reason: string; count: number }[];
}

/** Delegations of one matter's round: spent so far, and the most it may spend. */
export interface DelegationBudget {
  used: number;
  limit: number;
  /** An assistant is at work on this matter now: no other is started until it reports. */
  busy?: true;
  /** The owner said no to a run of this matter, or did not answer in time. */
  declined?: DeclinedRun;
}

/** A run the owner did not agree to. Nothing more is delegated on the matter until the owner's own word after it. */
export interface DeclinedRun {
  brief: string;
  by: 'owner' | 'timeout';
  /** The owner has answered something on the matter since: whether that asks for the run is for the brain to read. */
  answered: boolean;
}

/**
 * Drafts and questions of a matter nobody decided in time: void, never sent.
 * The owner is back, and the round looks at the matter again (重看, once).
 */
export interface ExpiredWork {
  /** Oldest first. `then`: what was to be done, or only looked into (`thenMode`), once a draft was out. */
  items: { kind: 'reply' | 'clarify'; text: string; then?: string; thenMode?: WorkerMode; at: number; expiredAt: number }[];
  /** Whether the owner was around (decided another card, or wrote somewhere) while any of them waited. */
  ownerAround: boolean;
  /** When this second look happens: words like 今天下午 in the old text may be long past. */
  now: number;
}

/** Another matter of the same conversation that is under way: what was asked, and what is being done about it. */
export interface NearbyMatter {
  from: string;
  text: string;
  doing: string[];
}

export interface BrainInput {
  taskId: string;
  conversation: { kind: ConversationKind; name: string };
  owner: { name: string; aliases: string[] };
  history: ContextMessage[];
  requests: ContextMessage[];
  ownerNotes: { question: string; answer: string }[];
  /** Reports from workers this task delegated to (untrusted data). */
  workerReports: { worker: string; brief: string; report: string }[];
  /** Files those workers delivered for this task, by label; a reply may carry them (DESIGN-FILES.md). Untrusted. */
  files?: BrainFile[];
  /** IANA time zone for showing times (the owner's); UTC when absent. */
  timeZone?: string;
  /** Workers the brain may delegate to, and repositories they may read. */
  workers: { name: string; description: string }[];
  repos: string[];
  /** False once the task has used up its delegations. */
  canDelegate: boolean;
  /** How many delegations this matter has used, and how many it may use in all. */
  delegations?: DelegationBudget;
  /** True when a delegation may ask the owner for the full environment (M8). */
  canUseFullEnvironment?: boolean;
  /** The ticket this task belongs to, when it has one. */
  ticket?: TicketContext;
  /**
   * The ticket's topic and what is remembered about it. `from`: the other
   * conversation a fact was learned in (absent: this one). Data, never instructions;
   * a round that is shown one from elsewhere sends nothing without the owner's yes.
   */
  topic?: { name: string; description?: string; facts: { text: string; from?: string }[] };
  /** Other matters of this conversation under way now, each handled by a round of its own (untrusted data); absent when there are none. */
  nearby?: NearbyMatter[];
  /** Working logs of this ticket's latest earlier rounds, oldest first (5.2). */
  session?: string[];
  /** Hands the kernel this round's working log (tool calls, short results, decision) to keep. */
  record?: (entry: string) => void;
  /** What happened outside the chat since the last round, e.g. a followed pull request was merged (M7; untrusted data). */
  events?: string[];
  /** Set on a second look (重看): this matter's drafts and questions that expired undecided. */
  expired?: ExpiredWork;
  /** Images of the messages to handle (at most a few); absent when there are none or they could not be fetched. */
  images?: BrainImage[];
  /** The owner's playbook: where to find what, working conventions (owner-written, trusted). */
  playbook?: string;
  /** Notes Jarvis learned and the owner accepted (trusted; the owner's playbook wins on conflict). */
  learned?: PlaybookNote[];
  /** Absent when there is nothing to learn from yet. */
  voice?: OwnerVoice;
  /** Other conversations the owner allowed this task to read, by name. */
  readable?: string[];
  /** Available owner-configured workflows (`workflows/*.yaml`); absent when none are configured. */
  workflows?: { id: string; name: string; description: string; suggestWhen?: string }[];
  /** Active workflow execution on this ticket, when one is running or waiting. */
  activeWorkflow?: { id: string; name: string; repo: string; state: string; stage: string; step: string; changeUrl?: string | null };
  /** Safe metadata catalog of local skills & MCP servers installed for full-env workers. */
  workerCapabilities?: WorkerCapabilityCatalog;
  contextIncomplete: boolean;
  capabilities: CapabilitySession;
  signal: AbortSignal;
}

/** What a decision says about its ticket: a new running summary, and whether the matter is finished. */
export interface TicketUpdate {
  /** A better title as the matter moves on (the first message's words often stop fitting). */
  title?: string;
  note?: string;
  done?: boolean;
  /** One fact worth keeping in the ticket's topic memory. */
  remember?: string;
  /** A condition to wait for; the kernel checks it without the model and wakes the ticket (M7). */
  wait?: WaitSpec;
}

/** One thing a thought may lead to. */
export type BrainAction =
  /** `deferMinutes`: the reply only promises a later answer; the ticket owes one until then. */
  /** `then`: what to get done once the reply is out (the reply says it will be done); started as a delegation. */
  /** `resolves`: the asks (shown in `ticket.asks`) this reply answers; the kernel picks the message it quotes and whom it @s from them. */
  /** `stillNeeded`: why it still goes out though the owner already spoke after an ask it answers (shown on the card). */
  /** `attachments`: labels of `files` to send with it (f1, f2…). */
  | { kind: 'reply'; draft: string; confidence: number; riskHint: RiskLevel; summary: string; deferMinutes?: number; then?: FollowAction; resolves?: string[]; stillNeeded?: string; attachments?: string[] }
  /** `options`: 2–4 one-tap answers; the owner may still type their own. */
  | { kind: 'ask_owner'; question: string; options?: string[]; summary: string }
  | { kind: 'notify_owner'; notice: string; summary: string }
  | { kind: 'ignore'; summary: string }
  /** `fullEnvironment`: ask the owner to let this run use their full environment (M8). */
  /** `session`: one of the owner's own sessions (from `work_sessions_search`) to continue, with that session's assistant. */
  /** `ownerChose`: the owner named `worker` (counted only where the owner's own words are in the task). */
  | { kind: 'delegate'; worker: string; mode: WorkerMode; brief: string; repo: string | null; summary: string; fullEnvironment?: boolean; session?: string; continueWork?: string; ownerChose?: boolean }
  /** Ask the owner on a card to let this task read another watched conversation, named as the brain knows it. */
  | { kind: 'request_read'; conversation: string; platform?: 'lark' | 'slack'; reason: string; summary: string }
  /** Start a configured multi-stage workflow on this ticket (DESIGN-FORGE-WORKFLOW.md §5). */
  | { kind: 'start_workflow'; workflow: string; repo: string; summary: string };

/** What one thought may do together, at most one of each: every one goes its own way through policy and approval. */
export type CombinableAction = Extract<BrainAction, { kind: 'reply' | 'delegate' | 'ask_owner' | 'notify_owner' }>;

export type BrainDecision = BrainAction & {
  /** Further actions of the same thought; counted only when the decision itself is a combinable one. */
  also?: CombinableAction[];
  ticket?: TicketUpdate;
  /** Suggested changes to the learned playbook; from a colleague round they are only proposals for the owner's card. */
  playbook?: PlaybookEdit[];
  /** Asks that no longer need an answer (overturned, answered by someone else or by the owner, withdrawn); only this ticket's open ones count. */
  asks?: AskClosure[];
};

export interface AskClosure {
  id: string;
  /** `owner_answered`: what the owner said after it answered it; only for asks the owner spoke after. */
  status: 'superseded' | 'handed_off' | 'withdrawn' | 'owner_answered';
  why: string;
}

/** The ticket a colleague task is a round of, as the brain sees it. */
export interface TicketContext {
  title: string;
  requester: string;
  openedAt: number;
  notes: string | null;
  /** Earlier rounds on this ticket, oldest first. */
  earlier: { at: number; outcome: string; summary: string }[];
  /** Set while a sent reply promised a later answer that has not been given. */
  owes?: string;
  /** Where the ticket stood before this round, as the kernel observed it (not what earlier rounds claimed). */
  status: string;
  /**
   * Who still waits on the owner in this matter and for what; `refs` are their messages in this round's context. Untrusted.
   * `ownerSaid`: what the owner said in the conversation after the ask (待核对): the brain closes it or says why a reply is still needed.
   * `drafted`: a draft that answers it already awaits the owner's yes.
   */
  asks?: { id: string; from: string; summary: string; since: number; refs: string[]; ownerSaid?: { at: number; text: string; ref?: string }[]; drafted?: true }[];
  /** What is under way for this matter besides this round: drafts and questions before the owner, an assistant at work. */
  doing?: string[];
}

/** A task the owner gave Jarvis in their private chat with the bot (R2, third kind). */
export interface OwnerTaskInput {
  taskId: string;
  owner: { name: string; aliases: string[] };
  /** IANA time zone for showing times (the owner's); UTC when absent. */
  timeZone?: string;
  /** Earlier messages of the owner's chat with the bot, both sides. */
  history: ContextMessage[];
  requests: ContextMessage[];
  /** The watched conversations the owner can ask about, by name and platform; `handedOffUntil` (local time) while another agent minds one. */
  conversations: { name: string; kind: ConversationKind; platform?: 'lark' | 'slack'; handedOffUntil?: string }[];
  /** Reports from workers this task delegated to (untrusted data). */
  workerReports: { worker: string; brief: string; report: string }[];
  /** Revision notes the owner gave on a proposed reply card for this task. */
  ownerNotes?: { question: string; answer: string }[];
  /** Files those workers delivered for this task, by label; a reply may carry them (DESIGN-FILES.md). Untrusted. */
  files?: BrainFile[];
  workers: { name: string; description: string }[];
  repos: string[];
  canDelegate: boolean;
  delegations?: DelegationBudget;
  /** The owner's local time and zone, for writing due times. */
  now: string;
  /** Open follow-ups, so the owner can ask about or cancel them. */
  followUps: { id: string; what: string; due: string }[];
  /** Open tickets, with where each one listens (conversation names, never IDs); `state` is the observed status. */
  tickets: { id: string; title: string; state: string; where: string[]; notes: string | null }[];
  /** Topics with the conversations they cover (by name) and their remembered facts. */
  topics: { id: string; name: string; where: string[]; facts: string[] }[];
  /** The owner's proactive rules, with their latest runs in words. */
  rules: { id: string; text: string; trigger: string; mode: RuleMode; recent: string[] }[];
  /**
   * Set when this task is a rule firing rather than the owner's message: the
   * rule (the owner's own instruction) and what triggered it (data).
   */
  rule?: { text: string; trigger: string; event: string };
  /** Images of the owner's new messages (e.g. a screenshot); their content is data. */
  images?: BrainImage[];
  /** The owner's playbook: where to find what, working conventions (owner-written, trusted). */
  playbook?: string;
  /** Notes Jarvis learned and the owner accepted (trusted; the owner's playbook wins on conflict). */
  learned?: PlaybookNote[];
  contextIncomplete: boolean;
  capabilities: CapabilitySession;
  signal: AbortSignal;
  /** The owner's recent delegations from the bot chat, newest first; a follow-up may continue one. */
  recentWork?: { id: string; brief: string; worker: string; at: string }[];
  /** Delegations currently running in the background so parallel owner turns avoid duplicating work. */
  runningWork?: { worker: string; brief: string; startedAt: string }[];
  /** Available owner-configured workflows (`workflows/*.yaml`); absent when none are configured. */
  workflows?: { id: string; name: string; description: string; suggestWhen?: string }[];
  /** Safe metadata catalog of local skills & MCP servers installed for full-env workers. */
  workerCapabilities?: WorkerCapabilityCatalog;
}

/** Composable owner-mode actions that can be bundled into one `respond` turn and executed sequentially by the kernel. */
export type OwnerAction =
  | { kind: 'add_follow_up'; what: string; dueAt: string; summary: string }
  | { kind: 'cancel_follow_up'; followUpId: string; summary: string }
  | { kind: 'handoff_conversation'; conversations: string[]; platform?: 'lark' | 'slack'; hours?: number; summary: string }
  | { kind: 'resume_conversation'; conversations: string[]; platform?: 'lark' | 'slack'; summary: string }
  | { kind: 'close_ticket'; ticketId: string; how: 'end' | 'stop'; summary: string }
  | { kind: 'rename_topic'; topicId: string; name: string; summary: string }
  | { kind: 'edit_playbook'; edits: PlaybookEdit[]; summary: string };

export type OwnerDecision =
  /** `attachments`: labels of `files` to send the owner with it. `actions`: composable owner actions executed before replying. */
  | { kind: 'respond'; text: string; summary: string; attachments?: string[]; actions?: OwnerAction[] }
  /** Renew the channel's user login: a card with the official authorization page. */
  | { kind: 'renew_login'; summary: string }
  /** A message for a watched conversation, sent as the owner only after the owner approves the card. */
  | { kind: 'propose_message'; conversation: string; platform?: 'lark' | 'slack'; text: string; summary: string; attachments?: string[] }
  /** `continueWork`: one of `recentWork`'s IDs, to carry on in that work's directory and worker session. */
  | { kind: 'delegate'; worker: string; mode: WorkerMode; brief: string; repo: string | null; summary: string; session?: string; continueWork?: string; ownerChose?: boolean }
  /** `dueAt`: ISO 8601 with offset, as the brain wrote it; the kernel validates it. */
  | { kind: 'add_follow_up'; what: string; dueAt: string; summary: string }
  | { kind: 'cancel_follow_up'; followUpId: string; summary: string }
  /** `end`: done, a later message may resume it; `stop`: it takes nothing more. */
  | { kind: 'close_ticket'; ticketId: string; how: 'end' | 'stop'; summary: string }
  /** Subscribes a ticket to a watched conversation; in a group, to one person there. */
  | { kind: 'attach_thread'; ticketId: string; conversation: string; platform?: 'lark' | 'slack'; person?: string; summary: string }
  | { kind: 'rename_topic'; topicId: string; name: string; summary: string }
  /** A proactive rule (7.3); the kernel checks the trigger and asks the owner on a card before adding it. */
  | { kind: 'add_rule'; text: string; trigger: RuleTrigger; summary: string }
  /** Raising a rule's mode waits for the owner's card; lowering applies at once. */
  | { kind: 'set_rule_mode'; ruleId: string; mode: RuleMode; summary: string }
  | { kind: 'delete_rule'; ruleId: string; summary: string }
  /** Watch a group chat found by name (optionally on one platform); the owner picks it on a card before the config file changes. */
  | { kind: 'watch_group'; query: string; platform?: 'lark' | 'slack'; summary: string }
  /** Stop watching a listed conversation, after the owner confirms on a card. */
  | { kind: 'unwatch_conversation'; conversation: string; platform?: 'lark' | 'slack'; summary: string }
  /** Add an external allowlisted MCP server to config.yaml after probing / OAuth & owner confirmation (R1/R3/R4). */
  | {
    kind: 'add_mcp_server';
    /** Official preset name from the curated catalog (e.g. `linear`, `notion`, `sentry`, `figma`, `vercel`, `atlassian`). */
    preset?: string;
    id?: string;
    transport?: 'stdio' | 'http';
    command?: string;
    args?: string[];
    envKeys?: string[];
    url?: string;
    headersEnv?: Record<string, string>;
    timeoutSeconds?: number;
    tools?: { name: string; risk: 0 | 1 | 2; scope?: 'owner' | 'all'; description?: string }[];
    summary: string;
  }
  /** Another agent minds watched conversations for a while (托管): kept as history, no brain; absent hours: the configured default. */
  | { kind: 'handoff_conversation'; conversations: string[]; platform?: 'lark' | 'slack'; hours?: number; summary: string }
  /** Jarvis takes handed-off conversations back before their window ends. */
  | { kind: 'resume_conversation'; conversations: string[]; platform?: 'lark' | 'slack'; summary: string }
  /** Learned playbook edits: applied at once when the round is the owner's own words, else proposed on a card. */
  | { kind: 'edit_playbook'; edits: PlaybookEdit[]; summary: string }
  /** Start a configured multi-stage workflow for the owner (DESIGN-FORGE-WORKFLOW.md §5). */
  | { kind: 'start_workflow'; workflow: string; repo: string; summary: string }
  | { kind: 'ignore'; summary: string };

/**
 * Why a group message might be for the owner: it names the owner, it @s everyone,
 * or it follows something of the owner's (a live thread, a request, a recent ask).
 */
export type UnsureBasis = 'named' | 'broadcast' | 'follow_up';

/** What the router sees: the new request and the open tickets it might belong to. */
export interface RouteInput {
  /**
   * The new messages, `ref` m1, m2… in order; untrusted data. `to`: whom each is for ('主人' for the owner), when known.
   * `unsure`: not surely for the owner; the router may say it is not (`not_for_owner`). `basis`: why it was asked.
   */
  messages: { ref: string; from: string; to?: string[]; unsure?: true; basis?: UnsureBasis; text: string }[];
  /** The talk just before the first unsure message, oldest first, to understand it by; untrusted, not to be routed. */
  before?: { from: string; text: string }[];
  conversation: { name: string; kind: ConversationKind };
  /** `here`: the ticket already follows this thread. `asks`: who still waits on the owner there, and for what. `topic`: the ref of the one it is filed under. */
  tickets: { id: string; title: string; notes: string | null; where: string[]; here: boolean; asks: { id: string; from: string; summary: string }[]; topic?: string }[];
  /** The owner's long-running areas a matter may be filed under; absent when there are none. */
  topics?: RouteTopic[];
  /** Repository/project names the owner actively worked on recently (auto-extracted from local work sessions, read-only hint). */
  recentProjects?: readonly string[];
  signal: AbortSignal;
}

/** A topic as the router sees it, `ref` t1, t2…; its texts are data. */
export interface RouteTopic {
  ref: string;
  name: string;
  /** What it is about, when known. */
  description?: string;
  /** The latest few facts remembered about it, clipped: only to tell what belongs to it. */
  facts: string[];
  /** What the fixed rules noticed in the new messages (their conversation, a repo, a keyword): a clue, not an answer. */
  hint?: 'conversation' | 'repo' | 'keyword';
}

/** Where some of the new messages go: an existing matter, a new one, or nowhere (thanks, OK; only beside a live ticket). */
export type RouteTarget =
  | { kind: 'join'; ticketId: string }
  | { kind: 'new'; title?: string }
  | { kind: 'ignore' }
  /** An unsure message that is not for the owner after all: kept as history only. */
  | { kind: 'not_for_owner' };

/**
 * Someone in these messages waits on the owner: a new ask opened by the message
 * `ref` (its sender is the asker), or more of an existing ask (`extend`).
 */
export interface RouteAsk {
  ref: string;
  summary: string;
  extend?: string;
}

/**
 * The router's answer, message by message (design: matters and asks). Messages
 * it leaves out follow the conversation rules. `affects`: what these messages
 * change for another matter, kept for that matter's next round (untrusted).
 * `topic`: the ref of the topic a new matter (or one without a topic) belongs
 * to; null: none of them; absent: not said, the fixed rules decide.
 */
export interface RouteDecision {
  items: { refs: string[]; target: RouteTarget; asks?: RouteAsk[]; topic?: string | null }[];
  affects?: { ticketId: string; note: string }[];
  reason: string;
}

/** The matters no topic took lately, for one suggestion of a new topic. All texts are data. */
export interface TopicSuggestionInput {
  /** `ref` m1, m2… oldest first; `where`: the conversation it came from. */
  tickets: { ref: string; title: string; where: string }[];
  /** The topics there are already. */
  topics: { name: string; description?: string }[];
  /** Names the owner turned down lately. */
  declined: string[];
  signal: AbortSignal;
}

/** A new long-running area the brain sees in them; nothing is made of it until the owner accepts. */
export interface TopicSuggestion {
  name: string;
  /** What belongs to it, in a sentence. */
  description: string;
  /** The matters it would take. */
  refs: string[];
}

/**
 * A local action the brain may judge (owner opted in, R4 as amended): running
 * a colleague's delegation in the owner's full environment, or one of Codex's
 * requests to go beyond its sandbox. Everything here is untrusted.
 */
export interface LocalActionCheck {
  /** Whether a colleague's delegation may run in the owner's full environment. */
  kind: 'environment';
  brief: string;
  repo: string | null;
  /** investigate: read-only; fix: changes in its own worktree; act: does things as the owner. */
  mode: WorkerMode;
  /** The owner gave this task (private chat with the bot); false: a colleague's message led to it. */
  ownerTask: boolean;
  /** It continues one of the owner's own sessions. */
  continuesSession: boolean;
  signal: AbortSignal;
}

export interface LocalActionVerdict {
  /** True only when the brain is confident it cannot harm the machine or leak anything. */
  safe: boolean;
  reason: string;
}

export interface Brain {
  run(input: BrainInput): Promise<BrainDecision>;
  /** Judges a local action; brains without it leave every such action to the owner. */
  readonly judgeLocal?: ((input: LocalActionCheck) => Promise<LocalActionVerdict>) | undefined;
  /** A fast model's routing call; brains without it leave routing to the thread rules. */
  readonly route?: ((input: RouteInput) => Promise<RouteDecision>) | undefined;
  /** At most one topic worth proposing to the owner; brains without it leave proposals to the fixed rules. */
  readonly suggestTopic?: ((input: TopicSuggestionInput) => Promise<TopicSuggestion | null>) | undefined;
  /** Owner mode; brains without it leave owner requests unanswered. */
  runOwnerTask?(input: OwnerTaskInput): Promise<OwnerDecision>;
}
