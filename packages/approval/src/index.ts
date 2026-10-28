import { createHash } from 'node:crypto';

import { appendAudit } from '../../core/src/audit/index.js';
import { canonical } from '../../core/src/canonical.js';
import type { SqliteDatabase } from '../../core/src/store/index.js';

export type ApprovalRisk = 'L2' | 'L3';
export type ReplyApprovalRisk = 'L0' | 'L1' | 'L2' | 'L3';
export type ApprovalAction = 'approve' | 'reject';

export interface ApprovalCardValue {
  action: ApprovalAction;
  approvalId: string;
  taskId: string;
  planHash: string;
  nonce: string;
  confirmation: 1 | 2;
  reason?: string;
}

export interface ApprovalCardInput {
  title: string;
  requestSummary: string;
  operations: readonly string[];
  impact: string;
  rollback: string;
  riskLevel: ApprovalRisk;
  planHash: string;
  callbackValue: ApprovalCardValue;
}

export interface ApprovalTransport {
  sendCard(input: ({ chatId: string; userId?: never } | {
    userId: string;
    chatId?: never;
  }) & {
    card: unknown;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ messageId: string }>;
  updateCard(input: {
    token: string;
    card: unknown;
    signal: AbortSignal;
  }): Promise<void>;
}

export interface ApprovalCallbackEvent {
  eventId: string;
  operatorId: string;
  messageId: string;
  actionTag: string;
  token?: string;
  value: ApprovalCardValue;
}

export type ApprovalDecision =
  | { status: 'approved'; grantId: string }
  | { status: 'confirmation_required'; nonce: string }
  | { status: 'rejected_by_owner' }
  | { status: 'expired' }
  | { status: 'duplicate' }
  | { status: 'rejected' };

interface ApprovalRow {
  id: string;
  task_id: string;
  plan_hash: string | null;
  state: string;
  card_msg_id: string | null;
  nonce: string;
  reason: string | null;
  expires_at: number | null;
  risk_level: ApprovalRisk | null;
  confirmation_count: number;
  grant_id: string | null;
  grant_expires_at: number | null;
}

interface TaskRow {
  state: string;
  mode?: string;
  plan_hash: string | null;
  risk_level: 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | null;
}

interface ReplyApprovalRow extends ApprovalRow {
  reply_id: string | null;
}

interface ReplyRow {
  id: string;
  task_id: string;
  draft: string | null;
  state: string;
}

const planHashPattern = /^[a-f0-9]{64}$/u;
const riskOrder = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;

function safeTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function safeIdentifier(value: string, label: string): string {
  if (value.length === 0 || value.length > 512 || /[\0\r\n]/u.test(value)) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function stripControls(value: string): string {
  return [...value]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 32 || code === 9 || code === 10 || code === 13;
    })
    .join('');
}

const cardEscapes: Readonly<Record<string, string>> = Object.freeze({
  '&': '&amp;',
  '<': '&#60;',
  '>': '&#62;',
  '*': '&#42;',
  '~': '&#126;',
  '[': '&#91;',
  ']': '&#93;',
  '(': '&#40;',
  ')': '&#41;',
  '#': '&#35;',
  ':': '&#58;',
  _: '&#95;',
});

function sanitizeDisplay(value: string): string {
  return [...stripControls(value)]
    .filter((character) => character.codePointAt(0) !== 127)
    .map((character) => cardEscapes[character] ?? character)
    .join('')
    .slice(0, 4_000);
}

function button(
  text: string,
  type: 'primary_filled' | 'danger',
  value: ApprovalCardValue,
) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    width: 'fill',
    behaviors: [{ type: 'callback', value }],
  };
}

export function buildApprovalCard(input: ApprovalCardInput) {
  const operationText = input.operations
    .slice(0, 20)
    .map((operation, index) => `${index + 1}. ${sanitizeDisplay(operation)}`)
    .join('\n');
  const approve = { ...input.callbackValue, action: 'approve' as const };
  const reject = { ...input.callbackValue, action: 'reject' as const };
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      style: {
        text_size: {
          caption: {
            default: 'notation',
            pc: 'notation',
            mobile: 'notation',
          },
        },
      },
    },
    header: {
      title: { tag: 'plain_text', content: sanitizeDisplay(input.title) },
      template: input.riskLevel === 'L3' ? 'red' : 'orange',
      icon: { tag: 'standard_icon', token: 'approval_colorful' },
      text_tag_list: [
        {
          tag: 'text_tag',
          text: { tag: 'plain_text', content: input.riskLevel },
          color: input.riskLevel === 'L3' ? 'red' : 'orange',
        },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: '12px',
      elements: [
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              background_style: 'grey-50',
              padding: '12px 12px 12px 12px',
              vertical_spacing: '4px',
              elements: [
                { tag: 'markdown', content: '**Untrusted request data**' },
                {
                  tag: 'markdown',
                  content: sanitizeDisplay(input.requestSummary),
                },
              ],
            },
          ],
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              background_style: input.riskLevel === 'L3' ? 'red-50' : 'orange-50',
              padding: '12px 12px 12px 12px',
              vertical_spacing: '4px',
              elements: [
                { tag: 'markdown', content: `**Operations**\n${operationText}` },
                {
                  tag: 'markdown',
                  content: `**Impact**\n${sanitizeDisplay(input.impact)}`,
                },
                {
                  tag: 'markdown',
                  content: `**Rollback**\n${sanitizeDisplay(input.rollback)}`,
                },
                {
                  tag: 'markdown',
                  content: `<font color='grey'>Plan hash ${sanitizeDisplay(input.planHash)}</font>`,
                  text_size: 'caption',
                },
              ],
            },
          ],
        },
        {
          tag: 'column_set',
          flex_mode: 'bisect',
          columns: [
            { tag: 'column', elements: [button('Approve', 'primary_filled', approve)] },
            { tag: 'column', elements: [button('Reject', 'danger', reject)] },
          ],
        },
      ],
    },
  } as const;
}

