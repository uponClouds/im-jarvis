import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../../core/src/store/index.js';
import { LarkConnector } from './connector.js';
import { parseHistoryPage } from './normalize.js';
import { SqliteLarkPollStore } from './store.js';
import type { LarkCliTransport } from './cli.js';

const databases: SqliteDatabase[] = [];
const migrations = fileURLToPath(
  new URL('../../../../db/migrations/', import.meta.url),
);

afterEach(() => {
  for (const database of databases.splice(0)) {
    if (database.open) database.close();
  }
});

function database(): SqliteDatabase {
  const value = openDatabase(':memory:');
  databases.push(value);
  runMigrations(value, migrations);
  return value;
}

function historyPage(
  messages: Array<Record<string, unknown>>,
  hasMore = false,
  pageToken?: string,
): string {
  return JSON.stringify({
    ok: true,
    data: {
      items: messages,
      has_more: hasMore,
      ...(pageToken === undefined ? {} : { page_token: pageToken }),
    },
  });
}

function rawMessage(id: string, timestamp: string): Record<string, unknown> {
  return {
    message_id: id,
    chat_id: 'oc_synthetic_chat',
    msg_type: 'text',
    create_time: timestamp,
    sender: { id: 'ou_synthetic_sender', sender_type: 'user' },
    body: { content: `{"text":"${id} body"}` },
  };
}

function transport(outputs: string[], args: string[][]): LarkCliTransport {
  return {
    async execute(command) {
      args.push([...command]);
      const output = outputs.shift();
      if (output === undefined) throw new Error('synthetic transport exhausted');
      return output;
    },
    stream() {
      return async function* () {}();
    },
  };
}

