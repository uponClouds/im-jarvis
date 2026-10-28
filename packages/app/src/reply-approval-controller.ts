import {
  parseLarkApprovalCallback,
  type ReplyApprovalDecision,
  type ReplyApprovalHub,
} from '../../approval/src/index.js';
import { appendAudit } from '../../core/src/audit/index.js';
import type { SqliteDatabase } from '../../core/src/store/index.js';
import type {
  Responder,
  SendReplyResult,
} from '../../responder/src/index.js';

interface DispatchRow {
  task_id: string;
  conv_id: string;
  draft: string | null;
  final_text: string | null;
  request_ids_json: string;
}

function requestIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.length <= 100 && parsed.every(
      (item) => typeof item === 'string' && item.length > 0,
    ) ? parsed : [];
  } catch {
    return [];
  }
}

export type ReplyCallbackResult = ReplyApprovalDecision | SendReplyResult;

export class ReplyApprovalController {
  constructor(private readonly options: {
    approvalHub: ReplyApprovalHub;
    database: SqliteDatabase;
    responder: Responder;
    now?: () => number;
  }) {}

  async handleLine(
    line: string,
    signal: AbortSignal,
  ): Promise<ReplyCallbackResult> {
    let event;
    try {
      event = parseLarkApprovalCallback(line);
    } catch {
      return { status: 'rejected' };
    }
    const decision = this.options.approvalHub.handleCardCallback(event);
    if (decision.status !== 'approved') {
      if (decision.status !== 'rejected') {
        await this.options.approvalHub.refreshReplyCard(event, signal);
      }
      return decision;
    }
    const row = this.options.database.prepare<[string], DispatchRow>(
      `SELECT r.task_id, t.conv_id, r.draft, r.final_text,
              t.request_ids_json
       FROM replies r
       JOIN tasks t ON t.id = r.task_id
       WHERE r.id = ? AND r.state = 'approved'`,
    ).get(decision.replyId);
    if (row === undefined) return { status: 'not_sendable' };
    const text = row.final_text ?? row.draft;
    if (text === null) return { status: 'not_sendable' };
    const ids = requestIds(row.request_ids_json);
    let requesterIsBot = false;
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(',');
      const bot = this.options.database.prepare<
        string[],
        { found: number }
      >(
        `SELECT EXISTS(
           SELECT 1 FROM messages
           WHERE msg_id IN (${placeholders}) AND sender_is_bot = 1
         ) AS found`,
      ).get(...ids);
      requesterIsBot = bot?.found === 1;
    }
    const result = await this.options.responder.send({
      taskId: row.task_id,
      replyId: decision.replyId,
      conversationId: row.conv_id,
      requesterIsBot,
      text,
      signal,
    });
    if (result.status === 'loop_paused') {
      this.finishWithoutSend(decision.replyId, row.task_id, 'loop_paused', 'DONE');
    } else if (
      result.status === 'disabled' ||
      result.status === 'owner_activity_unavailable' ||
      result.status === 'lease_inactive' ||
      result.status === 'not_sendable'
    ) {
      this.finishWithoutSend(decision.replyId, row.task_id, 'failed', 'FAILED');
    }
    await this.options.approvalHub.refreshReplyCard(event, signal);
    return result;
  }

  private finishWithoutSend(
    replyId: string,
    taskId: string,
    replyState: string,
    taskState: 'DONE' | 'FAILED',
  ): void {
    const finish = this.options.database.transaction(() => {
      this.options.database.prepare(
        `UPDATE replies SET state = ? WHERE id = ? AND state = 'approved'`,
      ).run(replyState, replyId);
      this.options.database.prepare(
        `UPDATE tasks SET state = ?
         WHERE id = ? AND state = 'AWAITING_REPLY_APPROVAL'`,
      ).run(taskState, taskId);
    });
    finish.immediate();
    appendAudit(
      this.options.database,
      {
        kind: 'reply.not_sent',
        refId: taskId,
        payload: { outcome: replyState },
      },
      (this.options.now ?? Date.now)(),
    );
  }
}
