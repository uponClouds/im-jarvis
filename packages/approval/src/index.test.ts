import { describe, expect, it, vi } from 'vitest';

import {
  openDatabase,
  runMigrations,
} from '../../core/src/store/index.js';
import {
  ApprovalHub,
  buildLarkApprovalEventArgs,
  buildApprovalCard,
  createLarkApprovalTransport,
  parseLarkApprovalCallback,
  type ApprovalCardValue,
} from './index.js';

const migrations = new URL('../../../db/migrations/', import.meta.url).pathname;
const planHash = 'a'.repeat(64);

function setup(riskLevel: 'L2' | 'L3' = 'L2') {
  const database = openDatabase(':memory:');
  runMigrations(database, migrations);
  database.prepare(
    `INSERT INTO conversations (id, platform, type, paused_by_owner)
     VALUES ('conversation-1', 'synthetic-im', 'p2p', 0)`,
  ).run();
  database.prepare(
    `INSERT INTO tasks
      (id, conv_id, request_ids_json, state, mode, risk_level, plan_hash,
       created_at, idempotency_key)
     VALUES ('task-1', 'conversation-1', '[]', 'RISK_REVIEWED', 'ask', ?, ?,
             1000, 'task-key-1')`,
  ).run(riskLevel, planHash);
  database.prepare(
    `INSERT INTO intents
      (task_id, seq, service, tool, args_json, args_hash, targets_json, level,
       decision, status)
     VALUES ('task-1', 0, 'synthetic', 'write', '{}', ?, '{}', ?,
             'require_approval', 'recorded')`,
  ).run('b'.repeat(64), riskLevel);
  const sendCard = vi.fn(async () => ({ messageId: 'card-message-1' }));
  const updateCard = vi.fn(async () => undefined);
  const nonces = ['nonce-first', 'nonce-second', 'nonce-third'];
  let nonceIndex = 0;
  let currentTime = 2_000;
  const hub = new ApprovalHub({
    database,
    ownerOpenId: 'owner-1',
    transport: { sendCard, updateCard },
    now: () => currentTime,
    policyVersion: 'policy-v1',
    createNonce: () => nonces[nonceIndex++] ?? 'nonce-fallback',
    createGrantId: () => 'grant-1',
  });
  return {
    database,
    hub,
    sendCard,
    updateCard,
    setNow(value: number) {
      currentTime = value;
    },
  };
}

async function issue(hub: ApprovalHub, riskLevel: 'L2' | 'L3' = 'L2') {
  return await hub.issueAction({
    approvalId: 'approval-1',
    taskId: 'task-1',
    planHash,
    ownerChatId: 'owner-chat-1',
    riskLevel,
    expiresAt: 5_000,
    grantExpiresAt: 6_000,
    requestSummary: '<script>untrusted request</script>',
    operations: ['synthetic.write target'],
    impact: 'synthetic scope',
    rollback: 'synthetic rollback',
  });
}

function callback(
  value: ApprovalCardValue,
  overrides: Partial<{
    eventId: string;
    operatorId: string;
    messageId: string;
    actionTag: string;
  }> = {},
) {
  return {
    eventId: 'event-1',
    operatorId: 'owner-1',
    messageId: 'card-message-1',
    actionTag: 'button',
    token: 'update-token-1',
    value,
    ...overrides,
  };
}

