import {
  buildClarifyCard,
  buildNoticeCard,
  buildReplyApprovalCard,
  buildResolvedCard,
  clarifyHash,
  describeReasons,
  replyHash,
  verifyCardAction,
} from './approval.ts';
import type { ConversationLabel } from './approval.ts';
import { buildContext } from './context.ts';
import { assessReply, decideReply, sanitizeDraft } from './policy.ts';
import { KeyedRunner } from './queue.ts';
import { redact } from './redact.ts';
import type { ApprovalRecord, ApprovalStatus, ClarifyPayload, ReplyPayload, Store, TaskRecord } from './store.ts';
import {
  DeliveryRejectedError,
} from './types.ts';
import type {
  Brain,
  BrainDecision,
  CapabilityHub,
  CardAction,
  Channel,
  ChannelEvent,
  ConversationKind,
  Message,
  Mode,
  OwnerCard,
} from './types.ts';

export interface WatchedConversation {
  kind: ConversationKind;
  name: string;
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
  conversations: ReadonlyMap<string, WatchedConversation>;
  reportAllDecisions: boolean;
  approvalTtlMs: number;
  autoConfidenceThreshold: number;
  ownerActiveWindowMs: number;
  historyWindowMs: number;
  retentionMs: number;
  maxClarifyRounds: number;
  replyMark: string;
  brainGrant: readonly string[];
  concurrency: number;
  /** Talking to bots: after `maxReplies` sends within `windowMs`, stop for `pauseMs`. */
  loopBreaker: LoopBreaker;
}

export interface Logger {
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  error(event: string, data?: Record<string, unknown>): void;
}

export interface EngineDeps {
  store: Store;
  channel: Channel;
  brain: Brain;
  hub: CapabilityHub;
  config: EngineConfig;
  now: () => number;
  newId: () => string;
  log: Logger;
}