export function replyApprovalHash(input: {
  taskId: string;
  replyId: string;
  taskPlanHash: string | null;
  draft: string;
}): string {
  return createHash('sha256')
    .update(canonical({
      draft: input.draft,
      reply_id: input.replyId,
      task_id: input.taskId,
      task_plan_hash: input.taskPlanHash,
    }), 'utf8')
    .digest('hex');
}

export type ReplyCardStatus = 'pending' | 'sent' | 'discarded' | 'expired' | 'uncertain' | 'failed' | 'loop_paused';

const replyCardLabels: Record<ReplyCardStatus, string> = {
  pending: 'pending', sent: '已发送', discarded: '已放弃', expired: '已过期',
  uncertain: '需人工核实 · 请勿重发', failed: '未发送 · 处理失败', loop_paused: '未发送 · 防循环暂停',
};

export function buildReplyApprovalCard(input: {
  requestSummary: string;
  draft: string;
  riskLevel: ReplyApprovalRisk;
  planHash: string;
  callbackValue: ApprovalCardValue;
  status?: ReplyCardStatus;
}) {
  const status = input.status ?? 'pending';
  const disabled = status === 'pending' ? {} : {
    disabled: true,
    disabled_tips: { tag: 'plain_text', content: '此审批已处理' },
  };
  const approve = { ...input.callbackValue, action: 'approve' as const };
  const reject = { ...input.callbackValue, action: 'reject' as const };
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      style: {
        text_size: {
          caption: {
            default: 'notation',
            pc: 'notation',
            mobile: 'notation',
          },
        },
      },
    },
    header: {
      title: { tag: 'plain_text', content: 'Reply approval' },
      subtitle: { tag: 'plain_text', content: `Gentle's Bot · ${replyCardLabels[status]}` },
      template: status === 'pending' ? 'blue' : status === 'sent' ? 'green' :
        status === 'discarded' || status === 'expired' ? 'grey' : 'orange',
      icon: { tag: 'standard_icon', token: 'approval_colorful' },
      text_tag_list: [{
        tag: 'text_tag',
        text: { tag: 'plain_text', content: input.riskLevel },
        color: input.riskLevel === 'L3' ? 'red' : 'blue',
      }],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: '12px',
      elements: [
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [{
            tag: 'column',
            width: 'weighted',
            weight: 1,
            background_style: 'grey-50',
            padding: '12px 12px 12px 12px',
            vertical_spacing: '4px',
            elements: [
              { tag: 'markdown', content: '**Untrusted request summary**' },
              { tag: 'markdown', content: sanitizeDisplay(input.requestSummary) },
            ],
          }],
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [{
            tag: 'column',
            width: 'weighted',
            weight: 1,
            background_style: 'blue-50',
            padding: '12px 12px 12px 12px',
            vertical_spacing: '4px',
            elements: [
              { tag: 'markdown', content: '**Proposed reply**' },
              { tag: 'markdown', content: sanitizeDisplay(input.draft) },
              {
                tag: 'markdown',
                content: `<font color='grey'>Approval hash ${sanitizeDisplay(input.planHash)}</font>`,
                text_size: 'caption',
              },
            ],
          }],
        },
        {
          tag: 'column_set',
          flex_mode: 'bisect',
          columns: [
            { tag: 'column', elements: [{ ...button('Send reply', 'primary_filled', approve), ...disabled }] },
            { tag: 'column', elements: [{ ...button('Discard', 'danger', reject), ...disabled }] },
          ],
        },
      ],
    },
  } as const;
}

function confirmationCard(value: ApprovalCardValue) {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      title: { tag: 'plain_text', content: 'Confirm L3 approval' },
      template: 'red',
      icon: { tag: 'standard_icon', token: 'approval_colorful' },
    },
    body: {
      direction: 'vertical',
      elements: [
        {
          tag: 'markdown',
          content: '**A second explicit confirmation is required.**',
        },
        button('Confirm approval', 'primary_filled', value),
      ],
    },
  } as const;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMessageId(stdout: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('Lark approval transport failed');
  }
  if (
    !isRecord(parsed) ||
    parsed.ok !== true ||
    !isRecord(parsed.data) ||
    typeof parsed.data.message_id !== 'string' ||
    parsed.data.message_id.length === 0
  ) {
    throw new Error('Lark approval transport failed');
  }
  return parsed.data.message_id;
}