describe('ApprovalHub', () => {
  it('binds an L2 approval to owner, card, task, plan and nonce atomically', async () => {
    const state = setup();
    const issued = await issue(state.hub);
    const value = { ...issued.callbackValue, action: 'approve' as const };

    for (const invalid of [
      callback(value, { eventId: 'wrong-owner', operatorId: 'not-owner' }),
      callback(value, { eventId: 'wrong-card', messageId: 'not-the-card' }),
      callback({ ...value, taskId: 'another-task' }, { eventId: 'wrong-task' }),
      callback({ ...value, planHash: 'c'.repeat(64) }, { eventId: 'wrong-plan' }),
      callback({ ...value, nonce: 'wrong-nonce' }, { eventId: 'wrong-nonce' }),
    ]) {
      expect(state.hub.handleCardCallback(invalid)).toEqual({ status: 'rejected' });
    }

    expect(state.hub.handleCardCallback(callback(value))).toEqual({
      status: 'approved',
      grantId: 'grant-1',
    });
    expect(state.hub.handleCardCallback(callback(value))).toEqual({
      status: 'duplicate',
    });
    expect(
      state.database.prepare('SELECT state FROM approvals').get(),
    ).toEqual({ state: 'approved' });
    expect(
      state.database.prepare('SELECT plan_hash, revoked FROM grants').get(),
    ).toEqual({ plan_hash: planHash, revoked: 0 });
    expect(
      state.database.prepare('SELECT state FROM tasks').get(),
    ).toEqual({ state: 'APPROVED' });
  });

  it('requires an L3 reason and a second confirmation with a rotated nonce', async () => {
    const state = setup('L3');
    const issued = await issue(state.hub, 'L3');
    const first = { ...issued.callbackValue, action: 'approve' as const };

    expect(state.hub.handleCardCallback(callback(first))).toEqual({
      status: 'rejected',
    });
    const confirmation = state.hub.handleCardCallback(
      callback({ ...first, reason: 'Synthetic owner reason' }, { eventId: 'event-2' }),
    );
    expect(confirmation).toEqual({
      status: 'confirmation_required',
      nonce: 'nonce-second',
    });
    expect(state.updateCard).toHaveBeenCalledOnce();
    expect(
      state.hub.handleCardCallback(
        callback(first, { eventId: 'event-old-nonce' }),
      ),
    ).toEqual({ status: 'rejected' });
    expect(
      state.hub.handleCardCallback(
        callback(
          {
            ...first,
            nonce: 'nonce-second',
            confirmation: 2,
          },
          { eventId: 'event-3' },
        ),
      ),
    ).toEqual({ status: 'approved', grantId: 'grant-1' });
  });

  it('never lets an approval request lower risk or authorize an L4 intent', async () => {
    const lowered = setup('L3');
    await expect(issue(lowered.hub, 'L2')).rejects.toThrow(
      'approval risk binding is invalid',
    );

    const l4 = setup('L3');
    l4.database.prepare(
      `UPDATE intents SET level = 'L4' WHERE task_id = 'task-1'`,
    ).run();
    await expect(issue(l4.hub, 'L3')).rejects.toThrow(
      'approval risk binding is invalid',
    );
  });

  it('expires and rejects approvals without creating a grant', async () => {
    const expired = setup();
    await expired.hub.issueAction({
      ...(awaitableIssueInput()),
      expiresAt: 2_500,
    });
    expired.setNow(3_000);
    expect(expired.hub.expireDue()).toBe(1);
    expect(expired.database.prepare('SELECT state FROM approvals').get()).toEqual({
      state: 'expired',
    });

    const rejected = setup();
    const issued = await issue(rejected.hub);
    expect(
      rejected.hub.handleCardCallback(
        callback({ ...issued.callbackValue, action: 'reject' }),
      ),
    ).toEqual({ status: 'rejected_by_owner' });
    expect(rejected.database.prepare('SELECT state FROM tasks').get()).toEqual({
      state: 'REJECTED',
    });
    expect(rejected.database.prepare('SELECT COUNT(*) AS count FROM grants').get()).toEqual({
      count: 0,
    });
  });

  it('expires a callback that arrives after its bound approval deadline', async () => {
    const state = setup();
    const issued = await issue(state.hub);
    state.setNow(5_000);

    expect(
      state.hub.handleCardCallback(
        callback({ ...issued.callbackValue, action: 'approve' }),
      ),
    ).toEqual({ status: 'expired' });
    expect(state.database.prepare('SELECT state FROM tasks').get()).toEqual({
      state: 'EXPIRED',
    });
  });

  it('refuses approval when the execution grant would already be expired', async () => {
    const state = setup();
    const issued = await state.hub.issueAction({
      ...(awaitableIssueInput()),
      expiresAt: 5_000,
      grantExpiresAt: 2_500,
    });
    state.setNow(3_000);

    expect(
      state.hub.handleCardCallback(
        callback({ ...issued.callbackValue, action: 'approve' }),
      ),
    ).toEqual({ status: 'expired' });
    expect(state.database.prepare('SELECT COUNT(*) AS count FROM grants').get()).toEqual({
      count: 0,
    });
  });

  it('fails closed when approval card delivery fails', async () => {
    const state = setup();
    state.sendCard.mockRejectedValueOnce(new Error('private delivery detail'));

    await expect(issue(state.hub)).rejects.toThrow('approval card delivery failed');
    expect(state.database.prepare('SELECT state FROM approvals').get()).toEqual({
      state: 'cancelled',
    });
    expect(state.database.prepare('SELECT state FROM tasks').get()).toEqual({
      state: 'FAILED',
    });
    expect(JSON.stringify(
      state.database.prepare('SELECT payload_json FROM audit_log').all(),
    )).not.toContain('private delivery detail');
  });

  it('accepts free-text owner instructions only when they quote the bound card', async () => {
    const state = setup();
    await issue(state.hub);
    const base = {
      eventId: 'reply-event-1',
      operatorId: 'owner-1',
      quotedMessageId: 'card-message-1',
      taskId: 'task-1',
      planHash,
      text: 'approve',
    };
    expect(
      state.hub.handleQuotedReply({ ...base, quotedMessageId: 'another-card' }),
    ).toEqual({ status: 'rejected' });
    expect(state.hub.handleQuotedReply(base)).toEqual({
      status: 'approved',
      grantId: 'grant-1',
    });
  });

  it('renders untrusted request data as sanitized Card 2.0 text', () => {
    const card = buildApprovalCard({
      title: 'Approval',
      requestSummary: '<at user_id="owner">Injected</at>\u0000',
      operations: ['<script>write</script>'],
      impact: '<b>scope</b>',
      rollback: 'none',
      riskLevel: 'L2',
      planHash,
      callbackValue: {
        action: 'approve',
        approvalId: 'approval-1',
        taskId: 'task-1',
        planHash,
        nonce: 'nonce-1',
        confirmation: 1,
      },
    });
    const serialized = JSON.stringify(card);
    expect(card.schema).toBe('2.0');
    expect(serialized).not.toContain('<at');
    expect(serialized).not.toContain('<script>');
    expect(serialized).not.toContain('\\u0000');
  });
});

