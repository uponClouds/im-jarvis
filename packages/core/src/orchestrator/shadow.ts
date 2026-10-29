import { createHash } from 'node:crypto';

import { appendAudit } from '../audit/index.js';
import { formatMentionText } from '../ingest/display.js';
import type {
  BoundedIngestBuffer,
  IngestBatch,
  IngestMessage,
  ConversationContext,
} from '../ingest/index.js';
import type { SqliteDatabase } from '../store/index.js';
import type {
  TriageDecision,
  TriageEngine,
} from '../../../triage/src/engine.js';
import {
  killSwitch,
  transition,
  type EventType,
  type RiskLevel,
  type State,
} from './state.js';
import { clarificationHash, type OwnerClarificationIssuer } from './clarification.js';

export interface ShadowPlanResult {
  replyDecision: 'yes' | 'no' | 'ask_owner';
  replyDraft: string | null;
  ownerQuestion?: string | null;
  replyConfidence: number;
  planHash: string | null;
  maxRisk: RiskLevel;
  intentCount: number;
  eventTypes: string[];
  remoteWriteCount: 0;
}

export interface ShadowRunResult {
  received: number;
  planned: number;
  dropped: number;
  blocked: number;
  notified: number;
  heldOwnerActive: number;
  failed: number;
  approvalRequested: number;
  remoteWriteCount: number;
}

export interface ShadowSource {
  poll(signal: AbortSignal): Promise<IngestMessage[]>;
}

export interface OwnerActivityCheck {
  check(batch: IngestBatch, signal: AbortSignal): Promise<boolean>;
}

export interface FreshSelftest {
  runFresh(
    taskId: string,
    signal: AbortSignal,
  ): Promise<{ passed: boolean; selftestId: number }>;
}

export interface ShadowPlanner {
  plan(input: {
    taskId: string;
    agentRunId: string;
    batch: IngestBatch;
    signal: AbortSignal;
  }): Promise<ShadowPlanResult>;
}

export interface LocalAlert {
  notify(reason: 'sandbox_selftest_failed'): void;
}

export interface ReplyApprovalIssuer {
  issue(input: {
    approvalId: string;
    taskId: string;
    replyId: string;
    expiresAt: number;
    requestSummary: string;
    signal: AbortSignal;
  }): Promise<void>;
}

export type AutoReplyDispatchStatus =
  | 'sent'
  | 'owner_active'
  | 'owner_activity_unavailable'
  | 'disabled'
  | 'lease_inactive'
  | 'loop_paused'
  | 'uncertain'
  | 'uncertain_no_replay'
  | 'not_sendable'
  | 'failed';

export interface AutoReplyDispatcher {
  send(input: {
    taskId: string;
    replyId: string;
    conversationId: string;
    requesterIsBot: boolean;
    text: string;
    signal: AbortSignal;
  }): Promise<{
    status: AutoReplyDispatchStatus;
    remoteWriteCount: 0 | 1;
  }>;
}

export interface ShadowOrchestratorOptions {
  database: SqliteDatabase;
  source: ShadowSource;
  ingest: BoundedIngestBuffer;
  triage: TriageEngine;
  ownerActivity: OwnerActivityCheck;
  selftest: FreshSelftest;
  planner: ShadowPlanner;
  alert: LocalAlert;
  now: () => number;
  retentionMs: number;
  mode?: 'shadow' | 'ask' | 'auto';
  approvalTtlMs?: number;
  replyApproval?: ReplyApprovalIssuer;
  autoConfidenceThreshold?: number;
  autoReply?: AutoReplyDispatcher;
  context?: { load(batch: IngestBatch, signal: AbortSignal): Promise<ConversationContext> };
  ownerClarification?: OwnerClarificationIssuer;
  createId: (kind: 'task' | 'agent-run' | 'reply' | 'approval') => string;
}

interface TaskRow {
  id: string;
  state: State;
}

