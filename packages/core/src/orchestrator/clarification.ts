import { createHash } from 'node:crypto';

import { canonical } from '../canonical.js';
import type { IngestBatch } from '../ingest/index.js';
import { appendAudit } from '../audit/index.js';
import type { SqliteDatabase } from '../store/index.js';

export interface OwnerClarificationIssuer {
  issue(input: {
    clarificationId: string;
    taskId: string;
    batch: IngestBatch;
    question: string;
    expiresAt: number;
    retentionUntil: number;
    signal: AbortSignal;
  }): Promise<void>;
}

// Preserve only the original request. Fetched conversation history is not retained.
export function clarificationSnapshot(batch: IngestBatch): IngestBatch {
  return { key: batch.key, openedAt: batch.openedAt, dueAt: batch.dueAt,
    messages: batch.messages.slice(-20).map((message) => ({ ...message,
      text: message.text?.slice(0, 2_000) ?? null })) };
}

export function clarificationHash(taskId: string, batch: IngestBatch, question: string): string {
  return createHash('sha256').update(canonical({ taskId, batch, question }), 'utf8').digest('hex');
}

// Local maintenance only. Never retries delivery or sends a business reply.
export function expireOwnerClarifications(database: SqliteDatabase, now: number): void {
  database.transaction(() => {
    const killed = database.prepare<[], { value: string }>("SELECT value FROM settings WHERE key = 'kill_switch'").get();
    const killActive = killed?.value === 'on' || killed?.value === 'enabled';
    const rows = database.prepare<[number, number, number], { id: string; task_id: string; state: string; task_state: string }>(
      `SELECT c.id,c.task_id,c.state,t.state AS task_state FROM owner_clarifications c JOIN tasks t ON t.id = c.task_id
       WHERE c.state IN ('pending','sending','answered') AND
        ((c.state IN ('pending','sending') AND c.expires_at <= ?) OR c.retention_until <= ? OR t.state != 'NEEDS_INFO' OR ? = 1)`,
    ).all(now, now, killActive ? 1 : 0);
    for (const row of rows) {
      const next = killActive || row.task_state !== 'NEEDS_INFO' ? 'cancelled' : row.state === 'sending' ? 'uncertain' : 'expired';
      database.prepare('UPDATE owner_clarifications SET state = ? WHERE id = ?').run(next, row.id);
      const changed = database.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ? AND state = 'NEEDS_INFO'").run(row.task_id);
      if (changed.changes === 1) appendAudit(database, { kind: 'task.transition', refId: row.task_id,
        payload: { from: 'NEEDS_INFO', to: 'CANCELLED', event: 'cancel' } }, now);
      appendAudit(database, { kind: `owner_info.${next}`, refId: row.task_id, payload: {} }, now);
    }
    database.prepare(`UPDATE owner_clarifications SET request_json = '{}',question = '',answer = NULL
      WHERE retention_until <= ?`).run(now);
  }).immediate();
}
