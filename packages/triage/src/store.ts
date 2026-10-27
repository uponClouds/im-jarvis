import type { IngestBatch } from '../../core/src/ingest/index.js';
import type { SqliteDatabase } from '../../core/src/store/index.js';
import type { TriageDecision } from './engine.js';

export interface TriageRepositoryOptions {
  now: () => number;
  retentionMs: number;
}

interface MessageRow {
  id: number;
}

function safeTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export class TriageRepository {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly options: TriageRepositoryOptions,
  ) {
    safeTimestamp(options.retentionMs, 'retention duration');
  }

  record(batch: IngestBatch, decision: TriageDecision): void {
    if (batch.messages.length === 0) {
      throw new TypeError('triage batch must contain a message');
    }
    if (decision.shadow.remoteWriteCount !== 0) {
      throw new Error('shadow triage cannot record a remote write');
    }
    const now = safeTimestamp(this.options.now(), 'triage timestamp');
    const retentionUntil = now + this.options.retentionMs;
    if (!Number.isSafeInteger(retentionUntil)) {
      throw new RangeError('triage retention timestamp exceeds safe range');
    }
    const findMessage = this.database.prepare<[string, string], MessageRow>(
      'SELECT id FROM messages WHERE platform = ? AND msg_id = ?',
    );
    const retain = this.database.prepare(
      'UPDATE messages SET retention_until = ? WHERE id = ?',
    );
    const discardBody = this.database.prepare(
      'UPDATE messages SET text = NULL, retention_until = ? WHERE id = ?',
    );
    const insertTriage = this.database.prepare(`
      INSERT INTO triage_results (
        message_id,
        relevance,
        intent,
        risk_hint,
        injection_suspect,
        rule_hits_json,
        model,
        ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const recordAll = this.database.transaction(() => {
      for (const message of batch.messages) {
        const row = findMessage.get(message.platform, message.messageId);
        if (row === undefined) {
          throw new Error('triage source message missing');
        }
        if (decision.state !== 'DROPPED' && decision.retainText) {
          retain.run(retentionUntil, row.id);
        } else {
          discardBody.run(retentionUntil, row.id);
        }
        insertTriage.run(
          row.id,
          decision.relevance,
          decision.intent,
          decision.riskHint,
          decision.injectionSuspect ? 1 : 0,
          JSON.stringify(decision.ruleHits),
          decision.model,
          now,
        );
      }
    });
    recordAll.immediate();
  }
}
