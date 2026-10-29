import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createStore,
  openDatabase,
  openReadOnlyDatabase,
  runMigrations,
  type MessageInput,
  type SqliteDatabase,
  type TaskInput,
} from './index.js';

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

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'im-steward-store-'));
  temporaryDirectories.push(directory);
  return directory;
}

function trackedDatabase(filename: string): SqliteDatabase {
  const database = openDatabase(filename);
  openDatabases.push(database);
  return database;
}

function migratedDatabase(filename = join(temporaryDirectory(), 'state.sqlite')): SqliteDatabase {
  const database = trackedDatabase(filename);
  runMigrations(database, projectMigrations);
  return database;
}

function messageInput(overrides: Partial<MessageInput> = {}): MessageInput {
  return {
    platform: 'synthetic-im',
    msgId: 'message-1',
    convId: 'conversation-1',
    senderId: 'requester-1',
    senderIsBot: false,
    text: 'synthetic message',
    mentions: [],
    timestamp: 1_000,
    via: 'event',
    ingestedAt: 1_100,
    retentionUntil: 2_000,
    retainText: true,
    ...overrides,
  };
}

function taskInput(overrides: Partial<TaskInput> = {}): TaskInput {
  return {
    id: 'task-1',
    convId: 'conversation-1',
    requestIds: ['request-1'],
    state: 'RECEIVED',
    mode: 'shadow',
    createdAt: 1_000,
    idempotencyKey: 'idempotency-1',
    ...overrides,
  };
}

describe('runMigrations', () => {
  it('sorts migrations by filename, records them, and is idempotent', () => {
    const directory = join(temporaryDirectory(), 'migrations');
    mkdirSync(directory);
    writeFileSync(
      join(directory, '0002_second.sql'),
      "INSERT INTO migration_order (name) VALUES ('second');",
    );
    writeFileSync(
      join(directory, '0001_first.sql'),
      [
        'CREATE TABLE migration_order (position INTEGER PRIMARY KEY, name TEXT NOT NULL);',
        "INSERT INTO migration_order (name) VALUES ('first');",
      ].join('\n'),
    );
    writeFileSync(join(directory, 'README.md'), 'not a migration');
    const database = trackedDatabase(join(temporaryDirectory(), 'state.sqlite'));

    expect(runMigrations(database, directory)).toEqual([
      '0001_first.sql',
      '0002_second.sql',
    ]);
    expect(runMigrations(database, directory)).toEqual([]);
    expect(
      database.prepare('SELECT name FROM migration_order ORDER BY position').all(),
    ).toEqual([{ name: 'first' }, { name: 'second' }]);
    expect(
      database.prepare('SELECT name FROM schema_migrations ORDER BY name').all(),
    ).toEqual([{ name: '0001_first.sql' }, { name: '0002_second.sql' }]);
  });

  it('rolls back a failed migration and does not record it', () => {
    const directory = join(temporaryDirectory(), 'migrations');
    mkdirSync(directory);
    writeFileSync(
      join(directory, '0001_broken.sql'),
      'CREATE TABLE should_rollback (id INTEGER); INVALID SQL;',
    );
    const database = trackedDatabase(join(temporaryDirectory(), 'state.sqlite'));

    expect(() => runMigrations(database, directory)).toThrow();
    expect(
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get('should_rollback'),
    ).toBeUndefined();
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get(),
    ).toEqual({ count: 0 });
  });

  it('applies the repository migration repeatedly without side effects', () => {
    const database = trackedDatabase(join(temporaryDirectory(), 'state.sqlite'));

    expect(runMigrations(database, projectMigrations)).toEqual([
      '0001_init.sql',
      '0002_approval_responder.sql',
      '0003_reply_approval.sql',
      '0004_owner_clarification.sql',
    ]);
    expect(runMigrations(database, projectMigrations)).toEqual([]);
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get(),
    ).toEqual({ count: 4 });
  });
});

