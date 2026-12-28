import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { MergeMethod } from './forge.ts';
import { redact } from './redact.ts';
import type { FollowAction, Message } from './types.ts';
import type { RuleMode, RuleTrigger } from './rules.ts';
import type { WaitSpec } from './waits.ts';
import type { ResolvedWorkflowSpec, WorkflowRunContext, WorkflowRunState, WorkflowStageKind } from './workflow.ts';

export type TaskState = 'open' | 'working' | 'waiting_owner' | 'done' | 'failed' | 'uncertain';

export interface TaskRecord {
  id: string;
  conversationId: string;
  state: TaskState;
  createdAt: number;
  updatedAt: number;
  clarifyRounds: number;
  ownerNotes: { question: string; answer: string }[];
  outcome: string | null;
  /** The ticket this task is a round of; null for tasks from before tickets. */
  ticketId: string | null;
  /** The brain's one-line account of this round; null until decided or once purged. */
  summary: string | null;
  /** The brain's working log of this round (5.2); null if none or once purged. */
  log: string | null;
  /** Outside events this round answers to, e.g. a followed pull request was merged (M7); untrusted data. */
  events: string[];
  /**
   * The round this one was split off when one thought led to several actions; null for a round of its own. The two are
   * one family: messages, owner notes, limits, worker reports and delivered files are kept once, under the origin.
   */
  originId: string | null;
}

export type ApprovalKind = 'reply' | 'clarify' | 'action' | 'read' | 'workflow';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled' | 'superseded';

export interface ReplyPayload {
  draft: string;
  replyToMessageId: string | null;
  /** Absent on payloads written before thread support (treated as false). */
  inThread?: boolean;
  /** Where to send, when not the task's own conversation (a message the owner asked for); bound by the hash. */
  conversationId?: string;
  /** The reply only promises a later answer, due this many minutes after it is sent. */
  deferMinutes?: number;
  /** What gets done once the reply is out; bound by the hash, shown on the card. */
  then?: FollowAction;
  /** The asks this reply answers (marked answered once it is sent), and who they are from, for the card; bound by the hash. */
  askIds?: string[];
  answers?: { from: string; summary: string }[];
  /** Other askers the reply @s; bound by the hash. */
  mentions?: { id: string; name: string | null }[];
  /** It answers asks the owner already spoke after: why the brain still suggests sending it (card only). */
  stillNeeded?: string;
  /** Files sent after the text, in its topic or thread (DESIGN-FILES.md); bound by the hash (all but the preview). */
  attachments?: ReplyAttachment[];
  /** Written on a second look, after an earlier one expired (card only). */
  again?: true;
  level: number;
  reasons: string[];
  summary: string;
}

/** A delivered file as a reply carries it. */
export interface ReplyAttachment {
  id: string;
  name: string;
  kind: string;
  size: number;
  sha256: string;
  verdict: 'clean' | 'secret' | 'unscanned';
  /** For the card only. */
  preview: string;
}

export interface ClarifyPayload {
  question: string;
  /** One-tap answers offered on the card; bound by the approval hash. */
  options?: string[];
  /** Asked on a second look, after an earlier one expired (card only). */
  again?: true;
  summary: string;
}

/** The brain asks to read another watched conversation for this task; the owner allows or not. */
export interface ReadPayload {
  conversationId: string;
  conversationName: string;
  /** The brain's words (untrusted), shown to the owner. */
  reason: string;
  summary: string;
}

export interface ActionPayload {
  capability: string;
  args: unknown;
  targets: string[];
  level: number;
  description: string;
  /** Re-think the task once the owner decides (the task waits meanwhile). */
  resumeTask: boolean;
  /** How the card reads, for approvals Jarvis raises itself rather than for a request (display only; not in the hash). */
  display?: { title: string; sections: { label: string; text: string }[]; yes: string; no: string };
}

export interface WorkflowApprovalPayload {
  runId: string;
  workflowId: string;
  workflowName: string;
  stageId: string;
  stageName: string;
  stageKind: WorkflowStageKind;
  attempt: number;
  repo: string;
  changeNumber?: number | null;
  headSha?: string | null;
  method?: MergeMethod;
  /** All stage IDs bundled into this single Gate Card (`approve_all` approves all of them). */
  bundledStageIds?: string[];
  summary: string;
}

export interface ApprovalRecord {
  id: string;
  taskId: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  hash: string;
  nonce: string;
  /** Null once purged by retention. */
  payload: ReplyPayload | ClarifyPayload | ActionPayload | ReadPayload | WorkflowApprovalPayload | null;
  cardMessageId: string | null;
  cardSynced: boolean;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  /** Why the owner turned a reply down: a code of `feedbackReasons`, never text. */
  feedback: string | null;
  /** An expired draft or question's second look (重看): waits for the owner to be back, was had, or is not to be. Null: none due. */
  relook: 'waiting' | 'done' | 'dropped' | null;
}

/** What a new approval is made of; the rest is set as it goes. */
export type NewApproval = Omit<ApprovalRecord, 'cardMessageId' | 'cardSynced' | 'decidedAt' | 'status' | 'feedback' | 'relook'>;

export type OutboxStatus = 'sending' | 'sent' | 'failed' | 'uncertain';

