import { appendAudit } from '../../core/src/audit/index.js';
import type { InstanceLease } from '../../core/src/lease/index.js';
import type { SqliteDatabase } from '../../core/src/store/index.js';

export interface ReplyTransport {
  sendCard(input: {
    chatId: string;
    card: unknown;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ messageId: string }>;
}

export interface ReplyOwnerActivity {
  check(
    conversationId: string,
    sinceMs: number,
    untilMs: number,
    signal: AbortSignal,
  ): Promise<boolean>;
}

export type SendReplyResult =
  | { status: 'disabled' }
  | { status: 'owner_active' }
  | { status: 'owner_activity_unavailable' }
  | { status: 'lease_inactive' }
  | { status: 'loop_paused'; until: number }
  | { status: 'uncertain' }
  | { status: 'uncertain_no_replay' }
  | { status: 'not_sendable' }
  | { status: 'sent'; messageId: string };

interface ReplyRow {
  id: string;
  task_id: string;
  conv_id: string;
  state: string;
  send_attempts: number;
  task_mode: string;
  task_state: string;
}

const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/u,
  /\bghp_[A-Za-z0-9]{16,}\b/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/u,
];
const highImpactCommitment =
  /\b(?:approve|authorize|guarantee|commit)\b.{0,40}\b(?:payment|contract|salary|hiring|termination)\b|(?:批准|授权|保证|承诺).{0,20}(?:付款|合同|薪资|录用|解雇|人事)/iu;

function safeTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function safeDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function safeNonnegativeDuration(value: number, label: string): number {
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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function stripControls(value: string, keepWhitespace: boolean): string {
  return [...value]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (
        code >= 32 ||
        (keepWhitespace && (code === 9 || code === 10 || code === 13))
      );
    })
    .filter((character) => character.codePointAt(0) !== 127)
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

function escapeCardText(value: string): string {
  return [...value].map((character) => cardEscapes[character] ?? character).join('');
}

function safeReplyText(text: string, mark: string): string {
  if (
    text.length === 0 ||
    text.length > 20_000 ||
    secretPatterns.some((pattern) => pattern.test(text)) ||
    highImpactCommitment.test(text)
  ) {
    throw new Error('reply content rejected');
  }
  const withoutMark = text.replace(
    new RegExp(escapeRegex(mark), 'giu'),
    '',
  );
  const sanitized = escapeCardText(stripControls(withoutMark, true)).trim();
  if (sanitized.length === 0) throw new Error('reply content rejected');
  return sanitized;
}

export function buildReplyCard(text: string, mark: string) {
  const content = safeReplyText(text, mark);
  const safeMark = escapeCardText(stripControls(mark, false)).slice(0, 128);
  if (safeMark.length === 0) throw new Error('reply content rejected');
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    body: {
      direction: 'vertical',
      elements: [
        { tag: 'markdown', content },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_align: 'right',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'markdown',
                  content: `<font color='grey'>${safeMark}</font>`,
                  text_size: 'notation',
                  text_align: 'right',
                },
              ],
            },
          ],
        },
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
    throw new Error('Lark responder transport failed');
  }
  if (
    !isRecord(parsed) ||
    parsed.ok !== true ||
    !isRecord(parsed.data) ||
    typeof parsed.data.message_id !== 'string' ||
    parsed.data.message_id.length === 0
  ) {
    throw new Error('Lark responder transport failed');
  }
  return parsed.data.message_id;
}