function approvalCardValue(value: unknown): ApprovalCardValue {
  if (!isRecord(value)) throw new Error('Lark approval callback is invalid');
  const allowed = new Set([
    'action',
    'approvalId',
    'taskId',
    'planHash',
    'nonce',
    'confirmation',
    'reason',
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error('Lark approval callback is invalid');
  }
  if (
    (value.action !== 'approve' && value.action !== 'reject') ||
    typeof value.approvalId !== 'string' ||
    typeof value.taskId !== 'string' ||
    typeof value.planHash !== 'string' ||
    typeof value.nonce !== 'string' ||
    (value.confirmation !== 1 && value.confirmation !== 2) ||
    (value.reason !== undefined && typeof value.reason !== 'string')
  ) {
    throw new Error('Lark approval callback is invalid');
  }
  return {
    action: value.action,
    approvalId: value.approvalId,
    taskId: value.taskId,
    planHash: value.planHash,
    nonce: value.nonce,
    confirmation: value.confirmation,
    ...(value.reason === undefined ? {} : { reason: value.reason }),
  };
}

export function parseLarkApprovalCallback(line: string): ApprovalCallbackEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new Error('Lark approval callback is invalid');
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.event_id !== 'string' ||
    typeof parsed.operator_id !== 'string' ||
    typeof parsed.message_id !== 'string' ||
    typeof parsed.action_tag !== 'string' ||
    typeof parsed.action_value !== 'string' ||
    (parsed.token !== undefined && typeof parsed.token !== 'string')
  ) {
    throw new Error('Lark approval callback is invalid');
  }
  let rawValue: unknown;
  try {
    rawValue = JSON.parse(parsed.action_value) as unknown;
  } catch {
    throw new Error('Lark approval callback is invalid');
  }
  return {
    eventId: parsed.event_id,
    operatorId: parsed.operator_id,
    messageId: parsed.message_id,
    actionTag: parsed.action_tag,
    ...(parsed.token === undefined ? {} : { token: parsed.token }),
    value: approvalCardValue(rawValue),
  };
}

export function buildLarkApprovalEventArgs(profile?: string): string[] {
  const args = [
    'event',
    'consume',
    'card.action.trigger',
    '--as',
    'bot',
    '--jq',
    '{event_id,operator_id,message_id,action_tag,action_value,token}',
  ];
  if (profile !== undefined) args.push('--profile', profile);
  return args;
}

export function createLarkApprovalTransport(
  transport: {
    execute(args: readonly string[], signal: AbortSignal): Promise<string>;
  },
  profile?: string,
): ApprovalTransport {
  return {
    async sendCard(input) {
      const target = input.chatId !== undefined
        ? ['--chat-id', safeIdentifier(input.chatId, 'chat ID')]
        : ['--user-id', safeIdentifier(input.userId, 'user ID')];
      const args = [
        'im',
        '+messages-send',
        '--as',
        'bot',
        ...target,
        '--msg-type',
        'interactive',
        '--content',
        JSON.stringify(input.card),
        '--idempotency-key',
        safeIdentifier(input.idempotencyKey, 'idempotency key'),
        '--format',
        'json',
      ];
      if (profile !== undefined) args.push('--profile', profile);
      const stdout = await transport.execute(args, input.signal);
      return { messageId: parseMessageId(stdout) };
    },
    async updateCard(input) {
      const args = [
        'api',
        'POST',
        '/open-apis/interactive/v1/card/update',
        '--as',
        'bot',
        '--data',
        JSON.stringify({
          token: safeIdentifier(input.token, 'card update token'),
          card: input.card,
        }),
        '--format',
        'json',
      ];
      if (profile !== undefined) args.push('--profile', profile);
      await transport.execute(args, input.signal);
    },
  };
}

export class ApprovalHub {
  constructor(
    private readonly options: {
      database: SqliteDatabase;
      ownerOpenId: string;
      transport: ApprovalTransport;
      now: () => number;
      policyVersion: string;
      createNonce: () => string;
      createGrantId: () => string;
    },
  ) {
    safeIdentifier(options.ownerOpenId, 'owner ID');
    safeIdentifier(options.policyVersion, 'policy version');
  }