describe('openDatabase', () => {
  it('enables WAL, foreign keys, and a busy timeout', () => {
    const database = trackedDatabase(join(temporaryDirectory(), 'state.sqlite'));

    expect(database.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(database.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(database.pragma('busy_timeout', { simple: true })).toBeGreaterThan(0);
  });

  it('opens an existing database read-only and refuses to create a missing one', () => {
    const directory = temporaryDirectory();
    const filename = join(directory, 'state.sqlite');
    const writable = trackedDatabase(filename);
    runMigrations(writable, projectMigrations);
    writable.close();

    const readonly = openReadOnlyDatabase(filename);
    openDatabases.push(readonly);
    expect(
      readonly.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get(),
    ).toEqual({ count: 4 });
    expect(() => readonly.exec('CREATE TABLE forbidden (id INTEGER)')).toThrow();
    expect(() => openReadOnlyDatabase(join(directory, 'missing.sqlite'))).toThrow();
  });
});

describe('store repository', () => {
  it('records sandbox self-test reports for agent-run gating', () => {
    const database = migratedDatabase();
    const store = createStore(database);

    expect(
      store.recordSelfTest({
        ts: 1_000,
        provider: 'synthetic-provider',
        profile: 'secure-profile',
        resultsJson: '{"passed":true}',
        passed: true,
      }),
    ).toBe(1);
    expect(database.prepare('SELECT * FROM selftests').get()).toMatchObject({
      ts: 1_000,
      provider: 'synthetic-provider',
      profile: 'secure-profile',
      results_json: '{"passed":true}',
      passed: 1,
    });
  });

  it('deduplicates messages by platform and msg_id', () => {
    const database = migratedDatabase();
    const store = createStore(database);

    const first = store.insertMessage(messageInput());
    const duplicate = store.insertMessage(
      messageInput({ text: 'duplicate body must not replace the first' }),
    );

    expect(first).toEqual({ inserted: true, id: expect.any(Number) });
    expect(duplicate).toEqual({ inserted: false });
    expect(database.prepare('SELECT text FROM messages').get()).toEqual({
      text: 'synthetic message',
    });
  });

  it('stores no message body when the caller marks it as irrelevant', () => {
    const database = migratedDatabase();
    const store = createStore(database);

    store.insertMessage(messageInput({ retainText: false }));

    expect(database.prepare('SELECT text FROM messages').get()).toEqual({ text: null });
  });

  it('purges only expired messages and cascades to triage results', () => {
    const database = migratedDatabase();
    const store = createStore(database);
    const expired = store.insertMessage(
      messageInput({ msgId: 'expired', retentionUntil: 2_000 }),
    );
    const current = store.insertMessage(
      messageInput({ msgId: 'current', retentionUntil: 2_001 }),
    );
    if (!expired.inserted || !current.inserted) {
      throw new Error('synthetic messages must be inserted');
    }
    const insertTriage = database.prepare(
      'INSERT INTO triage_results (message_id, ts) VALUES (?, ?)',
    );
    insertTriage.run(expired.id, 1_500);
    insertTriage.run(current.id, 1_500);

    expect(store.purgeExpired(2_000)).toBe(1);
    expect(database.prepare('SELECT msg_id FROM messages').all()).toEqual([
      { msg_id: 'current' },
    ]);
    expect(database.prepare('SELECT message_id FROM triage_results').all()).toEqual([
      { message_id: current.id },
    ]);
  });

  it('upserts conversations by id', () => {
    const database = migratedDatabase();
    const store = createStore(database);

    store.upsertConversation({
      id: 'conversation-1',
      platform: 'synthetic-im',
      type: 'p2p',
      name: 'Before',
      pausedByOwner: false,
    });
    store.upsertConversation({
      id: 'conversation-1',
      platform: 'synthetic-im',
      type: 'group',
      name: 'After',
      pausedByOwner: true,
      cursor: 'cursor-2',
    });

    expect(
      database
        .prepare(
          'SELECT id, type, name, paused_by_owner, cursor FROM conversations WHERE id = ?',
        )
        .get('conversation-1'),
    ).toEqual({
      id: 'conversation-1',
      type: 'group',
      name: 'After',
      paused_by_owner: 1,
      cursor: 'cursor-2',
    });
  });

  it('enforces unique task idempotency keys', () => {
    const store = createStore(migratedDatabase());
    store.upsertConversation({
      id: 'conversation-1',
      platform: 'synthetic-im',
      type: 'p2p',
      pausedByOwner: false,
    });

    store.createTask(taskInput());

    expect(() =>
      store.createTask(taskInput({ id: 'task-2', idempotencyKey: 'idempotency-1' })),
    ).toThrow(/UNIQUE/u);
  });

  it('surfaces CHECK and foreign-key violations', () => {
    const database = migratedDatabase();
    const store = createStore(database);

    expect(() =>
      database
        .prepare(
          `INSERT INTO messages
            (platform, msg_id, conv_id, sender_id, ts, via, ingested_at, retention_until)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('synthetic-im', 'invalid-via', 'conversation-1', 'requester-1', 1, 'invalid', 1, 2),
    ).toThrow(/CHECK/u);
    expect(() => store.createTask(taskInput({ convId: 'missing-conversation' }))).toThrow(
      /FOREIGN KEY/u,
    );
  });

  it('prevents audit log updates and deletes', () => {
    const database = migratedDatabase();
    database
      .prepare(
        `INSERT INTO audit_log (ts, kind, payload_json, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(1, 'synthetic', '{}', '0'.repeat(64), '1'.repeat(64));

    expect(() => database.prepare('UPDATE audit_log SET kind = ?').run('changed')).toThrow(
      /append-only/u,
    );
    expect(() => database.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/u);
  });

  it('prevents an agent run without a passed sandbox self-test', () => {
    const database = migratedDatabase();
    const store = createStore(database);
    store.upsertConversation({
      id: 'conversation-1',
      platform: 'synthetic-im',
      type: 'p2p',
      pausedByOwner: false,
    });
    store.createTask(taskInput());
    const selftest = database
      .prepare(
        `INSERT INTO selftests (ts, provider, profile, results_json, passed)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(1, 'synthetic-sandbox', 'mac-local', '{}', 0);

    expect(() =>
      database
        .prepare(
          `INSERT INTO agent_runs
            (id, task_id, phase, adapter, sandbox_provider, selftest_id, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'run-1',
          'task-1',
          'plan',
          'synthetic-agent',
          'synthetic-sandbox',
          selftest.lastInsertRowid,
          1,
        ),
    ).toThrow(/INV-10/u);
  });

  it('supports writes from two connections without corruption', () => {
    const filename = join(temporaryDirectory(), 'state.sqlite');
    const firstDatabase = migratedDatabase(filename);
    const secondDatabase = trackedDatabase(filename);
    const firstStore = createStore(firstDatabase);
    const secondStore = createStore(secondDatabase);

    for (let index = 0; index < 50; index += 1) {
      const store = index % 2 === 0 ? firstStore : secondStore;
      expect(
        store.insertMessage(messageInput({ msgId: `message-${index}` })).inserted,
      ).toBe(true);
    }
    expect(
      secondStore.insertMessage(messageInput({ msgId: 'message-0' })),
    ).toEqual({ inserted: false });

    expect(firstDatabase.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({
      count: 50,
    });
    expect(firstDatabase.pragma('integrity_check', { simple: true })).toBe('ok');
  });
});