export function createLarkResponderTransport(
  transport: {
    execute(args: readonly string[], signal: AbortSignal): Promise<string>;
  },
  profile?: string,
): ReplyTransport {
  return {
    async sendCard(input) {
      const args = [
        'im',
        '+messages-send',
        '--as',
        'user',
        '--chat-id',
        safeIdentifier(input.chatId, 'chat ID'),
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
  };
}

export class Responder {
  constructor(
    private readonly options: {
      enabled: boolean;
      database: SqliteDatabase;
      lease: InstanceLease;
      ownerActivity: ReplyOwnerActivity;
      transport: ReplyTransport;
      now: () => number;
      ownerActivityWindowMs: number;
      loopBreaker: {
        maxReplies: number;
        windowMs: number;
        pauseMs: number;
      };
      mark: string;
      createIdempotencyKey: () => string;
    },
  ) {
    safeNonnegativeDuration(
      options.ownerActivityWindowMs,
      'owner activity window',
    );
    safeDuration(options.loopBreaker.maxReplies, 'loop reply limit');
    safeDuration(options.loopBreaker.windowMs, 'loop window');
    safeDuration(options.loopBreaker.pauseMs, 'loop pause');
    safeIdentifier(options.mark, 'reply mark');
  }

  async send(input: {
    taskId: string;
    replyId: string;
    conversationId: string;
    requesterIsBot: boolean;
    text: string;
    signal: AbortSignal;
  }): Promise<SendReplyResult> {
    if (!this.options.enabled) return { status: 'disabled' };
    const now = safeTimestamp(this.options.now(), 'reply timestamp');
    const row = this.reply(input.replyId);
    if (
      row === undefined ||
      row.task_id !== input.taskId ||
      row.conv_id !== input.conversationId
    ) {
      return { status: 'not_sendable' };
    }
    if (row.state === 'uncertain' || row.send_attempts > 0) {
      return { status: 'uncertain_no_replay' };
    }
    if (row.state !== 'approved') return { status: 'not_sendable' };
    const ownerApproved = this.hasBoundOwnerApproval(row);
    const card = buildReplyCard(input.text, this.options.mark);
    const paused = this.pauseUntil(input.conversationId, now);
    if (paused !== null) return { status: 'loop_paused', until: paused };
    if (input.requesterIsBot && this.loopLimitReached(input.conversationId, now)) {
      const until = now + this.options.loopBreaker.pauseMs;
      if (!Number.isSafeInteger(until)) throw new RangeError('loop pause exceeds safe range');
      this.options.database.prepare(
        `INSERT INTO reply_pauses (conv_id, until_ts, reason)
         VALUES (?, ?, 'bot_loop')
         ON CONFLICT(conv_id) DO UPDATE SET
           until_ts = excluded.until_ts,
           reason = excluded.reason`,
      ).run(input.conversationId, until);
      appendAudit(
        this.options.database,
        {
          kind: 'reply.loop_paused',
          refId: input.taskId,
          payload: { until },
        },
        now,
      );
      return { status: 'loop_paused', until };
    }
    const since = Math.max(0, now - this.options.ownerActivityWindowMs);
    let ownerActive: boolean;
    try {
      ownerActive = await this.options.ownerActivity.check(
        input.conversationId,
        since,
        now,
        input.signal,
      );
    } catch {
      return { status: 'owner_activity_unavailable' };
    }
    if (ownerActive && !ownerApproved) {
      if (row.task_mode === 'auto' && row.task_state === 'REPLY_DECISION') {
        appendAudit(
          this.options.database,
          {
            kind: 'reply.owner_active',
            refId: input.taskId,
            payload: { action: 'require_approval' },
          },
          now,
        );
        return { status: 'owner_active' };
      }
      const hold = this.options.database.transaction(() => {
        this.options.database.prepare(
          `UPDATE replies SET state = 'held_owner_active'
           WHERE id = ? AND state = 'approved'`,
        ).run(input.replyId);
        this.options.database.prepare(
          `UPDATE tasks SET state = 'DONE'
           WHERE id = ? AND state IN ('REPLY_DECISION', 'AWAITING_REPLY_APPROVAL')`,
        ).run(input.taskId);
      });
      hold.immediate();
      appendAudit(
        this.options.database,
        {
          kind: 'reply.owner_active',
          refId: input.taskId,
          payload: { action: 'held' },
        },
        now,
      );
      return { status: 'owner_active' };
    }
    if (ownerActive) {
      appendAudit(
        this.options.database,
        {
          kind: 'reply.owner_active_approved',
          refId: input.taskId,
          payload: { action: 'authorized_by_bound_owner_approval' },
        },
        now,
      );
    }

    const idempotencyKey = safeIdentifier(
      this.options.createIdempotencyKey(),
      'reply idempotency key',
    );
    const prepared = this.options.lease.executeIfActive(now, () => {
      const updateReply = this.options.database.prepare(
        `UPDATE replies
         SET state = 'sending', idempotency_key = ?, send_attempts = 1,
             created_at = COALESCE(created_at, ?)
         WHERE id = ? AND task_id = ? AND state = 'approved'
           AND send_attempts = 0`,
      ).run(idempotencyKey, now, input.replyId, input.taskId);
      const updateTask = this.options.database.prepare(
        `UPDATE tasks SET state = 'SENDING'
         WHERE id = ?
           AND state IN ('REPLY_DECISION', 'AWAITING_REPLY_APPROVAL')`,
      ).run(input.taskId);
      if (updateReply.changes !== 1 || updateTask.changes !== 1) {
        throw new Error('reply ledger changed concurrently');
      }
      return true;
    });
    if (!prepared.executed) return { status: 'lease_inactive' };
    appendAudit(
      this.options.database,
      {
        kind: 'reply.dispatch_prepared',
        refId: input.taskId,
        payload: { sendAttempts: 1 },
      },
      now,
    );

    let messageId: string;
    try {
      ({ messageId } = await this.options.transport.sendCard({
        chatId: input.conversationId,
        card,
        idempotencyKey,
        signal: input.signal,
      }));
      safeIdentifier(messageId, 'sent message ID');
    } catch {
      const uncertain = this.options.database.transaction(() => {
        this.options.database.prepare(
          `UPDATE replies SET state = 'uncertain'
           WHERE id = ? AND state = 'sending'`,
        ).run(input.replyId);
        this.options.database.prepare(
          `UPDATE tasks SET state = 'UNCERTAIN'
           WHERE id = ? AND state = 'SENDING'`,
        ).run(input.taskId);
      });
      uncertain.immediate();
      appendAudit(
        this.options.database,
        {
          kind: 'reply.outcome_uncertain',
          refId: input.taskId,
          payload: { automaticReplay: false },
        },
        now,
      );
      return { status: 'uncertain' };
    }
    const complete = this.options.database.transaction(() => {
      const saved = this.options.database.prepare(
        `UPDATE replies
         SET state = 'sent', sent_as = 'owner', sent_msg_id = ?
         WHERE id = ? AND state = 'sending'`,
      ).run(messageId, input.replyId);
      const task = this.options.database.prepare(
        `UPDATE tasks SET state = 'DONE' WHERE id = ? AND state = 'SENDING'`,
      ).run(input.taskId);
      if (saved.changes !== 1 || task.changes !== 1) {
        throw new Error('reply completion persistence failed');
      }
    });
    try {
      complete.immediate();
    } catch {
      this.options.database.prepare(
        `UPDATE replies SET state = 'uncertain' WHERE id = ?`,
      ).run(input.replyId);
      this.options.database.prepare(
        `UPDATE tasks SET state = 'UNCERTAIN' WHERE id = ?`,
      ).run(input.taskId);
      return { status: 'uncertain' };
    }
    appendAudit(
      this.options.database,
      {
        kind: 'reply.sent',
        refId: input.taskId,
        payload: { identity: 'owner' },
      },
      now,
    );
    return { status: 'sent', messageId };
  }

  private reply(replyId: string): ReplyRow | undefined {
    return this.options.database
      .prepare<[string], ReplyRow>(
        `SELECT r.id, r.task_id, t.conv_id, r.state, r.send_attempts,
                t.mode AS task_mode, t.state AS task_state
         FROM replies r
         JOIN tasks t ON t.id = r.task_id
         WHERE r.id = ?`,
      )
      .get(replyId);
  }

  private hasBoundOwnerApproval(row: ReplyRow): boolean {
    if (
      (row.task_mode !== 'ask' && row.task_mode !== 'auto') ||
      row.task_state !== 'AWAITING_REPLY_APPROVAL'
    ) {
      return false;
    }
    return this.options.database.prepare<
      [string, string],
      { found: number }
    >(
      `SELECT 1 AS found
       FROM approvals
       WHERE task_id = ? AND reply_id = ? AND kind = 'reply'
         AND state = 'approved' AND decided_at IS NOT NULL
       LIMIT 1`,
    ).get(row.task_id, row.id)?.found === 1;
  }

  private pauseUntil(conversationId: string, now: number): number | null {
    const row = this.options.database
      .prepare<[string], { until_ts: number }>(
        'SELECT until_ts FROM reply_pauses WHERE conv_id = ?',
      )
      .get(conversationId);
    return row !== undefined && row.until_ts > now ? row.until_ts : null;
  }

  private loopLimitReached(conversationId: string, now: number): boolean {
    const since = Math.max(0, now - this.options.loopBreaker.windowMs);
    const row = this.options.database
      .prepare<[string, number], { count: number }>(
        `SELECT COUNT(*) AS count
         FROM replies r
         JOIN tasks t ON t.id = r.task_id
         WHERE t.conv_id = ? AND r.state = 'sent' AND r.created_at >= ?`,
      )
      .get(conversationId, since);
    return (row?.count ?? 0) >= this.options.loopBreaker.maxReplies;
  }
}
