import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase, runMigrations, type SqliteDatabase } from '../store/index.js';
import { appendAudit, chainHead, redact, verifyChain } from './index.js';

const genesisHash = '0'.repeat(64);
const projectMigrations = fileURLToPath(
  new URL('../../../../db/migrations/', import.meta.url),
);

const temporaryDirectories: string[] = [];
const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    if (database.open) {
      database.close();
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function auditDatabase(): SqliteDatabase {
  const directory = mkdtempSync(join(tmpdir(), 'im-steward-audit-'));
  temporaryDirectories.push(directory);
  const database = openDatabase(join(directory, 'state.sqlite'));
  openDatabases.push(database);
  runMigrations(database, projectMigrations);
  return database;
}

function appendThree(database: SqliteDatabase): void {
  appendAudit(database, { kind: 'first', payload: { value: 1 } }, 1_000);
  appendAudit(
    database,
    { kind: 'second', refId: 'reference-2', payload: { value: 2 } },
    2_000,
  );
  appendAudit(database, { kind: 'third', payload: { value: 3 } }, 3_000);
}

describe('audit hash chain', () => {
  it('accepts an empty chain and exposes the genesis head', () => {
    const database = auditDatabase();

    expect(verifyChain(database)).toEqual({ ok: true });
    expect(chainHead(database)).toEqual({ seq: 0, hash: genesisHash });
  });

  it('appends linked entries and verifies the complete chain', () => {
    const database = auditDatabase();

    appendThree(database);

    const rows = database
      .prepare('SELECT seq, prev_hash, hash FROM audit_log ORDER BY seq')
      .all() as Array<{ seq: number; prev_hash: string; hash: string }>;
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ seq: 1, prev_hash: genesisHash });
    expect(rows[1]?.prev_hash).toBe(rows[0]?.hash);
    expect(rows[2]?.prev_hash).toBe(rows[1]?.hash);
    expect(verifyChain(database)).toEqual({ ok: true });
    expect(chainHead(database)).toEqual({ seq: 3, hash: rows[2]?.hash });
  });

  it('produces the same hash for the same entry and timestamp', () => {
    const first = auditDatabase();
    const second = auditDatabase();
    const entry = {
      kind: 'deterministic',
      refId: 'reference-1',
      payload: { z: 2, a: 'e\u0301' },
    };

    expect(appendAudit(first, entry, 1_000).hash).toBe(
      appendAudit(second, entry, 1_000).hash,
    );
  });

  it('reports the first entry whose payload was modified', () => {
    const database = auditDatabase();
    appendThree(database);
    database.exec('DROP TRIGGER trg_audit_no_update');
    database
      .prepare('UPDATE audit_log SET payload_json = ? WHERE seq = ?')
      .run('{"value":200}', 2);

    expect(verifyChain(database)).toEqual({
      ok: false,
      firstBadSeq: 2,
      reason: 'hash mismatch',
    });
  });

  it('detects a deleted middle entry', () => {
    const database = auditDatabase();
    appendThree(database);
    database.exec('DROP TRIGGER trg_audit_no_delete');
    database.prepare('DELETE FROM audit_log WHERE seq = ?').run(2);

    expect(verifyChain(database)).toEqual({
      ok: false,
      firstBadSeq: 2,
      reason: 'sequence gap',
    });
  });

  it('detects reordered entries', () => {
    const database = auditDatabase();
    appendThree(database);
    database.exec('DROP TRIGGER trg_audit_no_update');
    const swap = database.transaction(() => {
      database.prepare('UPDATE audit_log SET seq = -1 WHERE seq = 1').run();
      database.prepare('UPDATE audit_log SET seq = 1 WHERE seq = 2').run();
      database.prepare('UPDATE audit_log SET seq = 2 WHERE seq = -1').run();
    });
    swap();

    expect(verifyChain(database)).toEqual({
      ok: false,
      firstBadSeq: 1,
      reason: 'previous hash mismatch',
    });
  });

  it('reports malformed stored payload JSON instead of throwing', () => {
    const database = auditDatabase();
    appendAudit(database, { kind: 'first', payload: {} }, 1_000);
    database.exec('DROP TRIGGER trg_audit_no_update');
    database.prepare('UPDATE audit_log SET payload_json = ? WHERE seq = 1').run('{');

    expect(verifyChain(database)).toEqual({
      ok: false,
      firstBadSeq: 1,
      reason: 'invalid payload JSON',
    });
  });

  it('never stores message text or token-like strings', () => {
    const database = auditDatabase();
    const fakeToken = ['sk', 'abcdefghijklmnopqrstuvwxyz'].join('-');
    const messageText = 'synthetic confidential body';

    appendAudit(
      database,
      {
        kind: 'redacted',
        payload: {
          text: messageText,
          note: `prefix ${fakeToken} suffix`,
        },
      },
      1_000,
    );

    const row = database.prepare('SELECT payload_json FROM audit_log').get() as {
      payload_json: string;
    };
    expect(row.payload_json).not.toContain(messageText);
    expect(row.payload_json).not.toContain(fakeToken);
    expect(JSON.parse(row.payload_json)).toEqual({
      note: 'prefix [REDACTED] suffix',
      text: `[TEXT len=${messageText.length}]`,
    });
  });
});

describe('redact', () => {
  it('redacts sensitive keys, nested arrays, token patterns, and message bodies', () => {
    const apiSecret = ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWX'].join('_');
    const cloudKey = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
    const privateKeyHeader = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
    const bearer = ['Bear', 'er ', 'abcdefghijklmnopqrstuvwx'].join('');

    expect(
      redact({
        apiToken: apiSecret,
        PASSWORD: 'synthetic password',
        nested: [
          { Cookie: 'synthetic cookie' },
          `${cloudKey} ${privateKeyHeader} ${bearer}`,
        ],
        body: 'hello',
        CONTENT: '世界',
      }),
    ).toEqual({
      apiToken: '[REDACTED]',
      PASSWORD: '[REDACTED]',
      nested: [
        { Cookie: '[REDACTED]' },
        '[REDACTED] [REDACTED] [REDACTED]',
      ],
      body: '[TEXT len=5]',
      CONTENT: '[TEXT len=2]',
    });
  });

  it('replaces circular references without throwing', () => {
    const value: Record<string, unknown> = { safe: true };
    value.self = value;

    expect(redact(value)).toEqual({ safe: true, self: '[CIRCULAR]' });
  });
});