export interface OutboxRecord {
  id: string;
  taskId: string;
  approvalId: string | null;
  conversationId: string;
  idempotencyKey: string;
  status: OutboxStatus;
  messageId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AuditRecord {
  seq: number;
  at: number;
  type: string;
  taskId: string | null;
  data: unknown;
}

/** Settings key prefix for hand-off windows, by conversation ID. */
const handoffPrefix = 'handoff.until.';

const migrations: readonly string[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    sender_name TEXT,
    sender_is_bot INTEGER NOT NULL,
    text TEXT,
    mentions TEXT NOT NULL,
    parent_id TEXT,
    root_id TEXT,
    thread_id TEXT,
    created_at INTEGER NOT NULL,
    recalled INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    task_id TEXT
  );
  CREATE INDEX messages_conversation ON messages (conversation_id, created_at);
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    clarify_rounds INTEGER NOT NULL DEFAULT 0,
    owner_notes TEXT NOT NULL DEFAULT '[]',
    outcome TEXT
  );
  CREATE INDEX tasks_conversation ON tasks (conversation_id, state);
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    hash TEXT NOT NULL,
    nonce TEXT NOT NULL,
    payload TEXT,
    card_message_id TEXT,
    card_synced INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE INDEX approvals_task ON approvals (task_id, status);
  CREATE UNIQUE INDEX approvals_card ON approvals (card_message_id);
  CREATE TABLE outbox (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    approval_id TEXT,
    conversation_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    message_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX outbox_approval ON outbox (approval_id);
  CREATE TABLE processed_events (event_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    type TEXT NOT NULL,
    task_id TEXT,
    data TEXT NOT NULL
  );
  CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  `,
  `
  ALTER TABLE messages ADD COLUMN is_request INTEGER NOT NULL DEFAULT 0;
  UPDATE messages SET is_request = 1 WHERE sender_is_bot = 0;
  `,
  `
  CREATE TABLE worker_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    worker TEXT NOT NULL,
    repo TEXT,
    status TEXT NOT NULL,
    brief TEXT,
    report TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX worker_runs_task ON worker_runs (task_id, status);
  `,
  `
  CREATE TABLE changes (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    content_hash TEXT NOT NULL,
    payload TEXT,
    created_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE follow_ups (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES tasks (id),
    what TEXT,
    due_at INTEGER NOT NULL,
    state TEXT NOT NULL,
    nonce TEXT NOT NULL,
    card_message_id TEXT,
    reminded_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX follow_ups_due ON follow_ups (state, due_at);
  CREATE INDEX follow_ups_card ON follow_ups (card_message_id);
  `,
  `
  CREATE TABLE tickets (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    topic_id TEXT,
    state TEXT NOT NULL,
    basis TEXT NOT NULL,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE INDEX tickets_state ON tickets (state, updated_at);
  CREATE TABLE subscriptions (
    ticket_id TEXT NOT NULL REFERENCES tickets (id),
    thread_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (ticket_id, thread_key)
  );
  CREATE INDEX subscriptions_thread ON subscriptions (thread_key);
  ALTER TABLE tasks ADD COLUMN ticket_id TEXT REFERENCES tickets (id);
  `,
  `
  ALTER TABLE tasks ADD COLUMN summary TEXT;
  `,
  `
  CREATE TABLE topics (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    conversations TEXT NOT NULL,
    repos TEXT NOT NULL,
    keywords TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE topic_facts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_id TEXT NOT NULL REFERENCES topics (id),
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX topic_facts_topic ON topic_facts (topic_id, seq);
  `,
  `
  CREATE TABLE inbox (
    message_id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL REFERENCES topics (id),
    created_at INTEGER NOT NULL,
    digested_at INTEGER
  );
  `,
  `
  ALTER TABLE tasks ADD COLUMN log TEXT;
  `,
  `
  ALTER TABLE tasks ADD COLUMN events TEXT;
  `,
  `
  CREATE TABLE waits (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets (id),
    spec TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    deadline_at INTEGER NOT NULL,
    checked_at INTEGER,
    resolved_at INTEGER
  );
  CREATE INDEX waits_open ON waits (state, deadline_at);
  `,
  `
  CREATE TABLE rules (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    trigger TEXT NOT NULL,
    mode TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    fired_day TEXT,
    fired_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE rule_runs (
    id TEXT PRIMARY KEY,
    rule_id TEXT NOT NULL,
    task_id TEXT,
    event TEXT,
    mode TEXT NOT NULL,
    state TEXT NOT NULL,
    summary TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX rule_runs_state ON rule_runs (state, created_at);
  `,
  `
  ALTER TABLE messages ADD COLUMN images TEXT;
  `,
  `
  CREATE TABLE asks (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets (id),
    asker_id TEXT NOT NULL,
    asker_name TEXT,
    summary TEXT NOT NULL,
    status TEXT NOT NULL,
    message_ids TEXT NOT NULL,
    answered_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX asks_ticket ON asks (ticket_id, status);
  ALTER TABLE tickets ADD COLUMN pending_events TEXT;
  -- Each open ticket gets one open ask; the next migration closes those whose last round already answered or set it aside.
  INSERT INTO asks (id, ticket_id, asker_id, summary, status, message_ids, created_at, updated_at)
    SELECT 'ask-' || id, id, json_extract(basis, '$.requesterId'), title, 'open', '[]', updated_at, updated_at
    FROM tickets WHERE state = 'open';
  `,
  `
  UPDATE asks SET
    status = CASE (SELECT t.outcome FROM tasks t WHERE t.ticket_id = asks.ticket_id ORDER BY t.created_at DESC, t.id DESC LIMIT 1)
      WHEN 'replied' THEN 'answered' WHEN 'notified' THEN 'answered' ELSE 'withdrawn' END,
    closed_at = updated_at
  WHERE status = 'open' AND id = 'ask-' || ticket_id AND message_ids = '[]'
    AND (SELECT t.outcome FROM tasks t WHERE t.ticket_id = asks.ticket_id ORDER BY t.created_at DESC, t.id DESC LIMIT 1)
      IN ('replied', 'notified', 'ignored', 'router_ignored', 'owner_ignored', 'owner_rejected', 'cancelled_by_pause');
  `,
  `
  -- What the owner said in the conversation after an open ask (待核对), as message IDs.
  ALTER TABLE asks ADD COLUMN owner_said TEXT;
  ALTER TABLE asks ADD COLUMN owner_said_at INTEGER;
  `,
  `
  -- Files a worker delivered (DESIGN-FILES.md); the bytes live in the archive by sha256.
  CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    run_id TEXT NOT NULL,
    label TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    verdict TEXT NOT NULL,
    preview TEXT,
    summary TEXT,
    created_at INTEGER NOT NULL,
    purged_at INTEGER
  );
  CREATE INDEX attachments_task ON attachments (task_id);
  CREATE INDEX attachments_sha ON attachments (sha256);
  `,
  `
  -- Generic multi-stage Workflow v1 runs (DESIGN-FORGE-WORKFLOW.md §5).
  CREATE TABLE workflow_runs (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets (id),
    task_id TEXT NOT NULL REFERENCES tasks (id),
    conversation_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    state TEXT NOT NULL,
    current_stage_id TEXT NOT NULL,
    stage_attempts TEXT NOT NULL,
    context_json TEXT NOT NULL,
    spec_snapshot TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX workflow_runs_ticket ON workflow_runs (ticket_id, state);
  CREATE INDEX workflow_runs_state ON workflow_runs (state, updated_at);
  ALTER TABLE waits ADD COLUMN workflow_run_id TEXT;
  `,
  `
  ALTER TABLE approvals ADD COLUMN feedback TEXT;
  `,
  `
  -- What a topic is about, and the conversation each fact was learned in (null: not known, as for facts from before).
  ALTER TABLE topics ADD COLUMN description TEXT;
  ALTER TABLE topic_facts ADD COLUMN source TEXT;
  `,
  `
  -- Whether an expired draft or question waits for a second look ('waiting'), had it ('done') or is not to have it
  -- ('dropped'); null for all that expired before this, so an upgrade brings nothing back.
  ALTER TABLE approvals ADD COLUMN relook TEXT;
  `,
  `
  -- The round a split-off one came from (one thought, several actions); null for a round of its own.
  ALTER TABLE tasks ADD COLUMN origin_id TEXT;
  CREATE INDEX tasks_origin ON tasks (origin_id) WHERE origin_id IS NOT NULL;
  `,
];

/** A file a worker delivered for a task; `label` (f1, f2…) is how the brain names it. */
export interface AttachmentRecord {
  id: string;
  taskId: string;
  runId: string;
  label: string;
  /** Untrusted (the worker named it); never logged. */
  name: string;
  kind: string;
  size: number;
  sha256: string;
  verdict: 'clean' | 'secret' | 'unscanned';
  /** Untrusted data; never logged. */
  preview: string;
  summary: string | null;
  createdAt: number;
}

function toAttachment(row: Row): AttachmentRecord {
  return {
    id: str(row, 'id'),
    taskId: str(row, 'task_id'),
    runId: str(row, 'run_id'),
    label: str(row, 'label'),
    name: str(row, 'name'),
    kind: str(row, 'kind'),
    size: num(row, 'size'),
    sha256: str(row, 'sha256'),
    verdict: str(row, 'verdict') as AttachmentRecord['verdict'],
    preview: strOrNull(row, 'preview') ?? '',
    summary: strOrNull(row, 'summary'),
    createdAt: num(row, 'created_at'),
  };
}

/**
 * Someone waiting on the owner for something, under a matter (ticket). Opened
 * by the router or the kernel; `answered` only once a reply naming it was sent;
 * `owner_answered` when the brain finds the owner's own words answered it (or a
 * day passed after the owner spoke).
 */
export type AskStatus = 'open' | 'answered' | 'superseded' | 'withdrawn' | 'handed_off' | 'owner_answered';

export interface AskRecord {
  id: string;
  ticketId: string;
  askerId: string;
  askerName: string | null;
  /** What they wait for, in a sentence; untrusted text, never logged. */
  summary: string;
  status: AskStatus;
  /** The messages that make up the ask, oldest first. */
  messageIds: string[];
  /** The outbox entry of the reply that answered it. */
  answeredBy: string | null;
  /** The owner's messages in its conversation after it, while open (待核对 when not empty). */
  ownerSaid: string[];
  /** When the owner first spoke after it (message time). */
  ownerSaidAt: number | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

function toAsk(row: Row): AskRecord {
  return {
    id: str(row, 'id'),
    ticketId: str(row, 'ticket_id'),
    askerId: str(row, 'asker_id'),
    askerName: strOrNull(row, 'asker_name'),
    summary: str(row, 'summary'),
    status: str(row, 'status') as AskStatus,
    messageIds: JSON.parse(str(row, 'message_ids')) as string[],
    answeredBy: strOrNull(row, 'answered_by'),
    ownerSaid: JSON.parse(strOrNull(row, 'owner_said') ?? '[]') as string[],
    ownerSaidAt: numOrNull(row, 'owner_said_at'),
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
    closedAt: numOrNull(row, 'closed_at'),
  };
}

export interface RuleRecord {
  id: string;
  text: string;
  trigger: RuleTrigger;
  mode: RuleMode;
  createdAt: number;
  updatedAt: number;
  firedDay: string | null;
  firedCount: number;
}

function toRule(row: Row): RuleRecord {
  return {
    id: str(row, 'id'),
    text: str(row, 'text'),
    trigger: JSON.parse(str(row, 'trigger')) as RuleTrigger,
    mode: str(row, 'mode') as RuleMode,
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
    firedDay: strOrNull(row, 'fired_day'),
    firedCount: num(row, 'fired_count'),
  };
}

/**
 * One firing of a rule. `queued` until it gets the owner chat; `running` while
 * the brain thinks; then `shadow` (recorded only), `proposed` (card sent),
 * `approved` / `declined` (the owner's answer), `done`, `refused` or `failed`.
 */
export interface RuleRunRecord {
  id: string;
  ruleId: string;
  taskId: string | null;
  /** What triggered it; untrusted data, null once purged. */
  event: string | null;
  mode: RuleMode;
  state: 'queued' | 'running' | 'shadow' | 'proposed' | 'approved' | 'declined' | 'done' | 'refused' | 'failed';
  summary: string | null;
  createdAt: number;
}

function toRuleRun(row: Row): RuleRunRecord {
  return {
    id: str(row, 'id'),
    ruleId: str(row, 'rule_id'),
    taskId: strOrNull(row, 'task_id'),
    event: strOrNull(row, 'event'),
    mode: str(row, 'mode') as RuleMode,
    state: str(row, 'state') as RuleRunRecord['state'],
    summary: strOrNull(row, 'summary'),
    createdAt: num(row, 'created_at'),
  };
}

/** A condition a ticket waits for (M7), checked by the kernel without the model. */
export interface WaitRecord {
  id: string;
  ticketId: string;
  workflowRunId: string | null;
  spec: WaitSpec;
  state: 'open' | 'met' | 'expired' | 'cancelled';
  createdAt: number;
  deadlineAt: number;
  checkedAt: number | null;
}

function toWait(row: Row): WaitRecord {
  return {
    id: str(row, 'id'),
    ticketId: str(row, 'ticket_id'),
    workflowRunId: strOrNull(row, 'workflow_run_id'),
    spec: JSON.parse(str(row, 'spec')) as WaitSpec,
    state: str(row, 'state') as WaitRecord['state'],
    createdAt: num(row, 'created_at'),
    deadlineAt: num(row, 'deadline_at'),
    checkedAt: numOrNull(row, 'checked_at'),
  };
}

/** One persisted multi-stage workflow execution (DESIGN-FORGE-WORKFLOW.md §5.4). */
export interface WorkflowRunRecord {
  id: string;
  ticketId: string;
  taskId: string;
  conversationId: string;
  workflowId: string;
  repo: string;
  state: WorkflowRunState;
  currentStageId: string;
  stageAttempts: Record<string, number>;
  context: WorkflowRunContext;
  spec: ResolvedWorkflowSpec;
  createdAt: number;
  updatedAt: number;
}

function toWorkflowRun(row: Row): WorkflowRunRecord {
  return {
    id: str(row, 'id'),
    ticketId: str(row, 'ticket_id'),
    taskId: str(row, 'task_id'),
    conversationId: str(row, 'conversation_id'),
    workflowId: str(row, 'workflow_id'),
    repo: str(row, 'repo'),
    state: str(row, 'state') as WorkflowRunState,
    currentStageId: str(row, 'current_stage_id'),
    stageAttempts: JSON.parse(str(row, 'stage_attempts')) as Record<string, number>,
    context: JSON.parse(str(row, 'context_json')) as WorkflowRunContext,
    spec: JSON.parse(str(row, 'spec_snapshot')) as ResolvedWorkflowSpec,
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
  };
}

/** A long-running area of the owner's work (6.2): what it covers, by conversation ID, repo and keyword. */
export interface TopicRecord {
  id: string;
  name: string;
  /** What belongs to it, in a sentence; null when never said. */
  description: string | null;
  conversations: string[];
  repos: string[];
  keywords: string[];
  createdAt: number;
  updatedAt: number;
}

function toTopic(row: Row): TopicRecord {
  return {
    id: str(row, 'id'),
    name: str(row, 'name'),
    description: strOrNull(row, 'description'),
    conversations: JSON.parse(str(row, 'conversations')) as string[],
    repos: JSON.parse(str(row, 'repos')) as string[],
    keywords: JSON.parse(str(row, 'keywords')) as string[],
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
  };
}

export type TicketState = 'open' | 'ended' | 'stopped';

/** Why a ticket may exist: where the request came from and how strongly it was made. */
export interface TicketBasis {
  /** `github` / `forge`: one of the owner's code-hosting notifications (M7 / CodeForge). */
  source: 'lark' | 'slack' | 'owner' | 'github' | 'forge';
  /** The thread the request arrived on, e.g. `lark:<chat>` or `lark:<chat>#<thread>`. */
  thread: string;
  requesterId: string;
  /** `explicit`: a request (or the owner's task); `followup`: reached the ticket through a subscription. */
  /** Explicit request, follow-up, or a group @all broadcast (which does not capture later unmentioned posts). */
  strength: 'explicit' | 'followup' | 'broadcast';
  requestedAt: number;
}

export interface TicketRecord {
  id: string;
  title: string;
  topicId: string | null;
  state: TicketState;
  basis: TicketBasis;
  /** The brain's running summary; null once purged by retention after the ticket ended. */
  notes: string | null;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
}

function toTicket(row: Row): TicketRecord {
  const endedAt = row.ended_at;
  return {
    id: str(row, 'id'),
    title: str(row, 'title'),
    topicId: strOrNull(row, 'topic_id'),
    state: str(row, 'state') as TicketState,
    basis: JSON.parse(str(row, 'basis')) as TicketBasis,
    notes: strOrNull(row, 'notes'),
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
    endedAt: typeof endedAt === 'number' ? endedAt : null,
  };
}

export type FollowUpState = 'open' | 'done' | 'cancelled';

export interface FollowUpRecord {
  id: string;
  taskId: string | null;
  /** Null once purged by retention. */
  what: string | null;
  dueAt: number;
  state: FollowUpState;
  /** Bound to the current reminder card; replaced on snooze so older cards stop working. */
  nonce: string;
  cardMessageId: string | null;
  remindedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function toFollowUp(row: Row): FollowUpRecord {
  const remindedAt = row.reminded_at;
  return {
    id: str(row, 'id'),
    taskId: strOrNull(row, 'task_id'),
    what: strOrNull(row, 'what'),
    dueAt: num(row, 'due_at'),
    state: str(row, 'state') as FollowUpState,
    nonce: str(row, 'nonce'),
    cardMessageId: strOrNull(row, 'card_message_id'),
    remindedAt: typeof remindedAt === 'number' ? remindedAt : null,
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
  };
}

export type WorkerRunStatus = 'running' | 'succeeded' | 'failed';

export interface WorkerRunRecord {
  id: string;
  taskId: string;
  worker: string;
  repo: string | null;
  status: WorkerRunStatus;
  /** Null once purged by retention. */
  brief: string | null;
  report: string | null;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
}

function toWorkerRun(row: Record<string, SQLInputValue>): WorkerRunRecord {
  const text = (key: string) => (typeof row[key] === 'string' ? (row[key] as string) : null);
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    worker: String(row.worker),
    repo: text('repo'),
    status: String(row.status) as WorkerRunStatus,
    brief: text('brief'),
    report: text('report'),
    error: text('error'),
    createdAt: Number(row.created_at),
    finishedAt: row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at),
  };
}

type Row = Record<string, SQLInputValue>;

function str(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== 'string') throw new Error(`column ${key} is not text`);
  return value;
}

function strOrNull(row: Row, key: string): string | null {
  const value = row[key];
  return typeof value === 'string' ? value : null;
}

function num(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new Error(`column ${key} is not numeric`);
}

function numOrNull(row: Row, key: string): number | null {
  return row[key] === null || row[key] === undefined ? null : num(row, key);
}

function toMessage(row: Row): Message {
  const senderName = strOrNull(row, 'sender_name');
  return {
    id: str(row, 'id'),
    conversationId: str(row, 'conversation_id'),
    senderId: str(row, 'sender_id'),
    ...(senderName === null ? {} : { senderName }),
    senderIsBot: num(row, 'sender_is_bot') === 1,
    text: strOrNull(row, 'text'),
    mentions: JSON.parse(str(row, 'mentions')) as Message['mentions'],
    parentId: strOrNull(row, 'parent_id'),
    rootId: strOrNull(row, 'root_id'),
    threadId: strOrNull(row, 'thread_id'),
    createdAt: num(row, 'created_at'),
    recalled: num(row, 'recalled') === 1,
    ...(strOrNull(row, 'images') === null ? {} : { images: JSON.parse(strOrNull(row, 'images') ?? '[]') as string[] }),
  };
}

function toTask(row: Row): TaskRecord {
  return {
    id: str(row, 'id'),
    conversationId: str(row, 'conversation_id'),
    state: str(row, 'state') as TaskState,
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
    clarifyRounds: num(row, 'clarify_rounds'),
    ownerNotes: JSON.parse(str(row, 'owner_notes')) as TaskRecord['ownerNotes'],
    outcome: strOrNull(row, 'outcome'),
    ticketId: strOrNull(row, 'ticket_id'),
    summary: strOrNull(row, 'summary'),
    log: strOrNull(row, 'log'),
    events: JSON.parse(strOrNull(row, 'events') ?? '[]') as string[],
    originId: strOrNull(row, 'origin_id'),
  };
}

function toApproval(row: Row): ApprovalRecord {
  const payload = strOrNull(row, 'payload');
  return {
    id: str(row, 'id'),
    taskId: str(row, 'task_id'),
    kind: str(row, 'kind') as ApprovalKind,
    status: str(row, 'status') as ApprovalStatus,
    hash: str(row, 'hash'),
    nonce: str(row, 'nonce'),
    payload: payload === null ? null : (JSON.parse(payload) as ApprovalRecord['payload']),
    cardMessageId: strOrNull(row, 'card_message_id'),
    cardSynced: num(row, 'card_synced') === 1,
    createdAt: num(row, 'created_at'),
    expiresAt: num(row, 'expires_at'),
    decidedAt: numOrNull(row, 'decided_at'),
    feedback: strOrNull(row, 'feedback'),
    relook: strOrNull(row, 'relook') as ApprovalRecord['relook'],
  };
}

function toOutbox(row: Row): OutboxRecord {
  return {
    id: str(row, 'id'),
    taskId: str(row, 'task_id'),
    approvalId: strOrNull(row, 'approval_id'),
    conversationId: str(row, 'conversation_id'),
    idempotencyKey: str(row, 'idempotency_key'),
    status: str(row, 'status') as OutboxStatus,
    messageId: strOrNull(row, 'message_id'),
    createdAt: num(row, 'created_at'),
    updatedAt: num(row, 'updated_at'),
  };
}

/** SQLite persistence. The only place Jarvis keeps state. */
export class Store {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static open(path: string): Store {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    const store = new Store(db);
    store.#migrate();
    return store;
  }

  /**
   * Opens an existing, set-up database without writing to it (the local
   * panel). Never creates the file and never migrates.
   */
  static openReadOnly(path: string): Store {
    const db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    const version = num(db.prepare('PRAGMA user_version').get() as Row, 'user_version');
    if (version === 0) {
      db.close();
      throw new Error('状态库还没有初始化：先运行一次 jarvis run');
    }
    return new Store(db);
  }

  close(): void {
    this.#db.close();
  }

  #migrate(): void {
    const version = num(this.#db.prepare('PRAGMA user_version').get() as Row, 'user_version');
    for (let index = version; index < migrations.length; index += 1) {
      this.transaction(() => {
        this.#db.exec(migrations[index] ?? '');
        this.#db.exec(`PRAGMA user_version = ${index + 1}`);
      });
    }
  }

  transaction<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...params) as Row | undefined;
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params) as Row[];
  }

  #run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...params).changes);
  }

  // -- settings & lease ------------------------------------------------------

  getSetting(key: string): string | null {
    const row = this.#get('SELECT value FROM settings WHERE key = ?', key);
    return row === undefined ? null : str(row, 'value');
  }

  /** Settings whose key starts with `prefix` (literally), by key. */
  settingsWithPrefix(prefix: string): { key: string; value: string }[] {
    return this.#all('SELECT key, value FROM settings WHERE substr(key, 1, length(?)) = ? ORDER BY key', prefix, prefix)
      .map((row) => ({ key: str(row, 'key'), value: str(row, 'value') }));
  }

  /** Until when another agent minds this conversation (托管); null: Jarvis does. */
  handoffUntil(conversationId: string): number | null {
    const value = this.getSetting(`${handoffPrefix}${conversationId}`);
    return value === null ? null : Number(value);
  }

  setHandoff(conversationId: string, until: number): void {
    this.setSetting(`${handoffPrefix}${conversationId}`, String(until));
  }

  clearHandoff(conversationId: string): void {
    this.#run('DELETE FROM settings WHERE key = ?', `${handoffPrefix}${conversationId}`);
  }

  handoffs(): { conversationId: string; until: number }[] {
    return this.settingsWithPrefix(handoffPrefix).map((row) => ({ conversationId: row.key.slice(handoffPrefix.length), until: Number(row.value) }));
  }

  setSetting(key: string, value: string): void {
    this.#run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
  }

  /** Atomically takes or renews the single-instance lease. */
  acquireLease(holder: string, now: number, ttlMs: number): boolean {
    const changes = this.#run(
      `INSERT INTO lease (id, holder, expires_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
       WHERE lease.holder = excluded.holder OR lease.expires_at <= ?`,
      holder,
      now + ttlMs,
      now,
    );
    return changes === 1;
  }

  /** Who holds the single-instance lease and until when; null when nobody ever took it or it was released. */
  leaseInfo(): { holder: string; expiresAt: number } | null {
    const row = this.#get('SELECT holder, expires_at FROM lease WHERE id = 1');
    return row === undefined ? null : { holder: str(row, 'holder'), expiresAt: num(row, 'expires_at') };
  }

  /** When an audit event of one of these types last happened, or null. */
  lastAuditAt(types: readonly string[]): number | null {
    if (types.length === 0) return null;
    const row = this.#get(`SELECT MAX(at) AS at FROM audit WHERE type IN (${types.map(() => '?').join(', ')})`, ...types);
    return row === undefined || row.at === null || row.at === undefined ? null : num(row, 'at');
  }

  releaseLease(holder: string): void {
    this.#run('DELETE FROM lease WHERE holder = ?', holder);
  }

  // -- messages --------------------------------------------------------------

  /**
   * Inserts or refreshes a message; keeps the task it was assigned to.
   * `isRequest` says whether it may wake the brain (decided by the engine);
   * by default only messages from people are requests.
   */
  upsertMessage(
    message: Message,
    receivedAt: number,
    isRequest: boolean = !message.senderIsBot,
  ): 'inserted' | 'updated' | 'unchanged' {
    const existing = this.getMessage(message.id);
    const values: SQLInputValue[] = [
      message.conversationId,
      message.senderId,
      message.senderName ?? null,
      message.senderIsBot ? 1 : 0,
      message.recalled ? null : message.text,
      JSON.stringify(message.mentions),
      message.parentId,
      message.rootId,
      message.threadId,
      message.createdAt,
      message.recalled ? 1 : 0,
      isRequest ? 1 : 0,
      message.recalled || message.images === undefined || message.images.length === 0 ? null : JSON.stringify(message.images),
    ];
    if (existing === null) {
      this.#run(
        `INSERT INTO messages (conversation_id, sender_id, sender_name, sender_is_bot, text, mentions, parent_id,
           root_id, thread_id, created_at, recalled, is_request, images, id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...values,
        message.id,
        receivedAt,
      );
      return 'inserted';
    }
    if (existing.text === (message.recalled ? null : message.text) && existing.recalled === message.recalled) {
      return 'unchanged';
    }
    this.#run(
      `UPDATE messages SET conversation_id = ?, sender_id = ?, sender_name = ?, sender_is_bot = ?, text = ?, mentions = ?,
         parent_id = ?, root_id = ?, thread_id = ?, created_at = ?, recalled = ?, is_request = ?, images = ? WHERE id = ?`,
      ...values,
      message.id,
    );
    return 'updated';
  }

  /** Per conversation since `sinceMs`: messages kept, how many were requests, and the latest. */
  conversationActivity(sinceMs: number): { conversationId: string; messages: number; requests: number; lastAt: number }[] {
    return this.#all(
      'SELECT conversation_id, COUNT(*) AS messages, SUM(is_request) AS requests, MAX(created_at) AS last_at FROM messages WHERE created_at >= ? GROUP BY conversation_id ORDER BY conversation_id',
      sinceMs,
    ).map((row) => ({ conversationId: str(row, 'conversation_id'), messages: num(row, 'messages'), requests: num(row, 'requests'), lastAt: num(row, 'last_at') }));
  }

  getMessage(id: string): Message | null {
    const row = this.#get('SELECT * FROM messages WHERE id = ?', id);
    return row === undefined ? null : toMessage(row);
  }

  /** Most recent messages since `sinceMs`, returned in ascending order. */
  recentMessages(conversationId: string, sinceMs: number, limit: number): Message[] {
    return this.#all(
      'SELECT * FROM messages WHERE conversation_id = ? AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?',
      conversationId,
      sinceMs,
      limit,
    ).map(toMessage).reverse();
  }

  /** Requests not yet handed to any task. */
  unassignedRequests(conversationId: string, ownerId: string): Message[] {
    return this.#all(
      `SELECT * FROM messages WHERE conversation_id = ? AND task_id IS NULL AND sender_id != ? AND is_request = 1
         AND recalled = 0 AND text IS NOT NULL ORDER BY created_at ASC, id ASC`,
      conversationId,
      ownerId,
    ).map(toMessage);
  }

  /** Keeps messages as history but stops them from waking the brain. */
  demoteRequests(messageIds: readonly string[]): void {
    for (const id of messageIds) this.#run('UPDATE messages SET is_request = 0 WHERE id = ? AND task_id IS NULL', id);
  }

  assignMessages(taskId: string, messageIds: readonly string[]): void {
    for (const id of messageIds) this.#run('UPDATE messages SET task_id = ? WHERE id = ? AND task_id IS NULL', taskId, id);
  }

  /** Releases messages back to the unassigned request pool (e.g. messages attached to a cancelled delegation). */
  releaseMessages(taskId: string, messageIds: readonly string[]): void {
    for (const id of messageIds) this.#run('UPDATE messages SET task_id = NULL WHERE task_id = ? AND id = ?', taskId, id);
  }

  /** A round's messages, with those of the round it was split off. */
  taskMessages(taskId: string): Message[] {
    return this.#all(
      'SELECT * FROM messages WHERE task_id = ? OR task_id = (SELECT origin_id FROM tasks WHERE id = ?) ORDER BY created_at ASC, id ASC',
      taskId,
      taskId,
    ).map(toMessage);
  }

  conversationsWithUnassignedRequests(ownerId: string): string[] {
    return this.#all(
      `SELECT DISTINCT conversation_id FROM messages WHERE task_id IS NULL AND sender_id != ? AND is_request = 1
         AND recalled = 0 AND text IS NOT NULL`,
      ownerId,
    ).map((row) => str(row, 'conversation_id'));
  }

  /** The owner's own requests in their chat with the bot (the other queries leave the owner out). */
  unassignedOwnerRequests(conversationId: string, ownerId: string): Message[] {
    return this.#all(
      `SELECT * FROM messages WHERE conversation_id = ? AND task_id IS NULL AND sender_id = ? AND is_request = 1
         AND recalled = 0 AND text IS NOT NULL ORDER BY created_at ASC, id ASC`,
      conversationId,
      ownerId,
    ).map(toMessage);
  }

  ownerChatsWithUnassignedRequests(ownerId: string): string[] {
    return this.#all(
      `SELECT DISTINCT conversation_id FROM messages WHERE task_id IS NULL AND sender_id = ? AND is_request = 1
         AND recalled = 0 AND text IS NOT NULL`,
      ownerId,
    ).map((row) => str(row, 'conversation_id'));
  }

  // -- tickets ---------------------------------------------------------------

  createTicket(record: { id: string; title: string; topicId: string | null; basis: TicketBasis; createdAt: number }): TicketRecord {
    this.#run(
      "INSERT INTO tickets (id, title, topic_id, state, basis, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?)",
      record.id,
      record.title,
      record.topicId,
      JSON.stringify(record.basis),
      record.createdAt,
      record.createdAt,
    );
    const ticket = this.getTicket(record.id);
    if (ticket === null) throw new Error('ticket insert failed');
    return ticket;
  }

  getTicket(id: string): TicketRecord | null {
    const row = this.#get('SELECT * FROM tickets WHERE id = ?', id);
    return row === undefined ? null : toTicket(row);
  }

  openTickets(): TicketRecord[] {
    return this.#all("SELECT * FROM tickets WHERE state = 'open' ORDER BY created_at ASC, id ASC").map(toTicket);
  }

  /** Ending stamps `ended_at`; reopening clears it. */
  updateTicket(id: string, patch: { title?: string; notes?: string; topicId?: string | null; state?: TicketState }, now: number): void {
    const current = this.getTicket(id);
    if (current === null) return;
    const state = patch.state ?? current.state;
    const endedAt = state === 'open' ? null : current.state === 'open' ? now : current.endedAt;
    this.#run(
      'UPDATE tickets SET title = ?, notes = ?, topic_id = ?, state = ?, ended_at = ?, updated_at = ? WHERE id = ?',
      patch.title ?? current.title,
      patch.notes ?? current.notes,
      patch.topicId === undefined ? current.topicId : patch.topicId,
      state,
      endedAt,
      now,
      id,
    );
  }

  // -- asks ------------------------------------------------------------------

  openAsk(record: { id: string; ticketId: string; askerId: string; askerName: string | null; summary: string; messageIds: readonly string[] }, now: number): AskRecord {
    this.#run(
      "INSERT INTO asks (id, ticket_id, asker_id, asker_name, summary, status, message_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)",
      record.id, record.ticketId, record.askerId, record.askerName, record.summary, JSON.stringify([...new Set(record.messageIds)]), now, now,
    );
    const ask = this.getAsk(record.id);
    if (ask === null) throw new Error('ask insert failed');
    return ask;
  }

  getAsk(id: string): AskRecord | null {
    const row = this.#get('SELECT * FROM asks WHERE id = ?', id);
    return row === undefined ? null : toAsk(row);
  }

  /** Adds messages to an ask, keeping each once, in message order. */
  extendAsk(id: string, messageIds: readonly string[], now: number): void {
    const ask = this.getAsk(id);
    if (ask === null) return;
    const ids = [...new Set([...ask.messageIds, ...messageIds])];
    const at = new Map(ids.map((messageId) => [messageId, this.getMessage(messageId)?.createdAt ?? Number.MAX_SAFE_INTEGER]));
    ids.sort((a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0) || (a < b ? -1 : 1));
    this.#run('UPDATE asks SET message_ids = ?, updated_at = ? WHERE id = ?', JSON.stringify(ids), now, id);
  }

  /** Closes an open ask; false when it was not open. */
  closeAsk(id: string, status: Exclude<AskStatus, 'open'>, now: number, answeredBy: string | null = null): boolean {
    return this.#run("UPDATE asks SET status = ?, answered_by = ?, closed_at = ?, updated_at = ? WHERE id = ? AND status = 'open'", status, answeredBy, now, now, id) > 0;
  }

  /**
   * The owner spoke in a conversation at `at` (message time): every open ask
   * there with a message from before then is to check (待核对), whatever matter
   * it belongs to. Returns the asks this newly marks.
   */
  noteOwnerSaid(conversationId: string, messageId: string, at: number, now: number): AskRecord[] {
    const marked: AskRecord[] = [];
    for (const row of this.#all("SELECT * FROM asks WHERE status = 'open' ORDER BY created_at ASC, id ASC")) {
      const ask = toAsk(row);
      if (ask.ownerSaid.includes(messageId)) continue;
      const earlier = ask.messageIds.some((id) => {
        const message = this.getMessage(id);
        return message !== null && message.conversationId === conversationId && message.createdAt < at;
      });
      if (!earlier) continue;
      this.#run(
        'UPDATE asks SET owner_said = ?, owner_said_at = ?, updated_at = ? WHERE id = ?',
        JSON.stringify([...ask.ownerSaid, messageId]), ask.ownerSaidAt === null ? at : Math.min(ask.ownerSaidAt, at), now, ask.id,
      );
      marked.push({ ...ask, ownerSaid: [...ask.ownerSaid, messageId] });
    }
    return marked;
  }

  /** All open asks, of every matter. */
  allOpenAsks(): AskRecord[] {
    return this.#all("SELECT * FROM asks WHERE status = 'open' ORDER BY created_at ASC, id ASC").map(toAsk);
  }

  /** The owner's first or last message in a conversation after `after`, leaving out Jarvis's own sends. */
  ownerMessageAfter(conversationId: string, ownerId: string, after: number, which: 'first' | 'last'): Message | null {
    const row = this.#get(
      `SELECT * FROM messages WHERE conversation_id = ? AND sender_id = ? AND sender_is_bot = 0 AND recalled = 0 AND created_at > ?
         AND id NOT IN (SELECT message_id FROM outbox WHERE message_id IS NOT NULL)
       ORDER BY created_at ${which === 'first' ? 'ASC' : 'DESC'}, id ${which === 'first' ? 'ASC' : 'DESC'} LIMIT 1`,
      conversationId, ownerId, after,
    );
    return row === undefined ? null : toMessage(row);
  }

  /** Open asks the owner first spoke after at or before `cutoff`. */
  asksToCheckBefore(cutoff: number): AskRecord[] {
    return this.#all("SELECT * FROM asks WHERE status = 'open' AND owner_said_at IS NOT NULL AND owner_said_at <= ? ORDER BY created_at ASC, id ASC", cutoff).map(toAsk);
  }

  asks(ticketId: string): AskRecord[] {
    return this.#all('SELECT * FROM asks WHERE ticket_id = ? ORDER BY created_at ASC, id ASC', ticketId).map(toAsk);
  }

  openAsks(ticketId: string): AskRecord[] {
    return this.#all("SELECT * FROM asks WHERE ticket_id = ? AND status = 'open' ORDER BY created_at ASC, id ASC", ticketId).map(toAsk);
  }

  /** Notes for a ticket's next round (e.g. what another matter's messages changed for it); untrusted data. */
  addTicketEvent(ticketId: string, text: string): void {
    const row = this.#get('SELECT pending_events FROM tickets WHERE id = ?', ticketId);
    if (row === undefined) return;
    const events = JSON.parse(strOrNull(row, 'pending_events') ?? '[]') as string[];
    this.#run('UPDATE tickets SET pending_events = ? WHERE id = ?', JSON.stringify([...events, text].slice(-10)), ticketId);
  }

  takeTicketEvents(ticketId: string): string[] {
    const row = this.#get('SELECT pending_events FROM tickets WHERE id = ?', ticketId);
    if (row === undefined) return [];
    this.#run('UPDATE tickets SET pending_events = NULL WHERE id = ?', ticketId);
    return JSON.parse(strOrNull(row, 'pending_events') ?? '[]') as string[];
  }

  subscribe(ticketId: string, threadKey: string, now: number): void {
    this.#run('INSERT OR IGNORE INTO subscriptions (ticket_id, thread_key, created_at) VALUES (?, ?, ?)', ticketId, threadKey, now);
  }

  unsubscribe(ticketId: string, threadKey: string): void {
    this.#run('DELETE FROM subscriptions WHERE ticket_id = ? AND thread_key = ?', ticketId, threadKey);
  }

  ticketSubscriptions(ticketId: string): string[] {
    return this.#all('SELECT thread_key FROM subscriptions WHERE ticket_id = ? ORDER BY created_at ASC, thread_key ASC', ticketId)
      .map((row) => str(row, 'thread_key'));
  }

  /** Tickets subscribed to a thread, most recently active first. */
  ticketsForThread(threadKey: string): TicketRecord[] {
    return this.#all(
      'SELECT t.* FROM tickets t JOIN subscriptions s ON s.ticket_id = t.id WHERE s.thread_key = ? ORDER BY t.updated_at DESC, t.id DESC',
      threadKey,
    ).map(toTicket);
  }

  /** Tickets opened since `sinceMs`, whatever their state, oldest first. */
  ticketsCreatedSince(sinceMs: number): TicketRecord[] {
    return this.#all('SELECT * FROM tickets WHERE created_at >= ? ORDER BY created_at ASC, id ASC', sinceMs).map(toTicket);
  }

  // -- proactive rules ------------------------------------------------------

  insertRule(record: { id: string; text: string; trigger: RuleTrigger; mode: RuleMode; createdAt: number }): void {
    this.#run(
      'INSERT INTO rules (id, text, trigger, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      record.id, record.text, JSON.stringify(record.trigger), record.mode, record.createdAt, record.createdAt,
    );
  }

  rules(): RuleRecord[] {
    return this.#all('SELECT * FROM rules ORDER BY created_at ASC, id ASC').map(toRule);
  }

  getRule(id: string): RuleRecord | null {
    const row = this.#get('SELECT * FROM rules WHERE id = ?', id);
    return row === undefined ? null : toRule(row);
  }

  updateRule(id: string, patch: Partial<Pick<RuleRecord, 'mode' | 'firedDay' | 'firedCount'>>, now: number): void {
    const current = this.getRule(id);
    if (current === null) return;
    const next = { ...current, ...patch };
    this.#run('UPDATE rules SET mode = ?, fired_day = ?, fired_count = ?, updated_at = ? WHERE id = ?', next.mode, next.firedDay, next.firedCount, now, id);
  }

  deleteRule(id: string): boolean {
    this.#run('DELETE FROM rule_runs WHERE rule_id = ?', id);
    return this.#run('DELETE FROM rules WHERE id = ?', id) > 0;
  }

  insertRuleRun(record: { id: string; ruleId: string; event: string; mode: RuleMode; createdAt: number }): void {
    this.#run(
      "INSERT INTO rule_runs (id, rule_id, event, mode, state, created_at) VALUES (?, ?, ?, ?, 'queued', ?)",
      record.id, record.ruleId, record.event, record.mode, record.createdAt,
    );
  }

  updateRuleRun(id: string, patch: Partial<Pick<RuleRunRecord, 'state' | 'summary' | 'taskId'>>): void {
    const current = this.#get('SELECT * FROM rule_runs WHERE id = ?', id);
    if (current === undefined) return;
    const next = { ...toRuleRun(current), ...patch };
    this.#run('UPDATE rule_runs SET state = ?, summary = ?, task_id = ? WHERE id = ?', next.state, next.summary, next.taskId, id);
  }

  getRuleRun(id: string): RuleRunRecord | null {
    const row = this.#get('SELECT * FROM rule_runs WHERE id = ?', id);
    return row === undefined ? null : toRuleRun(row);
  }

  ruleRunByTask(taskId: string): RuleRunRecord | null {
    const row = this.#get('SELECT * FROM rule_runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 1', taskId);
    return row === undefined ? null : toRuleRun(row);
  }

  nextQueuedRuleRun(): RuleRunRecord | null {
    const row = this.#get("SELECT * FROM rule_runs WHERE state = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1");
    return row === undefined ? null : toRuleRun(row);
  }

  /** Runs created at or after `sinceMs`, oldest first. */
  ruleRuns(sinceMs: number): RuleRunRecord[] {
    return this.#all('SELECT * FROM rule_runs WHERE created_at >= ? ORDER BY created_at ASC, rowid ASC', sinceMs).map(toRuleRun);
  }

  // -- condition waits ------------------------------------------------------

  addWait(record: { id: string; ticketId: string; workflowRunId?: string | null; spec: WaitSpec; createdAt: number; deadlineAt: number }): void {
    this.#run(
      "INSERT INTO waits (id, ticket_id, workflow_run_id, spec, state, created_at, deadline_at) VALUES (?, ?, ?, ?, 'open', ?, ?)",
      record.id, record.ticketId, record.workflowRunId ?? null, JSON.stringify(record.spec), record.createdAt, record.deadlineAt,
    );
  }

  // -- workflow runs ---------------------------------------------------------

  insertWorkflowRun(record: Omit<WorkflowRunRecord, 'updatedAt'>): void {
    this.#run(
      `INSERT INTO workflow_runs (id, ticket_id, task_id, conversation_id, workflow_id, repo, state, current_stage_id, stage_attempts, context_json, spec_snapshot, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.ticketId,
      record.taskId,
      record.conversationId,
      record.workflowId,
      record.repo,
      record.state,
      record.currentStageId,
      JSON.stringify(record.stageAttempts),
      JSON.stringify(record.context),
      JSON.stringify(record.spec),
      record.createdAt,
      record.createdAt,
    );
  }

  getWorkflowRun(id: string): WorkflowRunRecord | null {
    const row = this.#get('SELECT * FROM workflow_runs WHERE id = ?', id);
    return row === undefined ? null : toWorkflowRun(row);
  }

  activeWorkflowRunForTicket(ticketId: string): WorkflowRunRecord | null {
    const row = this.#get(
      "SELECT * FROM workflow_runs WHERE ticket_id = ? AND state IN ('running', 'waiting_approval', 'waiting_condition') ORDER BY created_at DESC LIMIT 1",
      ticketId,
    );
    return row === undefined ? null : toWorkflowRun(row);
  }

  openWorkflowRuns(): WorkflowRunRecord[] {
    return this.#all(
      "SELECT * FROM workflow_runs WHERE state IN ('running', 'waiting_approval', 'waiting_condition') ORDER BY created_at ASC, id ASC",
    ).map(toWorkflowRun);
  }

  updateWorkflowRun(
    id: string,
    patch: Partial<Pick<WorkflowRunRecord, 'state' | 'currentStageId' | 'stageAttempts' | 'context'>>,
    now: number,
  ): void {
    const current = this.getWorkflowRun(id);
    if (current === null) throw new Error('unknown workflow run');
    const next = { ...current, ...patch };
    this.#run(
      'UPDATE workflow_runs SET state = ?, current_stage_id = ?, stage_attempts = ?, context_json = ?, updated_at = ? WHERE id = ?',
      next.state,
      next.currentStageId,
      JSON.stringify(next.stageAttempts),
      JSON.stringify(next.context),
      now,
      id,
    );
  }

  openWaits(ticketId?: string): WaitRecord[] {
    return (ticketId === undefined
      ? this.#all("SELECT * FROM waits WHERE state = 'open' ORDER BY created_at ASC, id ASC")
      : this.#all("SELECT * FROM waits WHERE state = 'open' AND ticket_id = ? ORDER BY created_at ASC, id ASC", ticketId)).map(toWait);
  }

  markWaitChecked(id: string, now: number): void {
    this.#run('UPDATE waits SET checked_at = ? WHERE id = ?', now, id);
  }

  /** True if this call closed the wait. */
  resolveWait(id: string, state: 'met' | 'expired' | 'cancelled', now: number): boolean {
    return this.#run("UPDATE waits SET state = ?, resolved_at = ? WHERE id = ? AND state = 'open'", state, now, id) > 0;
  }

  ticketTasks(ticketId: string): TaskRecord[] {
    return this.#all('SELECT * FROM tasks WHERE ticket_id = ? ORDER BY created_at ASC, id ASC', ticketId).map(toTask);
  }

  // -- topics ----------------------------------------------------------------

  /** Creates a topic or replaces what an existing one (same id) covers; its description stays unless a new one is given. */
  upsertTopic(topic: { id: string; name: string; description?: string | null; conversations: string[]; repos: string[]; keywords: string[] }, now: number): void {
    this.#run(
      `INSERT INTO topics (id, name, description, conversations, repos, keywords, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, description = COALESCE(excluded.description, description),
           conversations = excluded.conversations, repos = excluded.repos, keywords = excluded.keywords, updated_at = excluded.updated_at`,
      topic.id,
      topic.name,
      topic.description ?? null,
      JSON.stringify(topic.conversations),
      JSON.stringify(topic.repos),
      JSON.stringify(topic.keywords),
      now,
      now,
    );
  }

  topics(): TopicRecord[] {
    return this.#all('SELECT * FROM topics ORDER BY created_at ASC, id ASC').map(toTopic);
  }

  getTopic(id: string): TopicRecord | null {
    const row = this.#get('SELECT * FROM topics WHERE id = ?', id);
    return row === undefined ? null : toTopic(row);
  }

  topicByName(name: string): TopicRecord | null {
    const row = this.#get('SELECT * FROM topics WHERE name = ?', name);
    return row === undefined ? null : toTopic(row);
  }

  /** Holds an unaddressed message that touches a topic for the next digest. */
  addToInbox(messageId: string, topicId: string, now: number): void {
    this.#run('INSERT OR IGNORE INTO inbox (message_id, topic_id, created_at) VALUES (?, ?, ?)', messageId, topicId, now);
  }

  /** Held messages not yet digested whose text is still kept, oldest first. */
  undigestedInbox(): { messageId: string; topicId: string; message: Message }[] {
    return this.#all(
      `SELECT i.message_id AS inbox_message_id, i.topic_id, m.* FROM inbox i JOIN messages m ON m.id = i.message_id
         WHERE i.digested_at IS NULL AND m.text IS NOT NULL AND m.recalled = 0 ORDER BY m.created_at ASC, m.id ASC`,
    ).map((row) => ({ messageId: str(row, 'inbox_message_id'), topicId: str(row, 'topic_id'), message: toMessage(row) }));
  }

  markDigested(messageIds: readonly string[], now: number): void {
    for (const id of messageIds) this.#run('UPDATE inbox SET digested_at = ? WHERE message_id = ?', now, id);
  }

  /** `source`: the conversation it was learned in; null when it may hold something from elsewhere. */
  addTopicFact(topicId: string, text: string, now: number, source: string | null = null): void {
    this.#run('INSERT INTO topic_facts (topic_id, text, created_at, source) VALUES (?, ?, ?, ?)', topicId, text, now, source);
  }

  /** A topic's remembered facts, oldest first, at most the latest `limit`. */
  topicFacts(topicId: string, limit = 30): { text: string; createdAt: number; source: string | null }[] {
    return this.#all('SELECT * FROM topic_facts WHERE topic_id = ? ORDER BY seq DESC LIMIT ?', topicId, limit)
      .map((row) => ({ text: str(row, 'text'), createdAt: num(row, 'created_at'), source: strOrNull(row, 'source') }))
      .reverse();
  }

  // -- follow-ups ------------------------------------------------------------

  insertFollowUp(record: { id: string; taskId: string | null; what: string; dueAt: number; nonce: string; createdAt: number }): void {
    this.#run(
      "INSERT INTO follow_ups (id, task_id, what, due_at, state, nonce, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?, ?)",
      record.id,
      record.taskId,
      record.what,
      record.dueAt,
      record.nonce,
      record.createdAt,
      record.createdAt,
    );
  }

  getFollowUp(id: string): FollowUpRecord | null {
    const row = this.#get('SELECT * FROM follow_ups WHERE id = ?', id);
    return row === undefined ? null : toFollowUp(row);
  }

  followUpByCard(cardMessageId: string): FollowUpRecord | null {
    const row = this.#get('SELECT * FROM follow_ups WHERE card_message_id = ?', cardMessageId);
    return row === undefined ? null : toFollowUp(row);
  }

  openFollowUps(): FollowUpRecord[] {
    return this.#all("SELECT * FROM follow_ups WHERE state = 'open' ORDER BY due_at ASC, id ASC").map(toFollowUp);
  }

  /** Open follow-ups that are due and have no reminder card out yet. */
  dueFollowUps(now: number): FollowUpRecord[] {
    return this.#all("SELECT * FROM follow_ups WHERE state = 'open' AND reminded_at IS NULL AND due_at <= ? ORDER BY due_at ASC, id ASC", now).map(toFollowUp);
  }

  markFollowUpReminded(id: string, cardMessageId: string, now: number): void {
    this.#run('UPDATE follow_ups SET card_message_id = ?, reminded_at = ?, updated_at = ? WHERE id = ?', cardMessageId, now, now, id);
  }

  /** Open follow-ups whose reminder card is out become due again, so a new card goes out (the owner's controls moved). */
  rearmFollowUps(): void {
    this.#run("UPDATE follow_ups SET card_message_id = NULL, reminded_at = NULL WHERE state = 'open' AND reminded_at IS NOT NULL");
  }

  /** The owner's chat with the bot is another chat now: its messages and tasks go along. */
  moveConversation(from: string, to: string): void {
    this.#run('UPDATE messages SET conversation_id = ? WHERE conversation_id = ?', to, from);
    this.#run('UPDATE tasks SET conversation_id = ? WHERE conversation_id = ?', to, from);
  }

  /** Closes an open follow-up; false if it was not open. */
  resolveFollowUp(id: string, state: Exclude<FollowUpState, 'open'>, now: number): boolean {
    return this.#run("UPDATE follow_ups SET state = ?, updated_at = ? WHERE id = ? AND state = 'open'", state, now, id) === 1;
  }

  /** Moves an open follow-up to a new time with a new nonce, so the old card stops working. */
  snoozeFollowUp(id: string, dueAt: number, nonce: string, now: number): boolean {
    return this.#run(
      "UPDATE follow_ups SET due_at = ?, nonce = ?, reminded_at = NULL, updated_at = ? WHERE id = ? AND state = 'open'",
      dueAt,
      nonce,
      now,
      id,
    ) === 1;
  }

  isRequestMessage(id: string): boolean {
    return this.#get('SELECT 1 AS hit FROM messages WHERE id = ? AND is_request = 1', id) !== undefined;
  }

  /** When `senderId` last sent a request in the same topic (null: the main timeline), at or before `beforeMs`. */
  lastRequestAt(conversationId: string, threadId: string | null, senderId: string, beforeMs: number): number | null {
    const row = this.#get(
      'SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = ? AND thread_id IS ? AND sender_id = ? AND is_request = 1 AND created_at <= ?',
      conversationId,
      threadId,
      senderId,
      beforeMs,
    );
    const at = row?.at;
    return typeof at === 'number' ? at : null;
  }

  /** The latest display name a sender had in a conversation. */
  senderNameIn(conversationId: string, senderId: string): string | null {
    const row = this.#get(
      'SELECT sender_name FROM messages WHERE conversation_id = ? AND sender_id = ? AND sender_name IS NOT NULL ORDER BY created_at DESC LIMIT 1',
      conversationId,
      senderId,
    );
    return row === undefined ? null : strOrNull(row, 'sender_name');
  }

  /** People (not bots) seen in a conversation, by their latest display name. */
  sendersIn(conversationId: string): { id: string; name: string }[] {
    return this.#all(
      `SELECT sender_id, sender_name FROM messages m WHERE conversation_id = ? AND sender_is_bot = 0 AND sender_name IS NOT NULL
         AND created_at = (SELECT MAX(created_at) FROM messages WHERE conversation_id = m.conversation_id AND sender_id = m.sender_id AND sender_name IS NOT NULL)`,
      conversationId,
    ).map((row) => ({ id: str(row, 'sender_id'), name: str(row, 'sender_name') }));
  }

  ownerWroteInThread(threadId: string, ownerId: string): boolean {
    return this.#get('SELECT 1 AS hit FROM messages WHERE thread_id = ? AND sender_id = ? LIMIT 1', threadId, ownerId) !== undefined;
  }

  lastOwnerMessageAt(conversationId: string, ownerId: string): number | null {
    const row = this.#get('SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = ? AND sender_id = ?', conversationId, ownerId);
    return row === undefined ? null : numOrNull(row, 'at');
  }

  // -- tasks -----------------------------------------------------------------

  /** `originId`: the round it is split off (itself never a split-off one). */
  createTask(id: string, conversationId: string, now: number, ticketId: string | null = null, originId: string | null = null): TaskRecord {
    this.#run(
      "INSERT INTO tasks (id, conversation_id, state, created_at, updated_at, ticket_id, origin_id) VALUES (?, ?, 'open', ?, ?, ?, ?)",
      id,
      conversationId,
      now,
      now,
      ticketId,
      originId,
    );
    const task = this.getTask(id);
    if (task === null) throw new Error('task insert failed');
    return task;
  }

  getTask(id: string): TaskRecord | null {
    const row = this.#get('SELECT * FROM tasks WHERE id = ?', id);
    return row === undefined ? null : toTask(row);
  }

  /** A round with every round split off it, or off the one it came from; oldest first. */
  taskFamily(taskId: string): TaskRecord[] {
    const origin = this.getTask(taskId)?.originId ?? taskId;
    return this.#all('SELECT * FROM tasks WHERE id = ? OR origin_id = ? ORDER BY created_at ASC, id ASC', origin, origin).map(toTask);
  }

  /** The unfinished task of a conversation, if any. */
  activeTask(conversationId: string): TaskRecord | null {
    const row = this.#get(
      "SELECT * FROM tasks WHERE conversation_id = ? AND state IN ('open', 'working', 'waiting_owner') ORDER BY created_at DESC LIMIT 1",
      conversationId,
    );
    return row === undefined ? null : toTask(row);
  }

  /** The unfinished tasks of a conversation, one per matter (ticket), oldest first. */
  activeTasks(conversationId: string): TaskRecord[] {
    return this.#all(
      "SELECT * FROM tasks WHERE conversation_id = ? AND state IN ('open', 'working', 'waiting_owner') ORDER BY created_at ASC, id ASC",
      conversationId,
    ).map(toTask);
  }

  /** True while any round of the ticket is unfinished. */
  ticketBusy(ticketId: string): boolean {
    return this.#get("SELECT 1 AS one FROM tasks WHERE ticket_id = ? AND state IN ('open', 'working', 'waiting_owner') LIMIT 1", ticketId) !== undefined;
  }

  tasksInState(state: TaskState): TaskRecord[] {
    return this.#all('SELECT * FROM tasks WHERE state = ? ORDER BY created_at ASC', state).map(toTask);
  }

  /** Tasks created since `sinceMs`, counted by state (states with none are left out). */
  taskStateCounts(sinceMs: number): Partial<Record<TaskState, number>> {
    return Object.fromEntries(this.#all('SELECT state, COUNT(*) AS n FROM tasks WHERE created_at >= ? GROUP BY state ORDER BY state', sinceMs)
      .map((row) => [str(row, 'state'), num(row, 'n')]));
  }

  updateTask(
    id: string,
    patch: Partial<Pick<TaskRecord, 'state' | 'clarifyRounds' | 'ownerNotes' | 'outcome' | 'summary' | 'log' | 'events'>>,
    now: number,
  ): void {
    const current = this.getTask(id);
    if (current === null) throw new Error('unknown task');
    const next = { ...current, ...patch };
    this.#run(
      'UPDATE tasks SET state = ?, clarify_rounds = ?, owner_notes = ?, outcome = ?, summary = ?, log = ?, events = ?, updated_at = ? WHERE id = ?',
      next.state,
      next.clarifyRounds,
      JSON.stringify(next.ownerNotes),
      next.outcome,
      next.summary,
      next.log,
      next.events.length === 0 ? null : JSON.stringify(next.events),
      now,
      id,
    );
  }

  // -- approvals -------------------------------------------------------------

  insertApproval(record: NewApproval): void {
    this.#run(
      `INSERT INTO approvals (id, task_id, kind, status, hash, nonce, payload, created_at, expires_at)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      record.id,
      record.taskId,
      record.kind,
      record.hash,
      record.nonce,
      record.payload === null ? null : JSON.stringify(record.payload),
      record.createdAt,
      record.expiresAt,
    );
  }

  approvalByCard(cardMessageId: string): ApprovalRecord | null {
    const row = this.#get('SELECT * FROM approvals WHERE card_message_id = ?', cardMessageId);
    return row === undefined ? null : toApproval(row);
  }

  setApprovalCard(id: string, cardMessageId: string): void {
    this.#run('UPDATE approvals SET card_message_id = ? WHERE id = ?', cardMessageId, id);
  }

  getApproval(id: string): ApprovalRecord | null {
    const row = this.#get('SELECT * FROM approvals WHERE id = ?', id);
    return row === undefined ? null : toApproval(row);
  }

  pendingApprovals(taskId?: string): ApprovalRecord[] {
    const rows = taskId === undefined
      ? this.#all("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
      : this.#all("SELECT * FROM approvals WHERE status = 'pending' AND task_id = ? ORDER BY created_at ASC", taskId);
    return rows.map(toApproval);
  }

  /** Approvals created since `sinceMs`, counted by kind and status. */
  approvalStats(sinceMs: number): { kind: ApprovalKind; status: ApprovalStatus; count: number }[] {
    return this.#all('SELECT kind, status, COUNT(*) AS n FROM approvals WHERE created_at >= ? GROUP BY kind, status ORDER BY kind, status', sinceMs)
      .map((row) => ({ kind: str(row, 'kind') as ApprovalKind, status: str(row, 'status') as ApprovalStatus, count: num(row, 'n') }));
  }

  unsyncedApprovals(): ApprovalRecord[] {
    return this.#all('SELECT * FROM approvals WHERE card_synced = 0 AND card_message_id IS NOT NULL').map(toApproval);
  }

  markApprovalSynced(id: string): void {
    this.#run('UPDATE approvals SET card_synced = 1 WHERE id = ?', id);
  }

  /** Moves a pending approval to a final status exactly once. */
  resolveApproval(id: string, status: Exclude<ApprovalStatus, 'pending'>, now: number): boolean {
    return this.#run(
      "UPDATE approvals SET status = ?, decided_at = ?, card_synced = 0 WHERE id = ? AND status = 'pending'",
      status,
      now,
      id,
    ) === 1;
  }

  /** Notes where an expired approval's second look stands; its card is due for a refresh. */
  setRelook(id: string, relook: NonNullable<ApprovalRecord['relook']>): void {
    this.#run("UPDATE approvals SET relook = ?, card_synced = 0 WHERE id = ? AND status = 'expired'", relook, id);
  }

  /** Expired drafts and questions waiting for a second look, oldest first. */
  approvalsToRelook(): ApprovalRecord[] {
    return this.#all("SELECT * FROM approvals WHERE relook = 'waiting' ORDER BY created_at ASC, id ASC").map(toApproval);
  }

  /** Whether the owner decided a card or wrote anything (what Jarvis sent for them left out) after `from`, up to `to`. */
  ownerAroundBetween(ownerId: string, from: number, to: number): boolean {
    return this.#get(
      `SELECT 1 AS hit FROM approvals WHERE status IN ('approved', 'rejected') AND decided_at > ? AND decided_at <= ?
       UNION ALL
       SELECT 1 AS hit FROM messages WHERE sender_id = ? AND sender_is_bot = 0 AND created_at > ? AND created_at <= ?
         AND id NOT IN (SELECT message_id FROM outbox WHERE message_id IS NOT NULL)
       LIMIT 1`,
      from, to, ownerId, from, to,
    ) !== undefined;
  }

  /** Records why a rejected reply was turned down, once; the card is due for a refresh. */
  setApprovalFeedback(id: string, code: string): boolean {
    return this.#run(
      "UPDATE approvals SET feedback = ?, card_synced = 0 WHERE id = ? AND kind = 'reply' AND status = 'rejected' AND feedback IS NULL",
      code, id,
    ) === 1;
  }

  /** The owner's latest messages in a conversation, newest first, without what Jarvis sent for them. */
  ownerMessages(conversationId: string, ownerId: string, limit: number): Message[] {
    return this.#all(
      `SELECT * FROM messages WHERE conversation_id = ? AND sender_id = ? AND sender_is_bot = 0 AND recalled = 0 AND text IS NOT NULL
         AND id NOT IN (SELECT message_id FROM outbox WHERE message_id IS NOT NULL)
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      conversationId, ownerId, limit,
    ).map(toMessage);
  }

  /**
   * A conversation's latest reply approvals the owner turned down, or agreed to
   * and that were really sent (doing only the work leaves nothing sent), newest
   * first. Messages the owner had drafted for another conversation are left out.
   */
  decidedReplies(conversationId: string, status: 'approved' | 'rejected', limit: number): ApprovalRecord[] {
    return this.#all(
      `SELECT a.* FROM approvals a JOIN tasks t ON t.id = a.task_id
       WHERE t.conversation_id = ? AND a.kind = 'reply' AND a.status = ? AND a.payload IS NOT NULL
         AND json_extract(a.payload, '$.conversationId') IS NULL
         ${status === 'approved' ? "AND EXISTS (SELECT 1 FROM outbox o WHERE o.approval_id = a.id AND o.status = 'sent')" : ''}
       ORDER BY a.decided_at DESC, a.id DESC LIMIT ?`,
      conversationId, status, limit,
    ).map(toApproval);
  }

  /** How often each reason was given since `sinceMs`, most frequent first. */
  feedbackCounts(sinceMs: number): { code: string; count: number }[] {
    return this.#all('SELECT feedback, COUNT(*) AS n FROM approvals WHERE feedback IS NOT NULL AND decided_at >= ? GROUP BY feedback ORDER BY n DESC, feedback', sinceMs)
      .map((row) => ({ code: str(row, 'feedback'), count: num(row, 'n') }));
  }

  /** Records a callback event; false if it was seen before. */
  claimEvent(eventId: string, now: number): boolean {
    return this.#run('INSERT OR IGNORE INTO processed_events (event_id, at) VALUES (?, ?)', eventId, now) === 1;
  }

  // -- outbox ----------------------------------------------------------------

  insertOutbox(record: Omit<OutboxRecord, 'status' | 'messageId' | 'updatedAt'>): void {
    this.#run(
      `INSERT INTO outbox (id, task_id, approval_id, conversation_id, idempotency_key, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'sending', ?, ?)`,
      record.id,
      record.taskId,
      record.approvalId,
      record.conversationId,
      record.idempotencyKey,
      record.createdAt,
      record.createdAt,
    );
  }

  /**
   * Whether a message from the owner's account may be Jarvis's own send: one
   * of its sent messages, or anything while a send to that conversation is in
   * flight (its echo can arrive before the send returns its message ID). A
   * send left in flight by a crash stops counting after five minutes.
   */
  isOwnSend(conversationId: string, messageId: string, now: number): boolean {
    return this.#get(
      "SELECT 1 AS hit FROM outbox WHERE message_id = ? OR (conversation_id = ? AND status = 'sending' AND created_at >= ?) LIMIT 1",
      messageId, conversationId, now - 5 * 60_000,
    ) !== undefined;
  }

  finishOutbox(id: string, status: Exclude<OutboxStatus, 'sending'>, messageId: string | null, now: number): void {
    this.#run("UPDATE outbox SET status = ?, message_id = ?, updated_at = ? WHERE id = ? AND status = 'sending'", status, messageId, now, id);
  }

  outboxInState(status: OutboxStatus): OutboxRecord[] {
    return this.#all('SELECT * FROM outbox WHERE status = ? ORDER BY created_at ASC', status).map(toOutbox);
  }

  countSentSince(conversationId: string, sinceMs: number): number {
    const row = this.#get("SELECT COUNT(*) AS n FROM outbox WHERE conversation_id = ? AND status = 'sent' AND updated_at >= ?", conversationId, sinceMs);
    return row === undefined ? 0 : num(row, 'n');
  }

  // -- worker runs -----------------------------------------------------------

  insertWorkerRun(record: Pick<WorkerRunRecord, 'id' | 'taskId' | 'worker' | 'repo' | 'brief' | 'createdAt'>): void {
    this.#run(
      "INSERT INTO worker_runs (id, task_id, worker, repo, status, brief, created_at) VALUES (?, ?, ?, ?, 'running', ?, ?)",
      record.id,
      record.taskId,
      record.worker,
      record.repo,
      record.brief,
      record.createdAt,
    );
  }

  finishWorkerRun(id: string, outcome: { status: 'succeeded'; report: string } | { status: 'failed'; error: string }, now: number): void {
    this.#run(
      "UPDATE worker_runs SET status = ?, report = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'",
      outcome.status,
      outcome.status === 'succeeded' ? outcome.report : null,
      outcome.status === 'failed' ? outcome.error : null,
      now,
      id,
    );
  }

  /** Adds a note (e.g. an approved action's outcome) to the task's latest worker report, or its family's when it has none. */
  appendWorkerReport(taskId: string, note: string): void {
    const reports = this.familyRuns(taskId).filter((run) => run.status === 'succeeded');
    const latest = reports.filter((run) => run.taskId === taskId).at(-1) ?? reports.at(-1);
    if (latest === undefined) return;
    this.#run("UPDATE worker_runs SET report = COALESCE(report, '') || ? WHERE id = ?", `\n\n${note}`, latest.id);
  }

  // -- proposed changes ------------------------------------------------------

  insertChange(id: string, taskId: string, contentHash: string, payload: unknown, now: number): void {
    this.#run('INSERT INTO changes (id, task_id, content_hash, payload, created_at) VALUES (?, ?, ?, ?, ?)', id, taskId, contentHash, JSON.stringify(payload), now);
  }

  getChange(id: string): { taskId: string; contentHash: string; payload: unknown } | null {
    const row = this.#get('SELECT * FROM changes WHERE id = ?', id);
    if (row === undefined || typeof row.payload !== 'string') return null;
    return { taskId: String(row.task_id), contentHash: String(row.content_hash), payload: JSON.parse(row.payload) as unknown };
  }

  workerRuns(taskId: string): WorkerRunRecord[] {
    return this.#all('SELECT * FROM worker_runs WHERE task_id = ? ORDER BY created_at ASC', taskId).map(toWorkerRun);
  }

  /** The worker runs of a round's whole family (see `taskFamily`), oldest first. */
  familyRuns(taskId: string): WorkerRunRecord[] {
    const origin = this.getTask(taskId)?.originId ?? taskId;
    return this.#all(
      'SELECT * FROM worker_runs WHERE task_id = ? OR task_id IN (SELECT id FROM tasks WHERE origin_id = ?) ORDER BY created_at ASC, rowid ASC',
      origin,
      origin,
    ).map(toWorkerRun);
  }

  /** How many runs a worker started since `sinceMs`. */
  countWorkerRunsSince(worker: string, sinceMs: number): number {
    return num(this.#get('SELECT COUNT(*) AS n FROM worker_runs WHERE worker = ? AND created_at >= ?', worker, sinceMs) ?? { n: 0 }, 'n');
  }

  /** The latest worker runs, newest first. */
  recentWorkerRuns(limit: number): WorkerRunRecord[] {
    return this.#all('SELECT * FROM worker_runs ORDER BY created_at DESC LIMIT ?', limit).map(toWorkerRun);
  }

  runningWorkerRuns(): WorkerRunRecord[] {
    return this.#all("SELECT * FROM worker_runs WHERE status = 'running' ORDER BY created_at ASC").map(toWorkerRun);
  }

  // -- attachments -----------------------------------------------------------

  /** Records a run's delivered files, numbered on from the task's earlier ones (f1, f2…). */
  insertAttachments(
    taskId: string,
    runId: string,
    files: readonly Omit<AttachmentRecord, 'id' | 'taskId' | 'runId' | 'label' | 'createdAt'>[],
    now: number,
    newId: () => string,
  ): AttachmentRecord[] {
    return this.transaction(() => {
      let count = num(this.#get('SELECT COUNT(*) AS n FROM attachments WHERE task_id = ?', taskId) ?? { n: 0 }, 'n');
      return files.map((file) => {
        count += 1;
        const record: AttachmentRecord = { ...file, id: newId(), taskId, runId, label: `f${count}`, createdAt: now };
        this.#run(
          `INSERT INTO attachments (id, task_id, run_id, label, name, kind, size, sha256, verdict, preview, summary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          record.id, taskId, runId, record.label, record.name, record.kind, record.size, record.sha256, record.verdict,
          record.preview, record.summary, now,
        );
        return record;
      });
    });
  }

  /** A task's attachments that are still kept, in order. */
  taskAttachments(taskId: string): AttachmentRecord[] {
    return this.#all('SELECT * FROM attachments WHERE task_id = ? AND purged_at IS NULL ORDER BY created_at ASC, rowid ASC', taskId).map(toAttachment);
  }

  /** Kept attachments recorded before `cutoff`. */
  attachmentsBefore(cutoff: number): AttachmentRecord[] {
    return this.#all('SELECT * FROM attachments WHERE created_at < ? AND purged_at IS NULL ORDER BY created_at ASC, rowid ASC', cutoff).map(toAttachment);
  }

  /** Forgets an attachment's name and preview; the archive file goes once no kept record uses it. */
  purgeAttachment(id: string, now: number): void {
    this.#run("UPDATE attachments SET name = '', preview = NULL, summary = NULL, purged_at = ? WHERE id = ?", now, id);
  }

  attachmentInUse(sha256: string): boolean {
    return this.#get('SELECT 1 AS n FROM attachments WHERE sha256 = ? AND purged_at IS NULL LIMIT 1', sha256) !== undefined;
  }

  // -- audit -----------------------------------------------------------------

  /** Appends a redacted audit record. */
  audit(type: string, taskId: string | null, data: Record<string, unknown>, now: number): void {
    this.#run('INSERT INTO audit (at, type, task_id, data) VALUES (?, ?, ?, ?)', now, type, taskId, JSON.stringify(redact(data)));
  }

  auditLog(limit = 100): AuditRecord[] {
    return this.#all('SELECT * FROM audit ORDER BY seq DESC LIMIT ?', limit).map((row) => ({
      seq: num(row, 'seq'),
      at: num(row, 'at'),
      type: str(row, 'type'),
      taskId: strOrNull(row, 'task_id'),
      data: JSON.parse(str(row, 'data')) as unknown,
    })).reverse();
  }

  // -- retention -------------------------------------------------------------

  /** Drops message bodies and draft payloads older than `cutoff`. */
  purgeBefore(cutoff: number): void {
    this.transaction(() => {
      this.#run('DELETE FROM messages WHERE created_at < ?', cutoff);
      this.#run("UPDATE approvals SET payload = NULL WHERE created_at < ? AND status != 'pending'", cutoff);
      this.#run("UPDATE tasks SET owner_notes = '[]', summary = NULL, log = NULL, events = NULL WHERE updated_at < ? AND state IN ('done', 'failed')", cutoff);
      this.#run("UPDATE worker_runs SET brief = NULL, report = NULL, error = NULL WHERE created_at < ? AND status != 'running'", cutoff);
      this.#run('UPDATE changes SET payload = NULL WHERE created_at < ?', cutoff);
      this.#run("UPDATE follow_ups SET what = NULL WHERE updated_at < ? AND state != 'open'", cutoff);
      this.#run("UPDATE tickets SET notes = NULL, pending_events = NULL WHERE state != 'open' AND updated_at < ?", cutoff);
      this.#run("DELETE FROM asks WHERE status != 'open' AND closed_at < ?", cutoff);
      this.#run('DELETE FROM inbox WHERE created_at < ?', cutoff);
      this.#run("DELETE FROM waits WHERE state != 'open' AND resolved_at < ?", cutoff);
      this.#run("DELETE FROM rule_runs WHERE created_at < ? AND state NOT IN ('queued', 'running', 'proposed')", cutoff);
      this.#run('DELETE FROM processed_events WHERE at < ?', cutoff);
    });
  }
}
