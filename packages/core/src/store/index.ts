import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

export interface MessageInput {
  platform: string;
  msgId: string;
  convId: string;
  threadId?: string | null;
  senderId: string;
  senderIsBot?: boolean;
  senderTenant?: string | null;
  text?: string | null;
  mentions?: readonly unknown[];
  timestamp: number;
  via: 'poll' | 'event';
  editedAt?: number | null;
  recalledAt?: number | null;
  ingestedAt: number;
  retentionUntil: number;
  retainText: boolean;
}

export type InsertMessageResult =
  | { inserted: true; id: number }
  | { inserted: false };

export interface ConversationInput {
  id: string;
  platform: string;
  type: 'p2p' | 'group';
  name?: string | null;
  modeOverride?: 'shadow' | 'ask' | 'auto' | null;
  pausedByOwner: boolean;
  cursor?: string | null;
  ownerLastActiveAt?: number | null;
}

export interface TaskInput {
  id: string;
  convId: string;
  requestIds: readonly string[];
  skill?: string | null;
  state: string;
  mode: 'shadow' | 'ask' | 'auto';
  riskLevel?: 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | null;
  planHash?: string | null;
  createdAt: number;
  deadline?: number | null;
  idempotencyKey: string;
}

export interface SelfTestRecordInput {
  ts: number;
  provider: string;
  profile: string;
  resultsJson: string;
  passed: boolean;
}

export interface Store {
  insertMessage(input: MessageInput): InsertMessageResult;
  purgeExpired(now: number): number;
  upsertConversation(input: ConversationInput): void;
  createTask(input: TaskInput): void;
  recordSelfTest(input: SelfTestRecordInput): number;
}

interface MigrationRow {
  name: string;
}

function migrationNames(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((left, right) => {
      if (left < right) {
        return -1;
      }
      if (left > right) {
        return 1;
      }
      return 0;
    });
}

export function openDatabase(filename: string): SqliteDatabase {
  const database = new Database(filename);
  try {
    database.pragma('journal_mode = WAL');
    database.pragma('foreign_keys = ON');
    database.pragma('busy_timeout = 5000');
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function openReadOnlyDatabase(filename: string): SqliteDatabase {
  const database = new Database(filename, { fileMustExist: true, readonly: true });
  try {
    database.pragma('foreign_keys = ON');
    database.pragma('busy_timeout = 5000');
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function runMigrations(database: SqliteDatabase, directory: string): string[] {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const applied = new Set(
    database
      .prepare<[], MigrationRow>('SELECT name FROM schema_migrations')
      .all()
      .map((row) => row.name),
  );
  const pending = migrationNames(directory).filter((name) => !applied.has(name));
  const record = database.prepare(
    'INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)',
  );

  const applyPending = database.transaction(() => {
    for (const name of pending) {
      database.exec(readFileSync(join(directory, name), 'utf8'));
      record.run(name, Date.now());
    }
  });
  applyPending.immediate();

  return pending;
}

export function createStore(database: SqliteDatabase): Store {
  const insertMessage = database.prepare(`
    INSERT INTO messages (
      platform,
      msg_id,
      conv_id,
      thread_id,
      sender_id,
      sender_is_bot,
      sender_tenant,
      text,
      mentions_json,
      ts,
      via,
      edited_at,
      recalled_at,
      ingested_at,
      retention_until
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, msg_id) DO NOTHING
  `);
  const deleteExpired = database.prepare(
    'DELETE FROM messages WHERE retention_until <= ?',
  );
  const upsertConversation = database.prepare(`
    INSERT INTO conversations (
      id,
      platform,
      type,
      name,
      mode_override,
      paused_by_owner,
      cursor,
      owner_last_active_ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      platform = excluded.platform,
      type = excluded.type,
      name = excluded.name,
      mode_override = excluded.mode_override,
      paused_by_owner = excluded.paused_by_owner,
      cursor = excluded.cursor,
      owner_last_active_ts = excluded.owner_last_active_ts
  `);
  const insertTask = database.prepare(`
    INSERT INTO tasks (
      id,
      conv_id,
      request_ids_json,
      skill,
      state,
      mode,
      risk_level,
      plan_hash,
      created_at,
      deadline,
      idempotency_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertSelfTest = database.prepare(`
    INSERT INTO selftests (
      ts,
      provider,
      profile,
      results_json,
      passed
    ) VALUES (?, ?, ?, ?, ?)
  `);

  return {
    insertMessage(input) {
      const result = insertMessage.run(
        input.platform,
        input.msgId,
        input.convId,
        input.threadId ?? null,
        input.senderId,
        input.senderIsBot === true ? 1 : 0,
        input.senderTenant ?? null,
        input.retainText ? (input.text ?? null) : null,
        JSON.stringify(input.mentions ?? []),
        input.timestamp,
        input.via,
        input.editedAt ?? null,
        input.recalledAt ?? null,
        input.ingestedAt,
        input.retentionUntil,
      );
      if (result.changes === 0) {
        return { inserted: false };
      }
      return { inserted: true, id: Number(result.lastInsertRowid) };
    },

    purgeExpired(now) {
      return deleteExpired.run(now).changes;
    },

    upsertConversation(input) {
      upsertConversation.run(
        input.id,
        input.platform,
        input.type,
        input.name ?? null,
        input.modeOverride ?? null,
        input.pausedByOwner ? 1 : 0,
        input.cursor ?? null,
        input.ownerLastActiveAt ?? null,
      );
    },

    createTask(input) {
      insertTask.run(
        input.id,
        input.convId,
        JSON.stringify(input.requestIds),
        input.skill ?? null,
        input.state,
        input.mode,
        input.riskLevel ?? null,
        input.planHash ?? null,
        input.createdAt,
        input.deadline ?? null,
        input.idempotencyKey,
      );
    },

    recordSelfTest(input) {
      const inserted = insertSelfTest.run(
        input.ts,
        input.provider,
        input.profile,
        input.resultsJson,
        input.passed ? 1 : 0,
      );
      return Number(inserted.lastInsertRowid);
    },
  };
}
