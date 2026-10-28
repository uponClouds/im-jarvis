import { describe, expect, it, vi } from 'vitest';

import { InstanceLease } from '../../core/src/lease/index.js';
import {
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../core/src/store/index.js';
import {
  Responder,
  buildReplyCard,
  createLarkResponderTransport,
} from './index.js';

const migrations = new URL('../../../db/migrations/', import.meta.url).pathname;

function insertReply(
  database: SqliteDatabase,
  index = 1,
  createdAt = 1_000,
  taskState = 'REPLY_DECISION',
  mode: 'ask' | 'auto' = 'ask',
): void {
  database.prepare(
    `INSERT INTO tasks
      (id, conv_id, request_ids_json, state, mode, risk_level, created_at,
       idempotency_key)
     VALUES (?, 'conversation-1', '[]', ?, ?, 'L1', ?, ?)`,
  ).run(`task-${index}`, taskState, mode, createdAt, `task-key-${index}`);
  database.prepare(
    `INSERT INTO replies (id, task_id, draft, state, created_at)
     VALUES (?, ?, 'Synthetic reply', 'approved', ?)`,
  ).run(`reply-${index}`, `task-${index}`, createdAt);
}

function setup(input: {
  enabled?: boolean;
  ownerActive?: boolean;
  transportError?: boolean;
  acquireLease?: boolean;
  now?: number;
  mode?: 'ask' | 'auto';
} = {}) {
  const database = openDatabase(':memory:');
  runMigrations(database, migrations);
  database.prepare(
    `INSERT INTO conversations (id, platform, type, paused_by_owner)
     VALUES ('conversation-1', 'synthetic-im', 'p2p', 0)`,
  ).run();
  insertReply(database, 1, 1_000, 'REPLY_DECISION', input.mode ?? 'ask');
  const now = input.now ?? 2_000;
  const lease = new InstanceLease(
    database,
    { holder: 'instance-1', host: 'synthetic-host', profile: 'mac-local' },
    10_000,
  );
  if (input.acquireLease ?? true) lease.tryAcquire(now);
  const ownerActivity = vi.fn<
    (
      conversationId: string,
      sinceMs: number,
      untilMs: number,
      signal: AbortSignal,
    ) => Promise<boolean>
  >(async () => input.ownerActive ?? false);
  const sendCard = vi.fn<
    (sendInput: {
      chatId: string;
      card: unknown;
      idempotencyKey: string;
      signal: AbortSignal;
    }) => Promise<{ messageId: string }>
  >(async () => {
    expect(database.prepare(`SELECT state FROM replies WHERE id = 'reply-1'`).get()).toEqual({
      state: 'sending',
    });
    if (input.transportError === true) throw new Error('private transport detail');
    return { messageId: 'sent-message-1' };
  });
  let id = 0;
  const responder = new Responder({
    enabled: input.enabled ?? true,
    database,
    lease,
    ownerActivity: { check: ownerActivity },
    transport: { sendCard },
    now: () => now,
    ownerActivityWindowMs: 900_000,
    loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
    mark: 'Agent Reply',
    createIdempotencyKey: () => `send-key-${++id}`,
  });
  return { database, responder, ownerActivity, sendCard };
}

describe('Responder', () => {
  it('keeps all sending disabled unless local configuration explicitly enables it', async () => {
    const state = setup({ enabled: false });

    await expect(
      state.responder.send({
        taskId: 'task-1',
        replyId: 'reply-1',
        conversationId: 'conversation-1',
        requesterIsBot: false,
        text: 'Synthetic reply',
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ status: 'disabled' });
    expect(state.ownerActivity).not.toHaveBeenCalled();
    expect(state.sendCard).not.toHaveBeenCalled();
  });

  it('writes the ledger under a live lease before one user-identity card send', async () => {
    const state = setup();
    state.database.prepare(
      `UPDATE replies SET created_at = NULL WHERE id = 'reply-1'`,
    ).run();
    const result = await state.responder.send({
      taskId: 'task-1',
      replyId: 'reply-1',
      conversationId: 'conversation-1',
      requesterIsBot: false,
      text: 'Synthetic answer\nAgent Reply',
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ status: 'sent', messageId: 'sent-message-1' });
    expect(state.ownerActivity).toHaveBeenCalledWith(
      'conversation-1',
      0,
      2_000,
      expect.any(AbortSignal),
    );
    expect(state.sendCard).toHaveBeenCalledOnce();
    const card = state.sendCard.mock.calls[0]?.[0]?.card;
    const serialized = JSON.stringify(card);
    expect(serialized.match(/Agent Reply/gu)).toHaveLength(1);
    expect(state.database.prepare(
      `SELECT state, sent_as, sent_msg_id, send_attempts, created_at
       FROM replies WHERE id = 'reply-1'`,
    ).get()).toEqual({
      state: 'sent',
      sent_as: 'owner',
      sent_msg_id: 'sent-message-1',
      send_attempts: 1,
      created_at: 2_000,
    });
    expect(state.database.prepare(`SELECT state FROM tasks WHERE id = 'task-1'`).get()).toEqual({
      state: 'DONE',
    });
  });

  it('dispatches a reply directly from an approved ask-mode callback', async () => {
    const state = setup();
    state.database.prepare(
      `UPDATE tasks SET state = 'AWAITING_REPLY_APPROVAL' WHERE id = 'task-1'`,
    ).run();

    await expect(state.responder.send({
      taskId: 'task-1',
      replyId: 'reply-1',
      conversationId: 'conversation-1',
      requesterIsBot: false,
      text: 'Approved synthetic answer',
      signal: new AbortController().signal,
    })).resolves.toEqual({ status: 'sent', messageId: 'sent-message-1' });
    expect(state.database.prepare(
      `SELECT state FROM tasks WHERE id = 'task-1'`,
    ).get()).toEqual({ state: 'DONE' });
  });

  it('does not send when owner activity exists at the inclusive window boundary', async () => {
    const state = setup({ ownerActive: true, now: 900_000 });
    const result = await state.responder.send({
      taskId: 'task-1',
      replyId: 'reply-1',
      conversationId: 'conversation-1',
      requesterIsBot: false,
      text: 'Synthetic answer',
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ status: 'owner_active' });
    expect(state.ownerActivity).toHaveBeenCalledWith(
      'conversation-1',
      0,
      900_000,
      expect.any(AbortSignal),
    );
    expect(state.sendCard).not.toHaveBeenCalled();
    expect(state.database.prepare(
      `SELECT state FROM tasks WHERE id = 'task-1'`,
    ).get()).toEqual({ state: 'DONE' });
  });

  it('does not treat an awaiting task without a bound approval as owner authorization', async () => {
    const state = setup({ ownerActive: true, now: 900_000 });
    state.database.prepare(
      `UPDATE tasks SET state = 'AWAITING_REPLY_APPROVAL' WHERE id = 'task-1'`,
    ).run();

    await expect(state.responder.send({
      taskId: 'task-1',
      replyId: 'reply-1',
      conversationId: 'conversation-1',
      requesterIsBot: false,
      text: 'Synthetic answer',
      signal: new AbortController().signal,
    })).resolves.toEqual({ status: 'owner_active' });

    expect(state.sendCard).not.toHaveBeenCalled();
  });

  it('leaves an active auto reply ready for approval downgrade', async () => {
    const state = setup({ ownerActive: true, mode: 'auto' });

    await expect(state.responder.send({
      taskId: 'task-1',
      replyId: 'reply-1',
      conversationId: 'conversation-1',
      requesterIsBot: false,
      text: 'Synthetic answer',
      signal: new AbortController().signal,
    })).resolves.toEqual({ status: 'owner_active' });

    expect(state.database.prepare(
      `SELECT state FROM tasks WHERE id = 'task-1'`,
    ).get()).toEqual({ state: 'REPLY_DECISION' });
    expect(state.database.prepare(
      `SELECT state FROM replies WHERE id = 'reply-1'`,
    ).get()).toEqual({ state: 'approved' });
    expect(state.sendCard).not.toHaveBeenCalled();
  });

  it('marks an unknown send outcome UNCERTAIN and never automatically replays it', async () => {
    const state = setup({ transportError: true });
    const input = {
      taskId: 'task-1',
      replyId: 'reply-1',
      conversationId: 'conversation-1',
      requesterIsBot: false,
      text: 'Synthetic answer',
      signal: new AbortController().signal,
    };

    await expect(state.responder.send(input)).resolves.toEqual({ status: 'uncertain' });
    await expect(state.responder.send(input)).resolves.toEqual({
      status: 'uncertain_no_replay',
    });
    expect(state.sendCard).toHaveBeenCalledOnce();
    expect(state.database.prepare(`SELECT state FROM tasks WHERE id = 'task-1'`).get()).toEqual({
      state: 'UNCERTAIN',
    });
    expect(JSON.stringify(
      state.database.prepare('SELECT payload_json FROM audit_log').all(),
    )).not.toContain('private transport detail');
  });

  it('rejects sending when the instance does not hold the lease', async () => {
    const state = setup({ acquireLease: false });
    const result = await state.responder.send({
      taskId: 'task-1',
      replyId: 'reply-1',
      conversationId: 'conversation-1',
      requesterIsBot: false,
      text: 'Synthetic answer',
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ status: 'lease_inactive' });
    expect(state.sendCard).not.toHaveBeenCalled();
  });

  it('pauses bot loops after the configured reply count', async () => {
    const state = setup({ now: 500_000 });
    for (let index = 2; index <= 5; index += 1) {
      insertReply(state.database, index, 499_000 + index);
      state.database.prepare(
        `UPDATE replies SET state = 'sent', sent_as = 'owner', sent_msg_id = ?
         WHERE id = ?`,
      ).run(`prior-message-${index}`, `reply-${index}`);
    }

    const result = await state.responder.send({
      taskId: 'task-1',
      replyId: 'reply-1',
      conversationId: 'conversation-1',
      requesterIsBot: true,
      text: 'Synthetic answer',
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ status: 'loop_paused', until: 2_300_000 });
    expect(state.sendCard).not.toHaveBeenCalled();
  });

  it('rejects secrets and sanitizes card markup before transport', () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const syntheticSecret = `sk-${'abcdefghijklmnop'}`;
      expect(() => buildReplyCard(syntheticSecret, 'Agent Reply')).toThrow(
        'reply content rejected',
      );
    }
    expect(() =>
      buildReplyCard('I commit to approve this payment.', 'Agent Reply'),
    ).toThrow('reply content rejected');
    const card = buildReplyCard('<at user_id="owner">hello</at>', 'Agent Reply');
    expect(JSON.stringify(card)).not.toContain('<at');
    expect(card.schema).toBe('2.0');
  });
});

describe('Lark responder transport', () => {
  it('uses user identity and Card 2.0 for replies', async () => {
    const execute = vi.fn<
      (args: readonly string[], signal: AbortSignal) => Promise<string>
    >(async () => JSON.stringify({ ok: true, data: { message_id: 'message-1' } }));
    const transport = createLarkResponderTransport({ execute }, 'owner-profile');
    const result = await transport.sendCard({
      chatId: 'synthetic-chat',
      card: { schema: '2.0' },
      idempotencyKey: 'reply-idempotency',
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ messageId: 'message-1' });
    const args = execute.mock.calls[0]?.[0] ?? [];
    expect(args).toContain('user');
    expect(args).toContain('interactive');
    expect(args).toContain('owner-profile');
  });
});