const pausedKey = 'jarvis.paused';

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
  readonly #d: EngineDeps;
  readonly #runner: KeyedRunner;
  readonly #abort = new AbortController();

  constructor(deps: EngineDeps) {
    this.#d = deps;
    this.#runner = new KeyedRunner(
      deps.config.concurrency,
      (conversationId) => this.#runConversation(conversationId),
      (conversationId, error) => deps.log.error('conversation.failed', { conversationId, error: String(error) }),
    );
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  stop(): void {
    this.#abort.abort();
  }

  /** Waits until no conversation is being processed. */
  async idle(): Promise<void> {
    await this.#runner.idle();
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
    for (const task of store.tasksInState('working')) {
      // A brain run has no external side effects, so re-thinking is safe.
      store.updateTask(task.id, { state: 'open' }, now);
    }
  }

  /** Ingests one channel event. */
  async handle(event: ChannelEvent): Promise<void> {
    if (event.type === 'card_action') {
      await this.#handleCardAction(event.action);
      return;
    }
    this.#ingest(event.message);
  }

  /** Schedules every conversation that has work. */
  schedule(): void {
    if (isPaused(this.#d.store)) return;
    for (const conversationId of this.#d.store.conversationsWithUnassignedRequests(this.#d.config.owner.id)) {
      if (this.#d.config.conversations.has(conversationId)) this.#runner.request(conversationId);
    }
    for (const task of this.#d.store.tasksInState('open')) this.#runner.request(task.conversationId);
  }

  /** Periodic housekeeping: expiry, card refresh, retention. */
  async tick(): Promise<void> {
    const { store } = this.#d;
    const now = this.#d.now();
    for (const approval of store.pendingApprovals()) {
      if (now < approval.expiresAt) continue;
      if (store.resolveApproval(approval.id, 'expired', now)) {
        store.updateTask(approval.taskId, { state: 'done', outcome: 'approval_expired' }, now);
        store.audit('approval.expired', approval.taskId, { kind: approval.kind }, now);
      }
    }
    for (const approval of store.unsyncedApprovals()) await this.#syncCard(approval);
    store.purgeBefore(now - this.#d.config.retentionMs);
    this.schedule();
  }

  // -- ingest ----------------------------------------------------------------

  #ingest(message: Message): void {
    const { store, config } = this.#d;
    const conversation = config.conversations.get(message.conversationId);
    if (conversation === undefined) return;
    const request = this.#isRequest(message, conversation);
    const result = store.upsertMessage(message, this.#d.now(), request);
    if (result === 'unchanged' || !request || message.recalled) return;
    if (!isPaused(store)) this.#runner.request(message.conversationId);
  }

  /** People's messages are requests; bots only when allowlisted and addressing the owner. */
  #isRequest(message: Message, conversation: WatchedConversation): boolean {
    const ownerId = this.#d.config.owner.id;
    if (message.senderId === ownerId) return false;
    if (!message.senderIsBot) return true;
    return (conversation.testBots ?? []).includes(message.senderId)
      && message.mentions.some((mention) => mention.id === ownerId);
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
    if (isPaused(store) || !config.conversations.has(conversationId)) return;
    const now = this.#d.now();
    let fresh = store.unassignedRequests(conversationId, config.owner.id);
    const fromBots = fresh.filter((message) => message.senderIsBot);
    if (fromBots.length > 0 && await this.#loopBroken(conversationId, now)) {
      // Dropped, not deferred: a backlog replayed after the pause would restart the loop.
      store.demoteRequests(fromBots.map((message) => message.id));
      fresh = fresh.filter((message) => !message.senderIsBot);
    }
    let task = store.activeTask(conversationId);
    if (task !== null && task.state === 'waiting_owner') {
      if (fresh.length === 0) return;
      // New messages change the situation: earlier drafts and questions are stale.
      for (const approval of store.pendingApprovals(task.id)) store.resolveApproval(approval.id, 'superseded', now);
    }
    if (task === null) {
      if (fresh.length === 0) return;
      task = store.createTask(this.#d.newId(), conversationId, now);
      store.audit('task.created', task.id, { requests: fresh.length }, now);
    }
    store.assignMessages(task.id, fresh.map((message) => message.id));
    for (const approval of store.unsyncedApprovals()) await this.#syncCard(approval);
    await this.#think(task.id);
  }

  async #think(taskId: string): Promise<void> {
    const { store, config } = this.#d;
    const task = store.getTask(taskId);
    if (task === null) return;
    const conversation = config.conversations.get(task.conversationId);
    if (conversation === undefined) return;
    const now = this.#d.now();
    store.updateTask(task.id, { state: 'working' }, now);

    const requests = store.taskMessages(task.id);
    const recent = store.recentMessages(task.conversationId, now - config.historyWindowMs, 200);
    const byId = new Map([...recent, ...requests].map((message) => [message.id, message]));
    const context = buildContext({
      messages: [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)),
      requestIds: new Set(requests.map((message) => message.id)),
      ownerId: config.owner.id,
    });
    const signal = this.#abort.signal;
    const capabilities = this.#d.hub.session(
      { taskId: task.id, conversationId: task.conversationId, caller: 'brain', signal },
      config.brainGrant,
    );

    let decision: BrainDecision;
    try {
      decision = await this.#d.brain.run({
        taskId: task.id,
        conversation: { kind: conversation.kind, name: conversation.name },
        owner: { name: config.owner.name, aliases: config.owner.aliases },
        history: context.history,
        requests: context.requests,
        ownerNotes: task.ownerNotes,
        contextIncomplete: context.contextIncomplete,
        capabilities,
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        store.updateTask(task.id, { state: 'open' }, this.#d.now());
        return;
      }
      this.#d.log.error('brain.failed', { taskId: task.id, error: String(error) });
      store.updateTask(task.id, { state: 'failed', outcome: 'brain_failed' }, this.#d.now());
      store.audit('brain.failed', task.id, {}, this.#d.now());
      await this.#notify(`Jarvis 处理失败 · ${conversation.name}`, [
        { label: '请求', text: preview(requests) },
        { text: '大脑调用失败，这条消息需要你亲自处理。' },
      ], 'danger');
      return;
    }
    store.audit('brain.decision', task.id, { kind: decision.kind, contextIncomplete: context.contextIncomplete }, this.#d.now());
    await this.#apply(task, conversation, requests, decision);
  }

  async #apply(task: TaskRecord, conversation: WatchedConversation, requests: Message[], decision: BrainDecision): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const mode = conversation.mode ?? config.mode;
    const label = this.#labelFor(task, requests);

    switch (decision.kind) {
      case 'ignore': {
        store.updateTask(task.id, { state: 'done', outcome: 'ignored' }, now);
        await this.#report(label, '忽略', decision.summary);
        return;
      }
      case 'notify_owner': {
        store.updateTask(task.id, { state: 'done', outcome: 'notified' }, now);
        await this.#notify(`需要你知道 · ${conversation.name}`, [
          { label: `${label.requester} 的消息`, text: label.requestPreview },
          { label: 'Jarvis', text: decision.notice },
        ]);
        return;
      }
      case 'ask_owner': {
        if (task.clarifyRounds >= config.maxClarifyRounds) {
          store.updateTask(task.id, { state: 'done', outcome: 'clarify_limit' }, now);
          await this.#notify(`需要你亲自处理 · ${conversation.name}`, [
            { label: `${label.requester} 的请求`, text: label.requestPreview },
            { text: `已追问 ${config.maxClarifyRounds} 轮仍无法拟稿，请直接处理。` },
          ], 'warning');
          return;
        }
        const payload: ClarifyPayload = { question: decision.question, summary: decision.summary };
        await this.#requestApproval(task, 'clarify', clarifyHash({ taskId: task.id, question: decision.question }), payload, label);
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
        const assessment = assessReply({
          text: draft,
          conversationKind: conversation.kind,
          mentionsOwner: requests.some((message) => message.mentions.some((m) => m.id === config.owner.id)),
          riskHint: decision.riskHint,
        });
        const lastOwnerAt = store.lastOwnerMessageAt(task.conversationId, config.owner.id);
        const verdict = decideReply({
          mode,
          level: assessment.level,
          confidence: decision.confidence,
          threshold: config.autoConfidenceThreshold,
          ownerActive: lastOwnerAt !== null && lastOwnerAt >= now - config.ownerActiveWindowMs,
          ownerClarified: task.ownerNotes.length > 0,
        });
        store.audit('reply.assessed', task.id, { level: assessment.level, reasons: assessment.reasons, verdict, mode }, now);
        const lastRequest = requests.at(-1);
        const payload: ReplyPayload = {
          draft,
          replyToMessageId: conversation.kind === 'group' && lastRequest !== undefined ? lastRequest.id : null,
          level: assessment.level,
          reasons: assessment.reasons,
          summary: decision.summary,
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
        const hash = replyHash({
          taskId: task.id,
          conversationId: task.conversationId,
          draft,
          replyToMessageId: payload.replyToMessageId,
        });
        if (verdict === 'require_approval') {
          await this.#requestApproval(task, 'reply', hash, payload, label);
          return;
        }
        await this.#report(label, '自动回复', decision.summary);
        await this.#deliver(task, null, payload);
        return;
      }
    }
  }

  async #requestApproval(
    task: TaskRecord,
    kind: ApprovalRecord['kind'],
    hash: string,
    payload: ReplyPayload | ClarifyPayload,
    label: ConversationLabel,
  ): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    const approval: Omit<ApprovalRecord, 'cardMessageId' | 'cardSynced' | 'decidedAt' | 'status'> = {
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
      store.updateTask(task.id, { state: 'waiting_owner' }, now);
    });
    store.audit('approval.requested', task.id, { kind, level: kind === 'reply' ? (payload as ReplyPayload).level : null }, now);
    const card = kind === 'reply'
      ? buildReplyApprovalCard(approval, payload as ReplyPayload, label)
      : buildClarifyCard(approval, payload as ClarifyPayload, label);
    try {
      const sent = await this.#d.channel.sendOwnerCard({ card, idempotencyKey: approval.id, signal: this.#abort.signal });
      store.setApprovalCard(approval.id, sent.messageId);
    } catch (error) {
      // Without a card the owner cannot act; the approval simply expires.
      this.#d.log.error('approval.card_failed', { taskId: task.id, error: String(error) });
      store.audit('approval.card_failed', task.id, {}, this.#d.now());
    }
  }

  // -- owner actions ---------------------------------------------------------

  async #handleCardAction(action: CardAction): Promise<void> {
    const { store, config } = this.#d;
    const now = this.#d.now();
    if (!store.claimEvent(action.eventId, now)) return;
    const approval = store.approvalByCard(action.cardMessageId);
    if (approval === null) {
      store.audit('card.unknown', null, {}, now);
      return;
    }
    const verdict = verifyCardAction({ action, approval, ownerId: config.owner.id, now });
    if (!verdict.ok) {
      store.audit('card.rejected', approval.taskId, { reason: verdict.reason }, now);
      if (verdict.reason === 'expired' && store.resolveApproval(approval.id, 'expired', now)) {
        store.updateTask(approval.taskId, { state: 'done', outcome: 'approval_expired' }, now);
      }
      if (verdict.reason.startsWith('already_') || verdict.reason === 'expired') await this.#syncCard(store.getApproval(approval.id) ?? approval);
      return;
    }
    if (isPaused(store)) {
      store.audit('card.rejected', approval.taskId, { reason: 'paused' }, now);
      return;
    }
    const task = store.getTask(approval.taskId);
    if (task === null) return;

    switch (verdict.verb) {
      case 'approve': {
        const payload = approval.payload as ReplyPayload | null;
        const valid = payload !== null && replyHash({
          taskId: task.id,
          conversationId: task.conversationId,
          draft: payload.draft,
          replyToMessageId: payload.replyToMessageId,
        }) === approval.hash;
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
      case 'reject':
      case 'cancel': {
        if (!store.resolveApproval(approval.id, 'rejected', now)) return;
        store.updateTask(task.id, { state: 'done', outcome: 'owner_rejected' }, now);
        store.audit('approval.rejected', task.id, { kind: approval.kind }, now);
        await this.#syncCard(store.getApproval(approval.id) ?? approval);
        return;
      }
      case 'answer': {
        const payload = approval.payload as ClarifyPayload | null;
        if (payload === null || verdict.answer === null) return;
        if (clarifyHash({ taskId: task.id, question: payload.question }) !== approval.hash) {
          store.audit('card.rejected', task.id, { reason: 'payload_mismatch' }, now);
          return;
        }
        if (!store.resolveApproval(approval.id, 'approved', now)) return;
        store.updateTask(task.id, {
          state: 'open',
          clarifyRounds: task.clarifyRounds + 1,
          ownerNotes: [...task.ownerNotes, { question: payload.question, answer: verdict.answer }],
        }, now);
        store.audit('clarify.answered', task.id, { answer: verdict.answer }, now);
        await this.#syncCard(store.getApproval(approval.id) ?? approval);
        this.#runner.request(task.conversationId);
        return;
      }
    }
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
        await this.#requestApproval(task, 'reply', replyHash({
          taskId: task.id,
          conversationId: task.conversationId,
          draft: payload.draft,
          replyToMessageId: payload.replyToMessageId,
        }), payload, this.#labelFor(task, requests));
        return '主人已介入，转为审批';
      }
    }
    const outboxId = this.#d.newId();
    store.insertOutbox({
      id: outboxId,
      taskId: task.id,
      approvalId: approval?.id ?? null,
      conversationId: task.conversationId,
      idempotencyKey: outboxId,
      createdAt: this.#d.now(),
    });
    try {
      const sent = await channel.reply({
        conversationId: task.conversationId,
        text: payload.draft,
        ...(payload.replyToMessageId === null ? {} : { replyToMessageId: payload.replyToMessageId }),
        idempotencyKey: outboxId,
        signal: this.#abort.signal,
      });
      const now = this.#d.now();
      store.finishOutbox(outboxId, 'sent', sent.messageId, now);
      store.updateTask(task.id, { state: 'done', outcome: 'replied' }, now);
      store.audit('reply.sent', task.id, { approved: approval !== null, length: [...payload.draft].length }, now);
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
          ? `回复未能发送（${this.#label(task.conversationId)}），请亲自处理。`
          : `无法确认回复是否已送达（${this.#label(task.conversationId)}）。请到会话中确认，Jarvis 不会自动重发。` },
      ], 'danger');
      return rejected ? '发送失败' : '结果不明，请到会话确认';
    }
  }

  // -- cards & notices -------------------------------------------------------

  #label(conversationId: string): string {
    return this.#d.config.conversations.get(conversationId)?.name ?? '未知会话';
  }

  #labelFor(task: TaskRecord, requests: readonly Message[]): ConversationLabel {
    const names = [...new Set(requests.map((message) => message.senderName ?? '未知成员'))];
    return {
      name: this.#label(task.conversationId),
      requester: names.length === 0 ? '对方' : names.slice(0, 3).join('、'),
      requestPreview: preview(requests),
    };
  }

  async #syncCard(approval: ApprovalRecord, detail?: string): Promise<void> {
    const { store } = this.#d;
    if (approval.status === 'pending' || approval.cardMessageId === null) return;
    const task = store.getTask(approval.taskId);
    const label = task === null
      ? { name: '未知会话', requester: '对方', requestPreview: '（已过保留期）' }
      : this.#labelFor(task, store.taskMessages(task.id));
    const original: OwnerCard = approval.payload === null
      ? buildNoticeCard(label.name, [{ text: '（内容已过保留期）' }])
      : approval.kind === 'reply'
        ? buildReplyApprovalCard(approval, approval.payload as ReplyPayload, label)
        : buildClarifyCard(approval, approval.payload as ClarifyPayload, label);
    try {
      await this.#d.channel.updateOwnerCard({
        messageId: approval.cardMessageId,
        card: buildResolvedCard(original, approval.status as Exclude<ApprovalStatus, 'pending'>, detail),
        signal: this.#abort.signal,
      });
      store.markApprovalSynced(approval.id);
    } catch (error) {
      this.#d.log.warn('approval.card_update_failed', { approvalId: approval.id, error: String(error) });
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
}