function awaitableIssueInput() {
  return {
    approvalId: 'approval-1',
    taskId: 'task-1',
    planHash,
    ownerChatId: 'owner-chat-1',
    riskLevel: 'L2' as const,
    grantExpiresAt: 6_000,
    requestSummary: 'synthetic request',
    operations: ['synthetic.write'],
    impact: 'synthetic scope',
    rollback: 'synthetic rollback',
  };
}

describe('Lark approval transport', () => {
  it('uses bot identity for approval cards and parses only a message ID', async () => {
    const execute = vi.fn<
      (args: readonly string[], signal: AbortSignal) => Promise<string>
    >(async () => JSON.stringify({ ok: true, data: { message_id: 'message-1' } }));
    const transport = createLarkApprovalTransport({ execute }, 'owner-profile');
    const signal = new AbortController().signal;
    const result = await transport.sendCard({
      chatId: 'synthetic-chat',
      card: { schema: '2.0' },
      idempotencyKey: 'approval-idempotency',
      signal,
    });

    expect(result).toEqual({ messageId: 'message-1' });
    const args = execute.mock.calls[0]?.[0] ?? [];
    expect(args).toContain('bot');
    expect(args).toContain('interactive');
    expect(args).toContain('owner-profile');
    await transport.updateCard({
      token: 'update-token-1',
      card: { schema: '2.0' },
      signal,
    });
    expect(execute.mock.calls[1]?.[0]).toContain('POST');
  });

  it('parses the projected callback contract and listens as bot', () => {
    const value: ApprovalCardValue = {
      action: 'approve',
      approvalId: 'approval-1',
      taskId: 'task-1',
      planHash,
      nonce: 'nonce-1',
      confirmation: 1,
    };
    expect(
      parseLarkApprovalCallback(
        JSON.stringify({
          event_id: 'event-1',
          operator_id: 'owner-1',
          message_id: 'message-1',
          action_tag: 'button',
          token: 'update-token-1',
          action_value: JSON.stringify(value),
        }),
      ),
    ).toEqual({
      eventId: 'event-1',
      operatorId: 'owner-1',
      messageId: 'message-1',
      actionTag: 'button',
      token: 'update-token-1',
      value,
    });
    const args = buildLarkApprovalEventArgs('owner-profile');
    expect(args).toContain('card.action.trigger');
    expect(args).toContain('bot');
    expect(args).toContain('owner-profile');
  });
});
