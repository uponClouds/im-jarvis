import { createHash } from 'node:crypto';

import { appendAudit } from '../../core/src/audit/index.js';
import { formatMentionText } from '../../core/src/ingest/display.js';
import type { IngestBatch } from '../../core/src/ingest/index.js';
import { clarificationHash, clarificationSnapshot, expireOwnerClarifications, type OwnerClarificationIssuer } from '../../core/src/orchestrator/clarification.js';
import type { SqliteDatabase } from '../../core/src/store/index.js';
import { sanitizeDisplay, type ApprovalTransport } from './index.js';

interface QuestionRow {
  id: string; task_id: string; nonce: string; card_msg_id: string | null;
  request_json: string; question: string; request_hash: string; answer: string | null;
  state: string; expires_at: number; retention_until: number;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function buildOwnerClarificationCard(input: {
  question: string; requestSummary: string; nonce: string; state: string;
}) {
  const pending = input.state === 'pending';
  const status = pending ? '等待你补充' : input.state === 'answered' || input.state === 'consumed'
    ? '已收到补充 · 将重新拟稿并等待审批' : input.state === 'expired' ? '已过期'
      : input.state === 'uncertain' ? '结果不明 · 请人工核实' : '已取消';
  return {
    schema: '2.0', config: { update_multi: true, width_mode: 'default', enable_forward: false },
    header: { title: { tag: 'plain_text', content: '需要你补充信息' },
      subtitle: { tag: 'plain_text', content: status }, template: 'blue',
      icon: { tag: 'standard_icon', token: 'file-form_colorful' } },
    body: { direction: 'vertical', padding: '12px 12px 20px 12px', vertical_spacing: '12px', elements: [
      { tag: 'column_set', flex_mode: 'none', columns: [{ tag: 'column', width: 'weighted', weight: 1,
        background_style: 'grey-50', padding: '12px', elements: [
          { tag: 'markdown', content: '**对方的原始请求**' },
          { tag: 'markdown', content: sanitizeDisplay(input.requestSummary) },
        ] }] },
      { tag: 'markdown', content: `**请你确认**\n${sanitizeDisplay(input.question)}` },
      { tag: 'form', name: 'owner_info_form', elements: [
        { tag: 'input', name: 'owner_answer', required: true, input_type: 'multiline_text',
          max_length: 1_000, rows: 3, width: 'fill', disabled: !pending,
          placeholder: { tag: 'plain_text', content: '补充实际情况及哪些内容可以对外回复' } },
        { tag: 'button', name: `owner_info_submit_${input.nonce}`, form_action_type: 'submit',
          text: { tag: 'plain_text', content: '补充并继续' }, type: 'primary_filled', width: 'fill', disabled: !pending },
      ] },
      { tag: 'button', name: `owner_info_cancel_${input.nonce}`, text: { tag: 'plain_text', content: '取消这次回复' },
        type: 'default', disabled: !pending, behaviors: [{ type: 'callback', value: { kind: 'cancel_owner_info' } }] },
      { tag: 'markdown', content: '<font color="grey">仅向你私下询问。提交补充不会发送给对方；重新生成的回复仍需你审批。</font>' },
    ] },
  };
}

export class OwnerClarificationHub implements OwnerClarificationIssuer {
  constructor(private readonly options: {
    database: SqliteDatabase; transport: ApprovalTransport; ownerOpenId: string;
    now: () => number; createNonce: () => string;
  }) {}

  private enabled(): boolean {
    const row = this.options.database.prepare<[], { value: string }>(
      "SELECT value FROM settings WHERE key = 'kill_switch'",
    ).get();
    return row?.value !== 'on' && row?.value !== 'enabled';
  }

