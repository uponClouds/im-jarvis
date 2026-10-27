import type { SqliteDatabase } from '../../../core/src/store/index.js';
import type {
  LarkConversationType,
  NormalizedLarkMessage,
} from './types.js';

export interface PollCommitInput {
  conversationId: string;
  conversationType: LarkConversationType;
  cursorMs: number;
  messages: readonly NormalizedLarkMessage[];
}

export interface LarkPollStore {
  cursor(conversationId: string): number | undefined;
  hasMessage(platform: string, messageId: string): boolean;
  commitPoll(input: PollCommitInput): number;
}

export interface SqliteLarkPollStoreOptions {
  now: () => number;
  retentionMs: number;
  retainText: boolean;
}

interface CursorRow {
  cursor: string | null;
}

interface StoredCursor {
  version: 1;
  timestampMs: number;
}

function safeTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function encodeCursor(timestampMs: number): string {
  return JSON.stringify({ version: 1, timestampMs });
}

function decodeCursor(value: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('stored Lark cursor is invalid');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as Partial<StoredCursor>).version !== 1
  ) {
    throw new Error('stored Lark cursor is invalid');
  }
  const timestampMs = (parsed as Partial<StoredCursor>).timestampMs;
  if (
    typeof timestampMs !== 'number' ||
    !Number.isSafeInteger(timestampMs) ||
    timestampMs < 0
  ) {
    throw new Error('stored Lark cursor is invalid');
  }
  return timestampMs;
}

export class SqliteLarkPollStore implements LarkPollStore {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly options: SqliteLarkPollStoreOptions,
  ) {
    safeTimestamp(options.retentionMs, 'retention duration');
  }

  cursor(conversationId: string): number | undefined {
    const row = this.database
      .prepare<[string], CursorRow>(
        'SELECT cursor FROM conversations WHERE id = ?',
      )
      .get(conversationId);
    return row?.cursor === null || row?.cursor === undefined
      ? undefined
      : decodeCursor(row.cursor);
  }

  hasMessage(platform: string, messageId: string): boolean {
    return this.database.prepare<[string, string], { found: number }>(
      `SELECT 1 AS found FROM messages WHERE platform = ? AND msg_id = ?`,
    ).get(platform, messageId) !== undefined;
  }

  commitPoll(input: PollCommitInput): number {
    safeTimestamp(input.cursorMs, 'poll cursor');
    const ingestedAt = safeTimestamp(this.options.now(), 'ingest timestamp');
    const retentionUntil = ingestedAt + this.options.retentionMs;
    if (!Number.isSafeInteger(retentionUntil)) {
      throw new RangeError('message retention timestamp exceeds safe range');
    }
    const upsertConversation = this.database.prepare(`
      INSERT INTO conversations (
        id,
        platform,
        type,
        name,
        mode_override,
        paused_by_owner,
        cursor,
        owner_last_active_ts
      ) VALUES (?, 'lark', ?, NULL, NULL, 0, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor
    `);
    const insertMessage = this.database.prepare(`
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
      ) VALUES ('lark', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, msg_id) DO NOTHING
    `);
    const commit = this.database.transaction((): number => {
      const current = this.cursor(input.conversationId);
      if (current !== undefined && input.cursorMs < current) {
        throw new Error('Lark cursor cannot move backwards');
      }
      let insertedCount = 0;
      for (const message of input.messages) {
        if (
          message.platform !== 'lark' ||
          message.conversationId !== input.conversationId
        ) {
          throw new Error('poll batch conversation mismatch');
        }
        const inserted = insertMessage.run(
          message.messageId,
          message.conversationId,
          message.threadId ?? message.rootId,
          message.senderId,
          message.senderIsBot ? 1 : 0,
          message.senderTenant,
          this.options.retainText ? message.text : null,
          JSON.stringify(message.mentions),
          message.timestamp,
          message.via,
          message.editedAt,
          message.recalledAt,
          ingestedAt,
          retentionUntil,
        );
        insertedCount += inserted.changes;
      }
      upsertConversation.run(
        input.conversationId,
        input.conversationType,
        encodeCursor(input.cursorMs),
      );
      return insertedCount;
    });
    return commit.immediate();
  }
}
