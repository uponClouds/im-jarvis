import { createHash } from 'node:crypto';

import { canonical } from '../canonical.js';
import type { SqliteDatabase } from '../store/index.js';

const genesisHash = '0'.repeat(64);
const redactedMarker = '[REDACTED]';
const circularMarker = '[CIRCULAR]';
const sensitiveKeyPattern = /token|secret|password|authorization|cookie|key/iu;
const messageBodyKeys = new Set(['text', 'body', 'content']);
const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/gu,
  /\bghp_[A-Za-z0-9]{16,}\b/gu,
  /\bAKIA[A-Z0-9]{16}\b/gu,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/gu,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/gu,
];

export interface AuditEntry {
  kind: string;
  refId?: string;
  payload: unknown;
}

export type VerifyChainResult =
  | { ok: true }
  | { ok: false; firstBadSeq: number; reason: string };

interface AuditRow {
  seq: number;
  ts: number;
  kind: string;
  ref_id: string | null;
  payload_json: string;
  prev_hash: string;
  hash: string;
}

interface HeadRow {
  seq: number;
  hash: string;
}

function redactString(value: string): string {
  let result = value;
  for (const pattern of secretPatterns) {
    result = result.replace(pattern, redactedMarker);
  }
  return result;
}

function defineValue(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function redactValue(value: unknown, active: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (active.has(value)) {
    return circularMarker;
  }

  active.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, active));
    }

    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const normalizedKey = key.toLowerCase();
      if (sensitiveKeyPattern.test(key)) {
        defineValue(result, key, redactedMarker);
      } else if (messageBodyKeys.has(normalizedKey)) {
        const length = typeof child === 'string' ? child.length : 0;
        defineValue(result, key, `[TEXT len=${length}]`);
      } else {
        defineValue(result, key, redactValue(child, active));
      }
    }
    return result;
  } finally {
    active.delete(value);
  }
}

export function redact(value: unknown): unknown {
  return redactValue(value, new WeakSet());
}

function hashEntry(
  previousHash: string,
  entry: { ts: number; kind: string; ref_id: string | null; payload: unknown },
): string {
  return createHash('sha256')
    .update(previousHash, 'utf8')
    .update(canonical(entry), 'utf8')
    .digest('hex');
}

export function chainHead(database: SqliteDatabase): { seq: number; hash: string } {
  const row = database
    .prepare<[], HeadRow>('SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1')
    .get();
  return row ?? { seq: 0, hash: genesisHash };
}

export function appendAudit(
  database: SqliteDatabase,
  entry: AuditEntry,
  now: number,
): { seq: number; hash: string } {
  const append = database.transaction(() => {
    const head = chainHead(database);
    const payload = redact(entry.payload);
    const refId = entry.refId ?? null;
    const hash = hashEntry(head.hash, {
      ts: now,
      kind: entry.kind,
      ref_id: refId,
      payload,
    });
    const result = database
      .prepare(
        `INSERT INTO audit_log
          (ts, kind, ref_id, payload_json, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(now, entry.kind, refId, canonical(payload), head.hash, hash);
    return { seq: Number(result.lastInsertRowid), hash };
  });

  return append.immediate();
}

export function verifyChain(database: SqliteDatabase): VerifyChainResult {
  const rows = database
    .prepare<[], AuditRow>(
      `SELECT seq, ts, kind, ref_id, payload_json, prev_hash, hash
       FROM audit_log
       ORDER BY seq`,
    )
    .all();

  let expectedSeq = 1;
  let previousHash = genesisHash;
  for (const row of rows) {
    if (row.seq !== expectedSeq) {
      return { ok: false, firstBadSeq: expectedSeq, reason: 'sequence gap' };
    }
    if (row.prev_hash !== previousHash) {
      return { ok: false, firstBadSeq: row.seq, reason: 'previous hash mismatch' };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json) as unknown;
    } catch {
      return { ok: false, firstBadSeq: row.seq, reason: 'invalid payload JSON' };
    }

    let expectedHash: string;
    try {
      expectedHash = hashEntry(previousHash, {
        ts: row.ts,
        kind: row.kind,
        ref_id: row.ref_id,
        payload,
      });
    } catch {
      return { ok: false, firstBadSeq: row.seq, reason: 'invalid canonical payload' };
    }
    if (row.hash !== expectedHash) {
      return { ok: false, firstBadSeq: row.seq, reason: 'hash mismatch' };
    }

    previousHash = row.hash;
    expectedSeq += 1;
  }

  return { ok: true };
}