  async issue(input: Parameters<OwnerClarificationIssuer['issue']>[0]): Promise<void> {
    const now = this.options.now();
    const task = this.options.database.prepare<[string], {
      state: string; mode: string; risk_level: string; conv_id: string; request_ids_json: string;
    }>(
      'SELECT state,mode,risk_level,conv_id,request_ids_json FROM tasks WHERE id = ?',
    ).get(input.taskId);
    let requestIds: unknown;
    try { requestIds = JSON.parse(task?.request_ids_json ?? 'null') as unknown; } catch { requestIds = null; }
    const unresolved = this.options.database.prepare<[string], { count: number }>(`SELECT COUNT(*) AS count
      FROM owner_clarifications WHERE task_id = ? AND state IN ('sending','pending','answered','uncertain')`).get(input.taskId)!.count;
    if (!this.enabled() || task?.state !== 'NEEDS_INFO' || task.mode === 'shadow' ||
      !['L0', 'L1', 'L2', 'L3'].includes(task.risk_level) || !Array.isArray(requestIds) ||
      input.batch.messages.some((message) => message.conversationId !== task.conv_id || !requestIds.includes(message.messageId)) ||
      unresolved > 0 ||
      !input.question.trim() || input.question.length > 1_000 || input.batch.messages.length === 0 ||
      !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now ||
      !Number.isSafeInteger(input.retentionUntil) || input.retentionUntil < input.expiresAt) {
      throw new Error('owner clarification is not allowed');
    }
    const nonce = this.options.createNonce();
    if (!/^[A-Za-z0-9_-]{1,100}$/u.test(nonce)) throw new Error('invalid clarification nonce');
    const snapshot = clarificationSnapshot(input.batch);
    this.options.database.prepare(`INSERT INTO owner_clarifications
      (id,task_id,nonce,request_json,question,request_hash,state,created_at,expires_at,retention_until)
      VALUES (?,?,?,?,?,?,'sending',?,?,?)`).run(input.clarificationId, input.taskId, nonce,
      JSON.stringify(snapshot), input.question, clarificationHash(input.taskId, snapshot, input.question),
      now, input.expiresAt, input.retentionUntil);
    let messageId: string;
    try {
      ({ messageId } = await this.options.transport.sendCard({ userId: this.options.ownerOpenId,
        card: this.card({ ...input, nonce, request_json: JSON.stringify(snapshot), state: 'pending' }),
        idempotencyKey: `owner-info-${createHash('sha256').update(input.clarificationId).digest('hex').slice(0, 32)}`,
        signal: input.signal }));
      if (!messageId) throw new Error('missing card identifier');
    } catch {
      this.options.database.prepare("UPDATE owner_clarifications SET state = 'uncertain' WHERE id = ? AND state = 'sending'")
        .run(input.clarificationId);
      appendAudit(this.options.database, { kind: 'owner_info.delivery_uncertain', refId: input.taskId,
        payload: { outcome: 'uncertain_no_replay' } }, this.options.now());
      throw new Error('private clarification delivery could not be confirmed');
    }
    const current = this.options.database.prepare<[string], { state: string }>('SELECT state FROM tasks WHERE id = ?').get(input.taskId);
    this.options.database.prepare(`UPDATE owner_clarifications SET card_msg_id = ?, state = ?
      WHERE id = ? AND state = 'sending'`).run(messageId,
      this.enabled() && current?.state === 'NEEDS_INFO' ? 'pending' : 'cancelled', input.clarificationId);
    appendAudit(this.options.database, { kind: 'owner_info.requested', refId: input.taskId,
      payload: { questionLength: input.question.length } }, this.options.now());
  }

  private card(row: { question: string; nonce: string; request_json: string; state: string }) {
    const batch = JSON.parse(row.request_json) as IngestBatch;
    return buildOwnerClarificationCard({ ...row, requestSummary: (batch.messages ?? [])
      .map((message) => formatMentionText(message.text, message.mentions)).join('\n').slice(0, 4_000) });
  }