  async issueAction(input: {
    approvalId: string;
    taskId: string;
    planHash: string;
    ownerChatId: string;
    riskLevel: ApprovalRisk;
    expiresAt: number;
    grantExpiresAt: number;
    requestSummary: string;
    operations: readonly string[];
    impact: string;
    rollback: string;
    signal?: AbortSignal;
  }): Promise<{
    approvalId: string;
    cardMessageId: string;
    callbackValue: ApprovalCardValue;
  }> {
    const now = safeTimestamp(this.options.now(), 'approval timestamp');
    safeTimestamp(input.expiresAt, 'approval expiry');
    safeTimestamp(input.grantExpiresAt, 'grant expiry');
    if (input.expiresAt <= now || input.grantExpiresAt <= now) {
      throw new Error('approval expiry must be in the future');
    }
    if (!planHashPattern.test(input.planHash)) {
      throw new Error('approval plan hash is invalid');
    }
    const task = this.task(input.taskId);
    if (task?.state !== 'RISK_REVIEWED' || task.plan_hash !== input.planHash) {
      throw new Error('approval task binding is invalid');
    }
    const intentRisks = this.options.database
      .prepare<[string], { level: (typeof riskOrder)[number] }>(
        'SELECT level FROM intents WHERE task_id = ?',
      )
      .all(input.taskId)
      .map((row) => row.level);
    const requiredRisk = [task.risk_level ?? 'L4', ...intentRisks].reduce(
      (highest, level) =>
        riskOrder.indexOf(level) > riskOrder.indexOf(highest) ? level : highest,
      'L0' as (typeof riskOrder)[number],
    );
    if (
      requiredRisk === 'L4' ||
      riskOrder.indexOf(input.riskLevel) < riskOrder.indexOf(requiredRisk)
    ) {
      throw new Error('approval risk binding is invalid');
    }
    const nonce = safeIdentifier(this.options.createNonce(), 'approval nonce');
    const grantId = safeIdentifier(this.options.createGrantId(), 'grant ID');
    const callbackValue: ApprovalCardValue = {
      action: 'approve',
      approvalId: input.approvalId,
      taskId: input.taskId,
      planHash: input.planHash,
      nonce,
      confirmation: 1,
    };
    const card = buildApprovalCard({
      title: 'Action approval',
      requestSummary: input.requestSummary,
      operations: input.operations,
      impact: input.impact,
      rollback: input.rollback,
      riskLevel: input.riskLevel,
      planHash: input.planHash,
      callbackValue,
    });
    const prepare = this.options.database.transaction(() => {
      this.options.database.prepare(
        `INSERT INTO approvals
          (id, task_id, kind, plan_hash, state, nonce, policy_version,
           expires_at, risk_level, confirmation_count, grant_id,
           grant_expires_at)
         VALUES (?, ?, 'action', ?, 'pending', ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        input.approvalId,
        input.taskId,
        input.planHash,
        nonce,
        this.options.policyVersion,
        input.expiresAt,
        input.riskLevel,
        grantId,
        input.grantExpiresAt,
      );
      const changed = this.options.database.prepare(
        `UPDATE tasks SET state = 'AWAITING_ACTION_APPROVAL'
         WHERE id = ? AND state = 'RISK_REVIEWED' AND plan_hash = ?`,
      ).run(input.taskId, input.planHash);
      if (changed.changes !== 1) throw new Error('approval task changed concurrently');
    });
    prepare.immediate();
    appendAudit(
      this.options.database,
      {
        kind: 'approval.requested',
        refId: input.taskId,
        payload: { approvalId: input.approvalId, riskLevel: input.riskLevel },
      },
      now,
    );

    let messageId: string;
    try {
      ({ messageId } = await this.options.transport.sendCard({
        chatId: input.ownerChatId,
        card,
        idempotencyKey: `approval-${input.approvalId}`,
        signal: input.signal ?? new AbortController().signal,
      }));
    } catch {
      this.options.database.prepare(
        `UPDATE approvals SET state = 'cancelled', decided_at = ? WHERE id = ?`,
      ).run(now, input.approvalId);
      this.options.database.prepare(
        `UPDATE tasks SET state = 'FAILED'
         WHERE id = ? AND state = 'AWAITING_ACTION_APPROVAL'`,
      ).run(input.taskId);
      appendAudit(
        this.options.database,
        {
          kind: 'approval.delivery_failed',
          refId: input.taskId,
          payload: { approvalId: input.approvalId },
        },
        now,
      );
      throw new Error('approval card delivery failed');
    }
    const bound = this.options.database.prepare(
      `UPDATE approvals SET card_msg_id = ?
       WHERE id = ? AND state = 'pending' AND card_msg_id IS NULL`,
    ).run(messageId, input.approvalId);
    if (bound.changes !== 1) throw new Error('approval card binding failed');
    return { approvalId: input.approvalId, cardMessageId: messageId, callbackValue };
  }

  handleCardCallback(event: ApprovalCallbackEvent): ApprovalDecision {
    return this.consume(event, event.messageId);
  }

  handleQuotedReply(input: {
    eventId: string;
    operatorId: string;
    quotedMessageId: string;
    taskId: string;
    planHash: string;
    text: string;
  }): ApprovalDecision {
    const row = this.options.database
      .prepare<[string, string], ApprovalRow>(
        `SELECT id, task_id, plan_hash, state, card_msg_id, nonce, reason,
                expires_at, risk_level, confirmation_count, grant_id,
                grant_expires_at
         FROM approvals
         WHERE task_id = ? AND card_msg_id = ? AND kind = 'action'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(input.taskId, input.quotedMessageId);
    if (row === undefined) return { status: 'rejected' };
    const normalized = input.text.trim();
    let action: ApprovalAction;
    let reason: string | undefined;
    let confirmation: 1 | 2 = 1;
    if (/^(?:reject|拒绝)$/iu.test(normalized)) {
      action = 'reject';
    } else if (/^(?:approve|同意)$/iu.test(normalized)) {
      action = 'approve';
    } else if (/^(?:approve|同意)[:：]\s*.+$/iu.test(normalized)) {
      action = 'approve';
      reason = normalized.replace(/^(?:approve|同意)[:：]\s*/iu, '');
    } else if (/^(?:confirm approve|确认同意)$/iu.test(normalized)) {
      action = 'approve';
      confirmation = 2;
    } else {
      return { status: 'rejected' };
    }
    return this.consume(
      {
        eventId: input.eventId,
        operatorId: input.operatorId,
        messageId: input.quotedMessageId,
        actionTag: 'quoted_reply',
        value: {
          action,
          approvalId: row.id,
          taskId: input.taskId,
          planHash: input.planHash,
          nonce: row.nonce,
          confirmation,
          ...(reason === undefined ? {} : { reason }),
        },
      },
      input.quotedMessageId,
    );
  }

  expireDue(): number {
    const now = safeTimestamp(this.options.now(), 'approval timestamp');
    const rows = this.options.database
      .prepare<[number], { id: string; task_id: string }>(
        `SELECT id, task_id FROM approvals
         WHERE state = 'pending' AND expires_at <= ?`,
      )
      .all(now);
    const expire = this.options.database.transaction(() => {
      for (const row of rows) {
        this.options.database.prepare(
          `UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ?`,
        ).run(now, row.id);
        this.options.database.prepare(
          `UPDATE tasks SET state = 'EXPIRED'
           WHERE id = ? AND state = 'AWAITING_ACTION_APPROVAL'`,
        ).run(row.task_id);
      }
    });
    expire.immediate();
    for (const row of rows) {
      appendAudit(
        this.options.database,
        {
          kind: 'approval.expired',
          refId: row.task_id,
          payload: { approvalId: row.id },
        },
        now,
      );
    }
    return rows.length;
  }

  private consume(
    event: ApprovalCallbackEvent,
    boundMessageId: string,
  ): ApprovalDecision {
    const now = safeTimestamp(this.options.now(), 'approval timestamp');
    const alreadySeen = this.options.database.prepare(
      'SELECT event_id FROM approval_events WHERE event_id = ?',
    ).get(event.eventId);
    if (alreadySeen !== undefined) return { status: 'duplicate' };
    const row = this.approval(event.value.approvalId);
    if (row === undefined) return { status: 'rejected' };
    if (row.state !== 'pending') return { status: 'duplicate' };
    const task = this.task(row.task_id);
    if (
      (event.value.action !== 'approve' && event.value.action !== 'reject') ||
      (event.value.confirmation !== 1 && event.value.confirmation !== 2) ||
      event.operatorId !== this.options.ownerOpenId ||
      event.messageId !== boundMessageId ||
      row.card_msg_id !== boundMessageId ||
      (event.actionTag !== 'button' && event.actionTag !== 'quoted_reply') ||
      event.value.taskId !== row.task_id ||
      event.value.planHash !== row.plan_hash ||
      event.value.nonce !== row.nonce ||
      task?.plan_hash !== row.plan_hash ||
      task.state !== 'AWAITING_ACTION_APPROVAL'
    ) {
      return { status: 'rejected' };
    }
    if (row.expires_at === null || row.expires_at <= now) {
      this.expireOne(row, now);
      return { status: 'expired' };
    }
    if (row.grant_expires_at === null || row.grant_expires_at <= now) {
      this.expireOne(row, now);
      return { status: 'expired' };
    }
    if (event.value.action === 'reject') {
      const reject = this.options.database.transaction(() => {
        this.recordEvent(event.eventId, row.id, now);
        const approvalChanged = this.options.database.prepare(
          `UPDATE approvals SET state = 'rejected', decided_at = ?
           WHERE id = ? AND state = 'pending' AND nonce = ?
             AND card_msg_id = ? AND plan_hash = ?`,
        ).run(now, row.id, row.nonce, row.card_msg_id, row.plan_hash);
        const taskChanged = this.options.database.prepare(
          `UPDATE tasks SET state = 'REJECTED'
           WHERE id = ? AND state = 'AWAITING_ACTION_APPROVAL'
             AND plan_hash = ?`,
        ).run(row.task_id, row.plan_hash);
        if (approvalChanged.changes !== 1 || taskChanged.changes !== 1) {
          throw new Error('approval changed concurrently');
        }
      });
      reject.immediate();
      this.auditDecision(row, 'rejected', now);
      return { status: 'rejected_by_owner' };
    }

    if (row.risk_level === 'L3' && row.confirmation_count === 0) {
      const reason = event.value.reason?.trim();
      if (reason === undefined || reason.length === 0 || reason.length > 1_000) {
        return { status: 'rejected' };
      }
      const nextNonce = safeIdentifier(this.options.createNonce(), 'approval nonce');
      const confirm = this.options.database.transaction(() => {
        this.recordEvent(event.eventId, row.id, now);
        const changed = this.options.database.prepare(
          `UPDATE approvals
           SET reason = ?, confirmation_count = 1, nonce = ?
           WHERE id = ? AND state = 'pending' AND nonce = ?`,
        ).run(reason, nextNonce, row.id, row.nonce);
        if (changed.changes !== 1) throw new Error('approval changed concurrently');
      });
      confirm.immediate();
      const value: ApprovalCardValue = {
        action: 'approve',
        approvalId: row.id,
        taskId: row.task_id,
        planHash: row.plan_hash ?? '',
        nonce: nextNonce,
        confirmation: 2,
      };
      if (event.token !== undefined) {
        void this.options.transport
          .updateCard({
            token: event.token,
            card: confirmationCard(value),
            signal: new AbortController().signal,
          })
          .catch(() => undefined);
      }
      appendAudit(
        this.options.database,
        {
          kind: 'approval.confirmation_required',
          refId: row.task_id,
          payload: { approvalId: row.id, riskLevel: 'L3' },
        },
        now,
      );
      return { status: 'confirmation_required', nonce: nextNonce };
    }
    if (
      row.risk_level === 'L3' &&
      (row.confirmation_count !== 1 || event.value.confirmation !== 2)
    ) {
      return { status: 'rejected' };
    }
    if (row.grant_id === null || row.plan_hash === null) {
      return { status: 'rejected' };
    }
    const approve = this.options.database.transaction(() => {
      this.recordEvent(event.eventId, row.id, now);
      const changed = this.options.database.prepare(
        `UPDATE approvals
         SET state = 'approved', decided_at = ?, confirmation_count = ?
         WHERE id = ? AND state = 'pending' AND nonce = ?`,
      ).run(
        now,
        row.risk_level === 'L3' ? 2 : 1,
        row.id,
        row.nonce,
      );
      if (changed.changes !== 1) throw new Error('approval changed concurrently');
      this.options.database.prepare(
        `INSERT INTO grants
          (id, task_id, plan_hash, expires_at, used_json, revoked)
         VALUES (?, ?, ?, ?, '[]', 0)`,
      ).run(row.grant_id, row.task_id, row.plan_hash, row.grant_expires_at);
      this.options.database.prepare(
        `UPDATE intents SET status = 'approved'
         WHERE task_id = ? AND status = 'recorded'`,
      ).run(row.task_id);
      const taskChanged = this.options.database.prepare(
        `UPDATE tasks SET state = 'APPROVED'
         WHERE id = ? AND state = 'AWAITING_ACTION_APPROVAL'
           AND plan_hash = ?`,
      ).run(row.task_id, row.plan_hash);
      if (taskChanged.changes !== 1) {
        throw new Error('approval task changed concurrently');
      }
    });
    approve.immediate();
    this.auditDecision(row, 'approved', now);
    return { status: 'approved', grantId: row.grant_id };
  }

  private expireOne(row: ApprovalRow, now: number): void {
    const expire = this.options.database.transaction(() => {
      this.options.database.prepare(
        `UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ?`,
      ).run(now, row.id);
      this.options.database.prepare(
        `UPDATE tasks SET state = 'EXPIRED'
         WHERE id = ? AND state = 'AWAITING_ACTION_APPROVAL'`,
      ).run(row.task_id);
    });
    expire.immediate();
    this.auditDecision(row, 'expired', now);
  }

  private recordEvent(eventId: string, approvalId: string, now: number): void {
    this.options.database.prepare(
      `INSERT INTO approval_events (event_id, approval_id, received_at)
       VALUES (?, ?, ?)`,
    ).run(safeIdentifier(eventId, 'event ID'), approvalId, now);
  }

  private auditDecision(
    row: ApprovalRow,
    decision: 'approved' | 'rejected' | 'expired',
    now: number,
  ): void {
    appendAudit(
      this.options.database,
      {
        kind: `approval.${decision}`,
        refId: row.task_id,
        payload: { approvalId: row.id, decision },
      },
      now,
    );
  }

  private task(taskId: string): TaskRow | undefined {
    return this.options.database
      .prepare<[string], TaskRow>(
        'SELECT state, plan_hash, risk_level FROM tasks WHERE id = ?',
      )
      .get(taskId);
  }

  private approval(approvalId: string): ApprovalRow | undefined {
    return this.options.database
      .prepare<[string], ApprovalRow>(
        `SELECT id, task_id, plan_hash, state, card_msg_id, nonce, reason,
                expires_at, risk_level, confirmation_count, grant_id,
                grant_expires_at
         FROM approvals WHERE id = ? AND kind = 'action'`,
      )
      .get(approvalId);
  }
}

export type ReplyApprovalDecision =
  | { status: 'approved'; replyId: string }
  | { status: 'rejected_by_owner' }
  | { status: 'expired' }
  | { status: 'duplicate' }
  | { status: 'rejected' };

export class ReplyApprovalHub {
  constructor(
    private readonly options: {
      database: SqliteDatabase;
      ownerOpenId: string;
      transport: ApprovalTransport;
      now: () => number;
      policyVersion: string;
      createNonce: () => string;
    },
  ) {
    safeIdentifier(options.ownerOpenId, 'owner ID');
    safeIdentifier(options.policyVersion, 'policy version');
  }

  async issueReply(input: {
    approvalId: string;
    taskId: string;
    replyId: string;
    expiresAt: number;
    requestSummary: string;
    signal?: AbortSignal;
  }): Promise<{
    approvalId: string;
    cardMessageId: string;
    callbackValue: ApprovalCardValue;
  }> {
    const now = safeTimestamp(this.options.now(), 'approval timestamp');
    safeTimestamp(input.expiresAt, 'approval expiry');
    if (input.expiresAt <= now) throw new Error('approval expiry must be in the future');
    const task = this.replyTask(input.taskId);
    const reply = this.reply(input.replyId);
    if (
      task?.state !== 'REPLY_DECISION' ||
      (task.mode !== 'ask' && task.mode !== 'auto') ||
      reply?.task_id !== input.taskId ||
      reply.state !== 'drafted' ||
      reply.draft === null
    ) {
      throw new Error('reply approval binding is invalid');
    }
    if (task.risk_level === 'L4') throw new Error('L4 reply cannot be approved');
    const riskLevel = task.risk_level ?? 'L3';
    const hash = replyApprovalHash({
      taskId: input.taskId,
      replyId: input.replyId,
      taskPlanHash: task.plan_hash,
      draft: reply.draft,
    });
    const nonce = safeIdentifier(this.options.createNonce(), 'approval nonce');
    const callbackValue: ApprovalCardValue = {
      action: 'approve',
      approvalId: input.approvalId,
      taskId: input.taskId,
      planHash: hash,
      nonce,
      confirmation: 1,
    };
    const card = buildReplyApprovalCard({
      requestSummary: input.requestSummary,
      draft: reply.draft,
      riskLevel,
      planHash: hash,
      callbackValue,
    });
    const prepare = this.options.database.transaction(() => {
      this.options.database.prepare(
        `INSERT INTO approvals
          (id, task_id, kind, plan_hash, state, nonce, policy_version,
           expires_at, reply_id)
         VALUES (?, ?, 'reply', ?, 'pending', ?, ?, ?, ?)`,
      ).run(
        input.approvalId,
        input.taskId,
        hash,
        nonce,
        this.options.policyVersion,
        input.expiresAt,
        input.replyId,
      );
      const replyChanged = this.options.database.prepare(
        `UPDATE replies SET state = 'awaiting_approval'
         WHERE id = ? AND task_id = ? AND state = 'drafted'`,
      ).run(input.replyId, input.taskId);
      const taskChanged = this.options.database.prepare(
        `UPDATE tasks SET state = 'AWAITING_REPLY_APPROVAL'
         WHERE id = ? AND state = 'REPLY_DECISION'
           AND mode IN ('ask', 'auto')`,
      ).run(input.taskId);
      if (replyChanged.changes !== 1 || taskChanged.changes !== 1) {
        throw new Error('reply approval changed concurrently');
      }
    });
    prepare.immediate();
    appendAudit(
      this.options.database,
      {
        kind: 'reply.approval_requested',
        refId: input.taskId,
        payload: { approvalId: input.approvalId, riskLevel },
      },
      now,
    );
    let messageId: string;
    try {
      ({ messageId } = await this.options.transport.sendCard({
        userId: this.options.ownerOpenId,
        card,
        // Lark limits send keys to 50 characters; a prefixed UUID is 51.
        // Hash the full approval ID so long IDs remain distinct and stable.
        idempotencyKey: `reply-approval-${createHash('sha256')
          .update(input.approvalId, 'utf8').digest('hex').slice(0, 32)}`,
        signal: input.signal ?? new AbortController().signal,
      }));
    } catch {
      const fail = this.options.database.transaction(() => {
        this.options.database.prepare(
          `UPDATE approvals SET state = 'cancelled', decided_at = ? WHERE id = ?`,
        ).run(now, input.approvalId);
        this.options.database.prepare(
          `UPDATE replies SET state = 'failed' WHERE id = ?`,
        ).run(input.replyId);
        this.options.database.prepare(
          `UPDATE tasks SET state = 'FAILED'
           WHERE id = ? AND state = 'AWAITING_REPLY_APPROVAL'`,
        ).run(input.taskId);
      });
      fail.immediate();
      appendAudit(
        this.options.database,
        {
          kind: 'reply.approval_delivery_failed',
          refId: input.taskId,
          payload: { approvalId: input.approvalId },
        },
        now,
      );
      throw new Error('reply approval card delivery failed');
    }
    const bound = this.options.database.prepare(
      `UPDATE approvals SET card_msg_id = ?
       WHERE id = ? AND state = 'pending' AND card_msg_id IS NULL`,
    ).run(messageId, input.approvalId);
    if (bound.changes !== 1) throw new Error('reply approval card binding failed');
    return { approvalId: input.approvalId, cardMessageId: messageId, callbackValue };
  }

  handleCardCallback(event: ApprovalCallbackEvent): ReplyApprovalDecision {
    const now = safeTimestamp(this.options.now(), 'approval timestamp');
    if (this.options.database.prepare(
      'SELECT event_id FROM approval_events WHERE event_id = ?',
    ).get(event.eventId) !== undefined) return { status: 'duplicate' };
    const row = this.approval(event.value.approvalId);
    if (row === undefined) return { status: 'rejected' };
    if (row.state !== 'pending') return { status: 'duplicate' };
    const task = this.replyTask(row.task_id);
    const reply = row.reply_id === null ? undefined : this.reply(row.reply_id);
    const currentHash = reply?.draft === null || reply?.draft === undefined
      ? null
      : replyApprovalHash({
        taskId: row.task_id,
        replyId: reply.id,
        taskPlanHash: task?.plan_hash ?? null,
        draft: reply.draft,
      });
    if (
      event.operatorId !== this.options.ownerOpenId ||
      event.messageId !== row.card_msg_id ||
      event.actionTag !== 'button' ||
      event.value.approvalId !== row.id ||
      event.value.taskId !== row.task_id ||
      event.value.planHash !== row.plan_hash ||
      event.value.nonce !== row.nonce ||
      event.value.confirmation !== 1 ||
      currentHash !== row.plan_hash ||
      task?.state !== 'AWAITING_REPLY_APPROVAL' ||
      (task.mode !== 'ask' && task.mode !== 'auto') ||
      task.risk_level === 'L4' ||
      reply?.state !== 'awaiting_approval'
    ) {
      return { status: 'rejected' };
    }
    if (row.expires_at === null || row.expires_at <= now) {
      this.expireOne(row, now);
      return { status: 'expired' };
    }
    if (event.value.action === 'reject') {
      const reject = this.options.database.transaction(() => {
        this.recordEvent(event.eventId, row.id, now);
        this.options.database.prepare(
          `UPDATE approvals SET state = 'rejected', decided_at = ?
           WHERE id = ? AND state = 'pending'`,
        ).run(now, row.id);
        this.options.database.prepare(
          `UPDATE replies SET state = 'rejected'
           WHERE id = ? AND state = 'awaiting_approval'`,
        ).run(reply.id);
        this.options.database.prepare(
          `UPDATE tasks SET state = 'DONE'
           WHERE id = ? AND state = 'AWAITING_REPLY_APPROVAL'`,
        ).run(row.task_id);
      });
      reject.immediate();
      this.auditDecision(row, 'rejected', now);
      return { status: 'rejected_by_owner' };
    }
    if (event.value.action !== 'approve') return { status: 'rejected' };
    const approve = this.options.database.transaction(() => {
      this.recordEvent(event.eventId, row.id, now);
      const approval = this.options.database.prepare(
        `UPDATE approvals SET state = 'approved', decided_at = ?
         WHERE id = ? AND state = 'pending' AND nonce = ?`,
      ).run(now, row.id, row.nonce);
      const replyChanged = this.options.database.prepare(
        `UPDATE replies SET state = 'approved'
         WHERE id = ? AND state = 'awaiting_approval'`,
      ).run(reply.id);
      if (approval.changes !== 1 || replyChanged.changes !== 1) {
        throw new Error('reply approval changed concurrently');
      }
    });
    approve.immediate();
    this.auditDecision(row, 'approved', now);
    return { status: 'approved', replyId: reply.id };
  }

  async refreshReplyCard(event: ApprovalCallbackEvent, signal: AbortSignal): Promise<void> {
    const row = this.approval(event.value.approvalId);
    if (
      row === undefined || row.state === 'pending' || row.reply_id === null ||
      event.operatorId !== this.options.ownerOpenId || event.messageId !== row.card_msg_id ||
      event.actionTag !== 'button' || event.value.taskId !== row.task_id ||
      event.value.planHash !== row.plan_hash || event.value.nonce !== row.nonce ||
      event.value.confirmation !== 1
    ) return;
    const reply = this.reply(row.reply_id);
    const task = this.replyTask(row.task_id);
    if (reply?.draft === null || reply?.draft === undefined || task === undefined ||
      row.plan_hash === null || task.risk_level === 'L4') return;
    if (replyApprovalHash({
      taskId: row.task_id, replyId: reply.id, taskPlanHash: task.plan_hash, draft: reply.draft,
    }) !== row.plan_hash) return;
    const statuses: Record<string, ReplyCardStatus> = {
      sent: 'sent', rejected: 'discarded', expired: 'expired', uncertain: 'uncertain',
      failed: 'failed', loop_paused: 'loop_paused',
    };
    const status = statuses[reply.state];
    if (status === undefined) return;
    const audit = (updated: boolean, reason?: string): void => {
      appendAudit(this.options.database, {
        kind: updated ? 'reply.approval_card_updated' : 'reply.approval_card_update_failed',
        refId: row.task_id,
        payload: { approvalId: row.id, status, ...(reason === undefined ? {} : { reason }) },
      }, this.options.now());
    };
    if (event.token === undefined) {
      audit(false, 'missing_token');
      return;
    }
    const summary = this.options.database.prepare<[string], { text: string | null }>(
      `SELECT m.text FROM tasks t, json_each(t.request_ids_json) j
       JOIN messages m ON m.msg_id = j.value AND m.conv_id = t.conv_id
       WHERE t.id = ? ORDER BY j.key LIMIT 100`,
    ).all(row.task_id).flatMap((message) => message.text === null ? [] : [message.text])
      .join('\n').slice(0, 4_000);
    const card = buildReplyApprovalCard({
      requestSummary: summary || '原始请求请查看原会话。',
      draft: reply.draft,
      riskLevel: task.risk_level ?? 'L3',
      planHash: row.plan_hash,
      callbackValue: event.value,
      status,
    });
    try {
      await this.options.transport.updateCard({ token: event.token, card, signal });
    } catch {
      audit(false, 'transport_failed');
      return;
    }
    audit(true);
  }

  expireDue(): number {
    const now = safeTimestamp(this.options.now(), 'approval timestamp');
    const rows = this.options.database.prepare<[number], ReplyApprovalRow>(
      `SELECT id, task_id, plan_hash, state, card_msg_id, nonce, reason,
              expires_at, risk_level, confirmation_count, grant_id,
              grant_expires_at, reply_id
       FROM approvals
       WHERE kind = 'reply' AND state = 'pending' AND expires_at <= ?`,
    ).all(now);
    for (const row of rows) this.expireOne(row, now);
    return rows.length;
  }

  private expireOne(row: ReplyApprovalRow, now: number): void {
    const expire = this.options.database.transaction(() => {
      this.options.database.prepare(
        `UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ?`,
      ).run(now, row.id);
      if (row.reply_id !== null) {
        this.options.database.prepare(
          `UPDATE replies SET state = 'expired'
           WHERE id = ? AND state = 'awaiting_approval'`,
        ).run(row.reply_id);
      }
      this.options.database.prepare(
        `UPDATE tasks SET state = 'DONE'
         WHERE id = ? AND state = 'AWAITING_REPLY_APPROVAL'`,
      ).run(row.task_id);
    });
    expire.immediate();
    this.auditDecision(row, 'expired', now);
  }

  private recordEvent(eventId: string, approvalId: string, now: number): void {
    this.options.database.prepare(
      `INSERT INTO approval_events (event_id, approval_id, received_at)
       VALUES (?, ?, ?)`,
    ).run(safeIdentifier(eventId, 'event ID'), approvalId, now);
  }

  private auditDecision(
    row: ReplyApprovalRow,
    decision: 'approved' | 'rejected' | 'expired',
    now: number,
  ): void {
    appendAudit(
      this.options.database,
      {
        kind: `reply.approval_${decision}`,
        refId: row.task_id,
        payload: { approvalId: row.id, decision },
      },
      now,
    );
  }

  private replyTask(taskId: string): TaskRow | undefined {
    return this.options.database.prepare<[string], TaskRow>(
      'SELECT state, mode, plan_hash, risk_level FROM tasks WHERE id = ?',
    ).get(taskId);
  }

  private reply(replyId: string): ReplyRow | undefined {
    return this.options.database.prepare<[string], ReplyRow>(
      'SELECT id, task_id, draft, state FROM replies WHERE id = ?',
    ).get(replyId);
  }

  private approval(approvalId: string): ReplyApprovalRow | undefined {
    return this.options.database.prepare<[string], ReplyApprovalRow>(
      `SELECT id, task_id, plan_hash, state, card_msg_id, nonce, reason,
              expires_at, risk_level, confirmation_count, grant_id,
              grant_expires_at, reply_id
       FROM approvals WHERE id = ? AND kind = 'reply'`,
    ).get(approvalId);
  }
}