describe('LarkConnector reliable polling', () => {
  it('paginates, deduplicates and advances its cursor only after one DB transaction', async () => {
    const sqlite = database();
    const commands: string[][] = [];
    const connector = new LarkConnector({
      profile: 'synthetic-profile',
      transport: transport(
        [
          historyPage(
            [
              rawMessage('om_synthetic_a', '1792922400'),
              rawMessage('om_synthetic_b', '1792922401'),
            ],
            true,
            'synthetic-page-2',
          ),
          historyPage([
            rawMessage('om_synthetic_b', '1792922401'),
            rawMessage('om_synthetic_c', '1792922402'),
          ]),
        ],
        commands,
      ),
      store: new SqliteLarkPollStore(sqlite, {
        now: () => 1_792_922_500_000,
        retainText: true,
        retentionMs: 60_000,
      }),
    });

    const result = await connector.poll({
        conversationId: 'oc_synthetic_chat',
        conversationType: 'group',
        initialSinceMs: 1_792_922_400_000,
        untilMs: 1_792_922_500_000,
        signal: new AbortController().signal,
      });
    expect(result).toMatchObject({
      fetchedCount: 4,
      uniqueCount: 3,
      insertedCount: 3,
      rejectedCount: 0,
      cursorMs: 1_792_922_500_000,
    });
    expect(result.messages.map((message) => message.messageId)).toEqual([
      'om_synthetic_a',
      'om_synthetic_b',
      'om_synthetic_c',
    ]);
    expect(commands).toHaveLength(2);
    const secondParamsIndex = commands[1]?.indexOf('--params') ?? -1;
    expect(JSON.parse(commands[1]?.[secondParamsIndex + 1] ?? '{}')).toMatchObject({
      page_token: 'synthetic-page-2',
    });
    expect(
      sqlite
        .prepare('SELECT msg_id FROM messages ORDER BY msg_id')
        .all(),
    ).toEqual([
      { msg_id: 'om_synthetic_a' },
      { msg_id: 'om_synthetic_b' },
      { msg_id: 'om_synthetic_c' },
    ]);
    expect(
      sqlite
        .prepare('SELECT cursor FROM conversations WHERE id = ?')
        .get('oc_synthetic_chat'),
    ).toEqual({ cursor: '{"version":1,"timestampMs":1792922500000}' });
  });

  it('re-reads a one-second overlap and relies on message ID deduplication', async () => {
    const sqlite = database();
    const commands: string[][] = [];
    const store = new SqliteLarkPollStore(sqlite, {
      now: () => 1_792_922_600_000,
      retainText: false,
      retentionMs: 60_000,
    });
    const first = new LarkConnector({
      profile: 'synthetic-profile',
      transport: transport(
        [historyPage([rawMessage('om_synthetic_a', '1792922400')])],
        commands,
      ),
      store,
    });
    await first.poll({
      conversationId: 'oc_synthetic_chat',
      conversationType: 'p2p',
      initialSinceMs: 1_792_922_400_000,
      untilMs: 1_792_922_500_000,
      signal: new AbortController().signal,
    });
    const second = new LarkConnector({
      profile: 'synthetic-profile',
      transport: transport(
        [
          historyPage([
            rawMessage('om_synthetic_a', '1792922400'),
            rawMessage('om_synthetic_b', '1792922500'),
          ]),
        ],
        commands,
      ),
      store,
    });

    const result = await second.poll({
        conversationId: 'oc_synthetic_chat',
        conversationType: 'p2p',
        initialSinceMs: 0,
        untilMs: 1_792_922_600_000,
        signal: new AbortController().signal,
      });
    expect(result).toMatchObject({ insertedCount: 1, uniqueCount: 2 });
    expect(result.messages.map((message) => message.messageId)).toEqual([
      'om_synthetic_b',
    ]);
    const paramsIndex = commands[1]?.indexOf('--params') ?? -1;
    expect(JSON.parse(commands[1]?.[paramsIndex + 1] ?? '{}')).toMatchObject({
      start_time: '1792922499',
      end_time: '1792922600',
    });
    expect(sqlite.prepare('SELECT text FROM messages ORDER BY msg_id').all()).toEqual([
      { text: null },
      { text: null },
    ]);
  });

  it('does not persist messages or advance the cursor after a page failure', async () => {
    const sqlite = database();
    let calls = 0;
    const failing: LarkCliTransport = {
      async execute() {
        calls += 1;
        if (calls === 1) {
          return historyPage(
            [rawMessage('om_synthetic_a', '1792922400')],
            true,
            'synthetic-next',
          );
        }
        throw new Error('synthetic page failure');
      },
      stream() {
        return async function* () {}();
      },
    };
    const connector = new LarkConnector({
      profile: 'synthetic-profile',
      transport: failing,
      store: new SqliteLarkPollStore(sqlite, {
        now: () => 1_792_922_500_000,
        retainText: true,
        retentionMs: 60_000,
      }),
    });

    await expect(
      connector.poll({
        conversationId: 'oc_synthetic_chat',
        conversationType: 'group',
        initialSinceMs: 1_792_922_400_000,
        untilMs: 1_792_922_500_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('synthetic page failure');
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({
      count: 0,
    });
    expect(
      sqlite.prepare('SELECT COUNT(*) AS count FROM conversations').get(),
    ).toEqual({ count: 0 });
  });

  it('uses an inclusive timestamp boundary for owner activity', async () => {
    const sqlite = database();
    const connector = new LarkConnector({
      profile: 'synthetic-profile',
      transport: transport(
        [
          historyPage([
            {
              ...rawMessage('om_synthetic_owner', '1792922400'),
              sender: { id: 'ou_synthetic_owner', sender_type: 'user' },
            },
          ]),
          historyPage([
            {
              ...rawMessage('om_synthetic_owner', '1792922400'),
              sender: { id: 'ou_synthetic_owner', sender_type: 'user' },
            },
          ]),
        ],
        [],
      ),
      store: new SqliteLarkPollStore(sqlite, {
        now: () => 1_792_922_500_000,
        retainText: false,
        retentionMs: 60_000,
      }),
    });

    await expect(
      connector.ownerActivity({
        conversationId: 'oc_synthetic_chat',
        ownerId: 'ou_synthetic_owner',
        sinceMs: 1_792_922_400_000,
        untilMs: 1_792_922_500_000,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ active: true, lastActiveAt: 1_792_922_400_000 });
    await expect(
      connector.ownerActivity({
        conversationId: 'oc_synthetic_chat',
        ownerId: 'ou_synthetic_owner',
        sinceMs: 1_792_922_400_001,
        untilMs: 1_792_922_500_000,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ active: false, lastActiveAt: null });
  });

  it('bounds pagination and leaves durable state unchanged at the limit', async () => {
    const sqlite = database();
    const connector = new LarkConnector({
      maxPages: 1,
      profile: 'synthetic-profile',
      transport: transport(
        [
          historyPage(
            [rawMessage('om_synthetic_a', '1792922400')],
            true,
            'synthetic-next',
          ),
        ],
        [],
      ),
      store: new SqliteLarkPollStore(sqlite, {
        now: () => 1_792_922_500_000,
        retainText: true,
        retentionMs: 60_000,
      }),
    });

    await expect(
      connector.poll({
        conversationId: 'oc_synthetic_chat',
        conversationType: 'group',
        initialSinceMs: 1_792_922_400_000,
        untilMs: 1_792_922_500_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('page limit exceeded');
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({
      count: 0,
    });
  });

  it('rolls back a mismatched batch and rejects backward or damaged cursors', () => {
    const sqlite = database();
    const store = new SqliteLarkPollStore(sqlite, {
      now: () => 1_792_922_500_000,
      retainText: true,
      retentionMs: 60_000,
    });
    const message = parseHistoryPage(
      historyPage([rawMessage('om_synthetic_a', '1792922400')]),
      'poll',
    ).messages[0]!;

    expect(() =>
      store.commitPoll({
        conversationId: 'oc_other_chat',
        conversationType: 'group',
        cursorMs: 1_792_922_500_000,
        messages: [message],
      }),
    ).toThrow('conversation mismatch');
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({
      count: 0,
    });
    expect(
      sqlite.prepare('SELECT COUNT(*) AS count FROM conversations').get(),
    ).toEqual({ count: 0 });

    expect(
      store.commitPoll({
        conversationId: 'oc_synthetic_chat',
        conversationType: 'group',
        cursorMs: 1_792_922_500_000,
        messages: [message],
      }),
    ).toBe(1);
    expect(() =>
      store.commitPoll({
        conversationId: 'oc_synthetic_chat',
        conversationType: 'group',
        cursorMs: 1_792_922_499_999,
        messages: [],
      }),
    ).toThrow('cannot move backwards');
    sqlite
      .prepare('UPDATE conversations SET cursor = ? WHERE id = ?')
      .run('damaged-cursor', 'oc_synthetic_chat');
    expect(() => store.cursor('oc_synthetic_chat')).toThrow(
      'stored Lark cursor is invalid',
    );
  });

  it('rejects invalid connector limits and time ranges', async () => {
    const sqlite = database();
    const store = new SqliteLarkPollStore(sqlite, {
      now: () => 1_792_922_500_000,
      retainText: false,
      retentionMs: 60_000,
    });
    const base = {
      profile: 'synthetic-profile',
      store,
      transport: transport([], []),
    };
    expect(() => new LarkConnector({ ...base, maxPages: 0 })).toThrow(
      'page limit',
    );
    expect(() => new LarkConnector({ ...base, overlapMs: 999 })).toThrow(
      'overlap',
    );
    const connector = new LarkConnector(base);
    await expect(
      connector.ownerActivity({
        conversationId: 'oc_synthetic_chat',
        ownerId: 'ou_synthetic_owner',
        sinceMs: 2,
        untilMs: 1,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('range is invalid');
  });
});