  // Returns false only for events belonging to another workflow, such as reply approval.
  async handleLine(line: string, signal: AbortSignal): Promise<boolean> {
    let event: unknown;
    try { event = JSON.parse(line) as unknown; } catch { return false; }
    if (!record(event) || typeof event.action_name !== 'string' || !event.action_name.startsWith('owner_info_')) return false;
    const match = /^owner_info_(submit|cancel)_([A-Za-z0-9_-]{1,100})$/u.exec(event.action_name);
    if (match === null || event.operator_id !== this.options.ownerOpenId || event.action_tag !== 'button') return true;
    const row = this.options.database.prepare<[string], QuestionRow>('SELECT * FROM owner_clarifications WHERE nonce = ?').get(match[2]!);
    if (row === undefined || row.card_msg_id === null || event.message_id !== row.card_msg_id) return true;
    if (row.state !== 'pending') { await this.refresh(row, event.token, signal); return true; }
    const task = this.options.database.prepare<[string], { state: string; mode: string }>('SELECT state,mode FROM tasks WHERE id = ?').get(row.task_id);
    if (!this.enabled() || task?.state !== 'NEEDS_INFO' || task.mode === 'shadow') {
      this.options.database.prepare("UPDATE owner_clarifications SET state = 'cancelled' WHERE id = ? AND state = 'pending'").run(row.id);
      await this.refresh({ ...row, state: 'cancelled' }, event.token, signal); return true;
    }
    if (row.expires_at <= this.options.now() || row.retention_until <= this.options.now()) {
      this.expireDue(); await this.refresh({ ...row, state: 'expired' }, event.token, signal); return true;
    }
    let answer: string | null = null;
    if (match[1] === 'submit') {
      try {
        const form: unknown = typeof event.form_value === 'string' ? JSON.parse(event.form_value) as unknown : event.form_value;
        if (!record(form) || typeof form.owner_answer !== 'string' || !form.owner_answer.trim() || form.owner_answer.length > 1_000) return true;
        answer = form.owner_answer.trim();
      } catch { return true; }
    }
    let snapshot: IngestBatch;
    try { snapshot = JSON.parse(row.request_json) as IngestBatch; } catch { return true; }
    if (clarificationHash(row.task_id, snapshot, row.question) !== row.request_hash) return true;
    const next = match[1] === 'submit' ? 'answered' : 'cancelled';
    this.options.database.transaction(() => {
      const changed = this.options.database.prepare(`UPDATE owner_clarifications
        SET state = ?, answer = ?, answered_at = ? WHERE id = ? AND state = 'pending'`)
        .run(next, answer, this.options.now(), row.id);
      if (changed.changes !== 1) return;
      if (next === 'cancelled') this.cancelTask(row.task_id);
      appendAudit(this.options.database, { kind: `owner_info.${next}`, refId: row.task_id,
        payload: { answerLength: answer?.length ?? 0 } }, this.options.now());
    }).immediate();
    await this.refresh({ ...row, state: next }, event.token, signal);
    return true;
  }

  private async refresh(row: QuestionRow, token: unknown, signal: AbortSignal): Promise<void> {
    if (typeof token !== 'string' || !token) return;
    try { await this.options.transport.updateCard({ token, card: this.card(row), signal }); }
    catch {
      appendAudit(this.options.database, { kind: 'owner_info.card_refresh_failed', refId: row.task_id,
        payload: { outcome: 'ledger_unchanged' } }, this.options.now());
    }
  }

  private cancelTask(taskId: string): void {
    const changed = this.options.database.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ? AND state = 'NEEDS_INFO'").run(taskId);
    if (changed.changes === 1) appendAudit(this.options.database, { kind: 'task.transition', refId: taskId,
      payload: { from: 'NEEDS_INFO', to: 'CANCELLED', event: 'cancel' } }, this.options.now());
  }

  expireDue(): void {
    expireOwnerClarifications(this.options.database, this.options.now());
  }
}