const riskLevels = new Set<RiskLevel>(['L0', 'L1', 'L2', 'L3', 'L4']);
const riskOrder: readonly RiskLevel[] = ['L0', 'L1', 'L2', 'L3', 'L4'];

function safeTime(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function safeDuration(value: number | undefined, label: string): number {
  if (value === undefined || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function idempotencyKey(batch: IngestBatch): string {
  const requests = batch.messages
    .map((message) => [message.platform, message.messageId] as const)
    .sort(([leftPlatform, leftId], [rightPlatform, rightId]) =>
      leftPlatform.localeCompare(rightPlatform) || leftId.localeCompare(rightId),
    );
  return createHash('sha256')
    .update(JSON.stringify(requests), 'utf8')
    .digest('hex');
}

function assertPlanResult(value: ShadowPlanResult): ShadowPlanResult {
  if (
    value === null ||
    typeof value !== 'object' ||
    !new Set(['yes', 'no', 'ask_owner']).has(value.replyDecision) ||
    !Number.isFinite(value.replyConfidence) ||
    value.replyConfidence < 0 ||
    value.replyConfidence > 1 ||
    (value.replyDecision !== 'yes'
      ? value.replyDraft !== null
      : typeof value.replyDraft !== 'string' ||
        value.replyDraft.length === 0 ||
        value.replyDraft.length > 4_000) ||
    (value.replyDecision === 'ask_owner'
      ? typeof value.ownerQuestion !== 'string' || !value.ownerQuestion.trim() || value.ownerQuestion.length > 1_000
      : value.ownerQuestion != null) ||
    (value.planHash !== null &&
      (typeof value.planHash !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(value.planHash))) ||
    !riskLevels.has(value.maxRisk) ||
    !Number.isSafeInteger(value.intentCount) ||
    value.intentCount < 0 ||
    !Array.isArray(value.eventTypes) ||
    value.eventTypes.length > 1_000 ||
    !value.eventTypes.every(
      (eventType) =>
        typeof eventType === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,127}$/u.test(eventType),
    ) ||
    value.remoteWriteCount !== 0
  ) {
    throw new Error('Agent proposal contract is invalid');
  }
  return value;
}

function highestRisk(...values: RiskLevel[]): RiskLevel {
  return values.reduce((highest, value) =>
    riskOrder.indexOf(value) > riskOrder.indexOf(highest) ? value : highest,
  );
}

function newRunResult(): ShadowRunResult {
  return {
    received: 0,
    planned: 0,
    dropped: 0,
    blocked: 0,
    notified: 0,
    heldOwnerActive: 0,
    failed: 0,
    approvalRequested: 0,
    remoteWriteCount: 0,
  };
}

// Only the new lease holder may call this, before starting any live workers.
export function recoverInterruptedOperations(database: SqliteDatabase, now: number): number {
  safeTime(now, 'recovery time');
  return database.transaction(() => {
    const rows = database.prepare<[], TaskRow>(
      `SELECT id, state FROM tasks WHERE state IN ('EXECUTING', 'SENDING') ORDER BY id`,
    ).all();
    for (const row of rows) {
      database.prepare(`UPDATE tasks SET state = 'UNCERTAIN' WHERE id = ?`).run(row.id);
      if (row.state === 'SENDING') {
        database.prepare(`UPDATE replies SET state = 'uncertain'
          WHERE task_id = ? AND state = 'sending'`).run(row.id);
      } else {
        database.prepare(`UPDATE intents SET status = 'uncertain'
          WHERE task_id = ? AND status NOT IN ('executed', 'skipped')`).run(row.id);
      }
      appendAudit(database, {
        kind: 'task.recovered_uncertain', refId: row.id,
        payload: { from: row.state, to: 'UNCERTAIN' },
      }, now);
    }
    const questions = database.prepare<[], { id: string; task_id: string }>(
      "SELECT id,task_id FROM owner_clarifications WHERE state = 'sending'",
    ).all();
    for (const question of questions) {
      database.prepare("UPDATE owner_clarifications SET state = 'uncertain' WHERE id = ?").run(question.id);
      database.prepare("UPDATE tasks SET state = 'FAILED' WHERE id = ? AND state = 'NEEDS_INFO'").run(question.task_id);
      appendAudit(database, { kind: 'owner_info.delivery_uncertain', refId: question.task_id,
        payload: { outcome: 'interrupted_no_replay' } }, now);
    }
    return rows.length + questions.length;
  }).immediate();
}

export class ShadowOrchestrator {
  constructor(private readonly options: ShadowOrchestratorOptions) {
    safeTime(options.retentionMs, 'retention duration');
    if (options.mode === 'ask' || options.mode === 'auto') {
      safeDuration(options.approvalTtlMs, 'approval TTL');
      if (options.replyApproval === undefined) {
        throw new Error(`${options.mode} mode requires reply approval`);
      }
    }
    if (options.mode === 'auto') {
      if (
        typeof options.autoConfidenceThreshold !== 'number' ||
        !Number.isFinite(options.autoConfidenceThreshold) ||
        options.autoConfidenceThreshold < 0 ||
        options.autoConfidenceThreshold > 1
      ) {
        throw new TypeError('auto confidence threshold is invalid');
      }
      if (options.autoReply === undefined) {
        throw new Error('auto mode requires a reply dispatcher');
      }
    }
  }

  activateKillSwitch(): void {
    const rows = this.options.database
      .prepare<[], TaskRow>('SELECT id, state FROM tasks ORDER BY id')
      .all();
    const action = killSwitch(rows);
    const apply = this.options.database.transaction(() => {
      const cancel = this.options.database.prepare(
        'UPDATE tasks SET state = ? WHERE id = ?',
      );
      for (const taskId of action.cancel) cancel.run('CANCELLED', taskId);
      if (action.revokeGrants) {
        this.options.database.prepare('UPDATE grants SET revoked = 1').run();
      }
      this.options.database.prepare(
        `INSERT INTO settings (key, value, version)
         VALUES ('global_mode', ?, 1)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           version = settings.version + 1`,
      ).run(action.setGlobalMode);
      this.options.database.prepare(
        `INSERT INTO settings (key, value, version)
         VALUES ('kill_switch', 'on', 1)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           version = settings.version + 1`,
      ).run();
    });
    apply.immediate();
    const now = safeTime(this.options.now(), 'current time');
    const cancelled = new Set(action.cancel);
    for (const row of rows) {
      if (!cancelled.has(row.id)) continue;
      appendAudit(
        this.options.database,
        {
          kind: 'task.transition',
          refId: row.id,
          payload: { event: 'kill_switch', from: row.state, to: 'CANCELLED' },
        },
        now,
      );
    }
    appendAudit(
      this.options.database,
      {
        kind: 'runtime.kill_switch',
        payload: { cancelledTaskCount: action.cancel.length, mode: 'shadow' },
      },
      now,
    );
  }

  async runOnce(signal: AbortSignal): Promise<ShadowRunResult> {
    const result = newRunResult();
    await this.resumeClarifications(signal, result);
    const messages = await this.options.source.poll(signal);
    result.received = messages.length;
    const batches: IngestBatch[] = [];
    const now = safeTime(this.options.now(), 'current time');
    for (const message of messages) {
      const pushed = this.options.ingest.push(message, now);
      batches.push(...pushed.ready);
    }
    batches.push(...this.options.ingest.flushAll());
    for (const batch of batches) {
      await this.processBatch(batch, signal, result);
    }
    return result;
  }

  private async processBatch(
    batch: IngestBatch,
    signal: AbortSignal,
    result: ShadowRunResult,
  ): Promise<void> {
    if (batch.messages.length === 0) return;
    this.persistMessages(batch);
    const key = idempotencyKey(batch);
    const existing = this.options.database
      .prepare('SELECT id FROM tasks WHERE idempotency_key = ?')
      .get(key);
    if (existing !== undefined) return;

    const decision = await this.options.triage.evaluate(batch, signal);
    const taskId = this.options.createId('task');
    this.recordTriage(taskId, key, batch, decision);
    this.move(taskId, 'RECEIVED', 'triage');

    if (decision.state === 'DROPPED') {
      this.move(taskId, 'TRIAGED', 'drop');
      result.dropped += 1;
      return;
    }
    if (decision.state === 'NOTIFY_ONLY') {
      this.move(taskId, 'TRIAGED', 'notify');
      result.notified += 1;
      return;
    }
    if (decision.state === 'BLOCKED') {
      this.move(taskId, 'TRIAGED', 'block');
      result.blocked += 1;
      return;
    }
    const mode = this.options.mode ?? 'shadow';
    const ownerActive = mode === 'ask'
      ? false
      : await this.options.ownerActivity.check(batch, signal);
    if (mode === 'shadow' && ownerActive) {
      this.move(taskId, 'TRIAGED', 'hold_owner_active');
      result.heldOwnerActive += 1;
      return;
    }
    if (this.killSwitchActive()) {
      this.move(taskId, 'TRIAGED', 'kill_switch');
      return;
    }

    this.move(taskId, 'TRIAGED', 'start_planning');
    await this.planTask(taskId, batch, decision.riskHint, ownerActive, signal, result);
  }

  private async planTask(
    taskId: string, batch: IngestBatch, baseRisk: RiskLevel, ownerActive: boolean,
    signal: AbortSignal, result: ShadowRunResult,
  ): Promise<void> {
    const mode = this.options.mode ?? 'shadow';
    let planningBatch = batch;
    if (batch.messages[0]?.conversationType === 'group' && this.options.context !== undefined) {
      let context: ConversationContext;
      try { context = await this.options.context.load(batch, signal); }
      catch { context = { messages: [], incomplete: true }; }
      planningBatch = { ...batch, context };
      appendAudit(this.options.database, {
        kind: 'context.assembled', refId: taskId,
        payload: { messageCount: context.messages.length, incomplete: context.incomplete },
      }, this.options.now());
    }
    let selftest: { passed: boolean; selftestId: number };
    try {
      selftest = await this.options.selftest.runFresh(taskId, signal);
    } catch {
      this.recordSelftestFailure(taskId);
      result.failed += 1;
      return;
    }
    if (!selftest.passed) {
      this.recordSelftestFailure(taskId);
      result.failed += 1;
      return;
    }

    const agentRunId = this.options.createId('agent-run');
    this.options.database.prepare(
      `INSERT INTO agent_runs
        (id, task_id, phase, adapter, sandbox_provider, selftest_id, started_at)
       VALUES (?, ?, 'plan', 'codex-app-server', 'seatbelt', ?, ?)`,
    ).run(agentRunId, taskId, selftest.selftestId, this.options.now());
    let proposal: ShadowPlanResult;
    try {
      proposal = assertPlanResult(
        await this.options.planner.plan({
          taskId,
          agentRunId,
          batch: planningBatch,
          signal,
        }),
      );
    } catch {
      this.finishAgentRun(agentRunId, 1, { outcome: 'failed' });
      this.move(taskId, 'PLANNING', 'fail');
      appendAudit(
        this.options.database,
        {
          kind: 'agent.plan_failed',
          refId: taskId,
          payload: { outcome: 'failed' },
        },
        safeTime(this.options.now(), 'current time'),
      );
      result.failed += 1;
      return;
    }

    const intentRisks = this.options.database
      .prepare<[string], { level: RiskLevel }>(
        'SELECT level FROM intents WHERE task_id = ?',
      )
      .all(taskId)
      .map((row) => row.level);
    const effectiveRisk = highestRisk(
      baseRisk,
      proposal.maxRisk,
      ...intentRisks,
      ...(proposal.replyDraft === null ? [] : ['L1' as const]),
    );
    this.finishAgentRun(agentRunId, 0, {
      eventTypes: proposal.eventTypes,
      intentCount: proposal.intentCount,
      maxRisk: effectiveRisk,
      remoteWriteCount: 0,
    });
    this.options.database.prepare(
      'UPDATE tasks SET risk_level = ?, plan_hash = ? WHERE id = ?',
    ).run(effectiveRisk, proposal.planHash, taskId);
    if (proposal.replyDecision === 'ask_owner' && mode !== 'shadow') {
      if (effectiveRisk === 'L4' || this.killSwitchActive() || this.options.ownerClarification === undefined ||
        (batch.ownerClarifications?.length ?? 0) >= 3) {
        this.move(taskId, 'PLANNING', 'fail'); result.failed += 1; return;
      }
      this.move(taskId, 'PLANNING', 'request_info');
      const task = this.options.database.prepare<[string], { created_at: number }>('SELECT created_at FROM tasks WHERE id = ?').get(taskId)!;
      const retentionUntil = task.created_at + this.options.retentionMs;
      try {
        await this.options.ownerClarification.issue({ clarificationId: this.options.createId('approval'), taskId,
          batch, question: proposal.ownerQuestion!, retentionUntil,
          expiresAt: Math.min(this.options.now() + this.options.approvalTtlMs!, retentionUntil), signal });
        result.remoteWriteCount += 1; result.planned += 1;
      } catch {
        const current = this.options.database.prepare<[string], { state: string }>('SELECT state FROM tasks WHERE id = ?').get(taskId);
        if (current?.state === 'NEEDS_INFO') this.move(taskId, 'NEEDS_INFO', 'fail');
        result.failed += 1;
      }
      return;
    }
    this.move(taskId, 'PLANNING', 'plan_ready');
    this.move(taskId, 'PLANNED', 'review_risk');
    this.move(taskId, 'RISK_REVIEWED', 'prepare_reply');
    if (mode === 'ask' || mode === 'auto') {
      if (effectiveRisk === 'L4') {
        this.move(taskId, 'REPLY_DECISION', 'fail');
        appendAudit(
          this.options.database,
          {
            kind: 'reply.approval_blocked',
            refId: taskId,
            payload: { riskLevel: 'L4' },
          },
          safeTime(this.options.now(), 'current time'),
        );
        result.failed += 1;
        return;
      }
      if (proposal.replyDecision === 'no') {
        this.move(taskId, 'REPLY_DECISION', 'shadow_log');
        this.move(taskId, 'SHADOW_LOGGED', 'complete');
        result.planned += 1;
        return;
      }
      const replyId = this.options.createId('reply');
      if (
        mode === 'ask' ||
        (batch.ownerClarifications?.length ?? 0) > 0 ||
        ownerActive ||
        proposal.replyConfidence < this.options.autoConfidenceThreshold! ||
        effectiveRisk === 'L2' ||
        effectiveRisk === 'L3'
      ) {
        await this.requestReplyApproval(
          taskId,
          replyId,
          proposal.replyDraft!,
          batch,
          signal,
          result,
        );
        return;
      }
      this.options.database.prepare(
        `INSERT INTO replies (id, task_id, draft, state, created_at)
         VALUES (?, ?, ?, 'approved', ?)`,
      ).run(replyId, taskId, proposal.replyDraft, this.options.now());
      let dispatched: Awaited<ReturnType<AutoReplyDispatcher['send']>>;
      try {
        dispatched = await this.options.autoReply!.send({
          taskId,
          replyId,
          conversationId: batch.messages[0]!.conversationId,
          requesterIsBot: batch.messages.some((message) => message.senderIsBot),
          text: proposal.replyDraft!,
          signal,
        });
      } catch {
        this.failReply(taskId, replyId);
        result.failed += 1;
        return;
      }
      if (
        !Number.isSafeInteger(dispatched.remoteWriteCount) ||
        dispatched.remoteWriteCount < 0 ||
        dispatched.remoteWriteCount > 1
      ) {
        this.failReply(taskId, replyId);
        result.failed += 1;
        return;
      }
      result.remoteWriteCount += dispatched.remoteWriteCount;
      if (dispatched.status === 'owner_active') {
        const changed = this.options.database.prepare(
          `UPDATE replies SET state = 'drafted'
           WHERE id = ? AND task_id = ? AND state = 'approved'`,
        ).run(replyId, taskId);
        if (changed.changes !== 1) throw new Error('auto reply downgrade failed');
        await this.requestReplyApproval(
          taskId,
          replyId,
          proposal.replyDraft!,
          batch,
          signal,
          result,
        );
        return;
      }
      if (dispatched.status === 'sent') {
        result.planned += 1;
        return;
      }
      if (dispatched.status === 'loop_paused') {
        const paused = this.options.database.transaction(() => {
          const reply = this.options.database.prepare(
            `UPDATE replies SET state = 'loop_paused'
             WHERE id = ? AND task_id = ? AND state = 'approved'`,
          ).run(replyId, taskId);
          const task = this.options.database.prepare(
            `UPDATE tasks SET state = 'DONE'
             WHERE id = ? AND state = 'REPLY_DECISION'`,
          ).run(taskId);
          if (reply.changes !== 1 || task.changes !== 1) {
            throw new Error('auto reply pause persistence failed');
          }
        });
        paused.immediate();
        result.planned += 1;
        return;
      }
      if (
        dispatched.status === 'uncertain' ||
        dispatched.status === 'uncertain_no_replay'
      ) {
        result.failed += 1;
        return;
      }
      this.failReply(taskId, replyId);
      result.failed += 1;
      return;
    }
    if (proposal.replyDraft !== null) {
      this.options.database.prepare(
        `INSERT INTO replies (id, task_id, draft, state)
         VALUES (?, ?, ?, 'shadow_logged')`,
      ).run(this.options.createId('reply'), taskId, proposal.replyDraft);
    }
    this.move(taskId, 'REPLY_DECISION', 'shadow_log');
    this.move(taskId, 'SHADOW_LOGGED', 'complete');
    appendAudit(
      this.options.database,
      {
        kind: 'shadow.plan_recorded',
        refId: taskId,
        payload: {
          eventTypes: proposal.eventTypes,
          intentCount: proposal.intentCount,
          maxRisk: effectiveRisk,
          remoteWriteCount: 0,
          replyLength: proposal.replyDraft?.length ?? 0,
        },
      },
      safeTime(this.options.now(), 'current time'),
    );
    result.planned += 1;
  }

  private async resumeClarifications(signal: AbortSignal, result: ShadowRunResult): Promise<void> {
    if (this.options.mode !== 'ask' && this.options.mode !== 'auto') return;
    if (this.killSwitchActive()) return;
    const rows = this.options.database.prepare<[], {
      id: string; task_id: string; request_json: string; question: string; request_hash: string;
      risk_level: RiskLevel; conv_id: string;
    }>(`SELECT c.*,t.risk_level,t.conv_id FROM owner_clarifications c JOIN tasks t ON t.id = c.task_id
      WHERE c.state = 'answered' AND t.state = 'NEEDS_INFO' AND t.mode IN ('ask','auto')
      ORDER BY c.created_at,c.id LIMIT 20`).all();
    for (const row of rows) {
      if (signal.aborted || this.killSwitchActive()) return;
      let batch: IngestBatch;
      try {
        batch = JSON.parse(row.request_json) as IngestBatch;
        if (clarificationHash(row.task_id, batch, row.question) !== row.request_hash || !riskLevels.has(row.risk_level) || !batch.messages.length ||
          batch.messages.some((message) => message.conversationId !== row.conv_id)) throw new Error('invalid request');
      } catch { this.move(row.task_id, 'NEEDS_INFO', 'fail'); result.failed += 1; continue; }
      const supplements = this.options.database.prepare<[string, number], { question: string; answer: string }>(
        `SELECT question,answer FROM owner_clarifications WHERE task_id = ? AND state IN ('answered','consumed')
          AND answer IS NOT NULL AND retention_until > ? ORDER BY created_at,rowid LIMIT 3`,
      ).all(row.task_id, this.options.now());
      if (!supplements.length) { this.move(row.task_id, 'NEEDS_INFO', 'cancel'); continue; }
      const claimed = this.options.database.transaction(() => {
        const changed = this.options.database.prepare("UPDATE owner_clarifications SET state = 'consumed' WHERE id = ? AND state = 'answered'").run(row.id);
        if (changed.changes !== 1) return false;
        this.move(row.task_id, 'NEEDS_INFO', 'resume_planning');
        return true;
      }).immediate();
      if (!claimed) continue;
      await this.planTask(row.task_id, { ...batch, ownerClarifications: supplements }, row.risk_level, false, signal, result);
    }
  }

  private async requestReplyApproval(
    taskId: string,
    replyId: string,
    draft: string,
    batch: IngestBatch,
    signal: AbortSignal,
    result: ShadowRunResult,
  ): Promise<void> {
    const existing = this.options.database.prepare<
      [string],
      { state: string }
    >('SELECT state FROM replies WHERE id = ?').get(replyId);
    if (existing === undefined) {
      this.options.database.prepare(
        `INSERT INTO replies (id, task_id, draft, state, created_at)
         VALUES (?, ?, ?, 'drafted', ?)`,
      ).run(replyId, taskId, draft, this.options.now());
    } else if (existing.state !== 'drafted') {
      throw new Error('reply is not ready for approval');
    }
    const approvalId = this.options.createId('approval');
    try {
      await this.options.replyApproval!.issue({
        approvalId,
        taskId,
        replyId,
        expiresAt: this.options.now() + this.options.approvalTtlMs!,
        requestSummary: batch.messages
          .map((message) => formatMentionText(message.text, message.mentions))
          .join('\n')
          .slice(0, 4_000),
        signal,
      });
    } catch {
      const row = this.options.database.prepare<[string], { state: State }>(
        'SELECT state FROM tasks WHERE id = ?',
      ).get(taskId);
      if (row?.state === 'REPLY_DECISION') {
        this.move(taskId, 'REPLY_DECISION', 'fail');
      }
      result.failed += 1;
      return;
    }
    result.approvalRequested += 1;
    result.remoteWriteCount += 1;
    result.planned += 1;
  }

  private failReply(taskId: string, replyId: string): void {
    this.options.database.prepare(
      `UPDATE replies SET state = 'failed'
       WHERE id = ? AND state IN ('approved', 'drafted')`,
    ).run(replyId);
    const row = this.options.database.prepare<[string], { state: State }>(
      'SELECT state FROM tasks WHERE id = ?',
    ).get(taskId);
    if (row?.state === 'REPLY_DECISION') {
      this.move(taskId, 'REPLY_DECISION', 'fail');
    }
  }

  private persistMessages(batch: IngestBatch): void {
    const first = batch.messages[0]!;
    this.options.database.prepare(
      `INSERT INTO conversations (id, platform, type, paused_by_owner)
       VALUES (?, ?, ?, 0)
       ON CONFLICT(id) DO NOTHING`,
    ).run(first.conversationId, first.platform, first.conversationType);
    const insert = this.options.database.prepare(
      `INSERT INTO messages
        (platform, msg_id, conv_id, sender_id, sender_is_bot, sender_tenant,
         text, mentions_json, ts, via, ingested_at, retention_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'poll', ?, ?)
       ON CONFLICT(platform, msg_id) DO UPDATE SET
         sender_is_bot = MAX(messages.sender_is_bot, excluded.sender_is_bot)`,
    );
    const now = safeTime(this.options.now(), 'current time');
    for (const message of batch.messages) {
      insert.run(
        message.platform,
        message.messageId,
        message.conversationId,
        message.senderId,
        message.senderIsBot ? 1 : 0,
        message.senderTenant,
        message.text,
        JSON.stringify(message.mentions),
        message.timestamp,
        now,
        now + this.options.retentionMs,
      );
    }
  }

  private recordTriage(
    taskId: string,
    key: string,
    batch: IngestBatch,
    decision: TriageDecision,
  ): void {
    const now = safeTime(this.options.now(), 'current time');
    const record = this.options.database.transaction(() => {
      this.options.database.prepare(
        `INSERT INTO tasks
          (id, conv_id, request_ids_json, state, mode, risk_level, created_at,
           idempotency_key)
         VALUES (?, ?, ?, 'RECEIVED', ?, ?, ?, ?)`,
      ).run(
        taskId,
        batch.messages[0]!.conversationId,
        JSON.stringify(batch.messages.map((message) => message.messageId)),
        this.options.mode ?? 'shadow',
        decision.riskHint,
        now,
        key,
      );
      const selectMessage = this.options.database.prepare<
        [string, string],
        { id: number }
      >('SELECT id FROM messages WHERE platform = ? AND msg_id = ?');
      const triage = this.options.database.prepare(
        `INSERT INTO triage_results
          (message_id, relevance, intent, risk_hint, injection_suspect,
           rule_hits_json, model, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateRetention = this.options.database.prepare(
        `UPDATE messages SET text = ?, retention_until = ? WHERE id = ?`,
      );
      for (const message of batch.messages) {
        const row = selectMessage.get(message.platform, message.messageId);
        if (row === undefined) throw new Error('persisted message is missing');
        triage.run(
          row.id,
          decision.relevance,
          decision.intent,
          decision.riskHint,
          decision.injectionSuspect ? 1 : 0,
          JSON.stringify(decision.ruleHits),
          decision.model,
          now,
        );
        updateRetention.run(
          decision.retainText ? message.text : null,
          now + this.options.retentionMs,
          row.id,
        );
      }
    });
    record.immediate();
  }

  private finishAgentRun(
    agentRunId: string,
    exitCode: number,
    output: Record<string, unknown>,
  ): void {
    this.options.database.prepare(
      `UPDATE agent_runs
       SET ended_at = ?, exit_code = ?, output_json = ?
       WHERE id = ?`,
    ).run(this.options.now(), exitCode, JSON.stringify(output), agentRunId);
  }

  private recordSelftestFailure(taskId: string): void {
    this.move(taskId, 'PLANNING', 'fail');
    this.options.alert.notify('sandbox_selftest_failed');
    appendAudit(
      this.options.database,
      {
        kind: 'sandbox.selftest_failed',
        refId: taskId,
        payload: { degradedTo: 'triage_only' },
      },
      safeTime(this.options.now(), 'current time'),
    );
  }

  private killSwitchActive(): boolean {
    const row = this.options.database
      .prepare<[], { value: string }>(
        `SELECT value FROM settings WHERE key = 'kill_switch'`,
      )
      .get();
    return row?.value === 'on' || row?.value === 'enabled';
  }

  private move(taskId: string, from: State, event: EventType): State {
    const outcome = transition(from, { type: event }, {
      actor: null,
      allIntentsLevel: null,
      grantPlanHash: null,
      grantValid: false,
      mode: this.options.mode ?? 'shadow',
      planHash: null,
      uncertainFrom: null,
    });
    if ('error' in outcome) throw new Error(outcome.error);
    const changed = this.options.database.prepare(
      'UPDATE tasks SET state = ? WHERE id = ? AND state = ?',
    ).run(outcome.next, taskId, from);
    if (changed.changes !== 1) throw new Error('task state changed concurrently');
    appendAudit(
      this.options.database,
      {
        kind: 'task.transition',
        refId: taskId,
        payload: { event, from, to: outcome.next },
      },
      safeTime(this.options.now(), 'current time'),
    );
    return outcome.next;
  }
}
