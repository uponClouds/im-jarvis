import { describe, expect, it, vi } from 'vitest';

import { ReplyApprovalHub, type ApprovalTransport } from '../../approval/src/index.js';
import { InstanceLease } from '../../core/src/lease/index.js';
import { openDatabase, runMigrations } from '../../core/src/store/index.js';
import { Responder } from '../../responder/src/index.js';
import { ReplyApprovalController } from './reply-approval-controller.js';

const migrations = new URL('../../../db/migrations/', import.meta.url).pathname;

async function setup(input: {
  ownerActive?: boolean;
  mode?: 'ask' | 'auto';
  enabled?: boolean;
  send?: () => Promise<{ messageId: string }>;
  update?: ApprovalTransport['updateCard'];
} = {}) {
  const database = openDatabase(':memory:');
  runMigrations(database, migrations);
  database.prepare(
    `INSERT INTO conversations (id, platform, type, paused_by_owner)
     VALUES ('conversation-1', 'synthetic-im', 'p2p', 0)`,
  ).run();
  database.prepare(
    `INSERT INTO messages
      (platform, msg_id, conv_id, sender_id, sender_is_bot, text, mentions_json,
       ts, via, ingested_at, retention_until)
     VALUES ('synthetic-im', 'request-message-1', 'conversation-1',
             'requester-1', 0, 'Synthetic request', '[]', 1000, 'poll', 1000, 9000)`,
  ).run();
  database.prepare(
    `INSERT INTO tasks
      (id, conv_id, request_ids_json, state, mode, risk_level, plan_hash,
       created_at, idempotency_key)
     VALUES ('task-1', 'conversation-1', '["request-message-1"]',
             'REPLY_DECISION', ?, 'L1', ?, 1000, 'task-key-1')`,
  ).run(input.mode ?? 'ask', 'a'.repeat(64));
  database.prepare(
    `INSERT INTO replies (id, task_id, draft, state, created_at)
     VALUES ('reply-1', 'task-1', 'Synthetic approved reply', 'drafted', 1000)`,
  ).run();
  const updateCard = vi.fn<ApprovalTransport['updateCard']>(input.update ?? (async () => undefined));
  const approvalHub = new ReplyApprovalHub({
    database,
    ownerOpenId: 'owner-1',
    transport: {
      sendCard: vi.fn(async () => ({ messageId: 'approval-card-1' })),
      updateCard,
    },
    now: () => 2_000,
    policyVersion: 'policy-v1',
    createNonce: () => 'nonce-1',
  });
  const issued = await approvalHub.issueReply({
    approvalId: 'approval-1',
    taskId: 'task-1',
    replyId: 'reply-1',
    expiresAt: 10_000,
    requestSummary: 'Synthetic request',
  });
  const lease = new InstanceLease(
    database,
    { holder: 'instance-1', host: 'synthetic-host', profile: 'mac-local' },
    10_000,
  );
  lease.tryAcquire(2_000);
  const sendCard = vi.fn(input.send ?? (async () => ({ messageId: 'sent-reply-1' })));
  const responder = new Responder({
    enabled: input.enabled ?? true,
    database,
    lease,
    ownerActivity: {
      check: vi.fn(async () => input.ownerActive ?? false),
    },
    transport: { sendCard },
    now: () => 2_000,
    ownerActivityWindowMs: 900_000,
    loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
    mark: 'Agent Reply',
    createIdempotencyKey: () => 'send-key-1',
  });
  const controller = new ReplyApprovalController({
    approvalHub,
    database,
    responder,
  });
  return { controller, database, issued, sendCard, updateCard };
}

function callbackLine(
  callbackValue: Awaited<ReturnType<ReplyApprovalHub['issueReply']>>['callbackValue'],
  action: 'approve' | 'reject',
): string {
  return JSON.stringify({
    event_id: `${action}-event-1`,
    operator_id: 'owner-1',
    message_id: 'approval-card-1',
    action_tag: 'button',
    token: 'update-token-1',
    action_value: JSON.stringify({ ...callbackValue, action }),
  });
}

describe('ReplyApprovalController', () => {
  function expectCardState(state: Awaited<ReturnType<typeof setup>>, label: string) {
    const update = state.updateCard.mock.calls.at(-1)?.[0];
    expect(update?.token).toBe('update-token-1');
    expect(JSON.stringify(update?.card)).toContain(label);
    const card = update?.card as {
      body: { elements: Array<{ columns?: Array<{ elements: Array<{ tag: string; disabled?: boolean }> }> }> };
    };
    const buttons = card.body.elements.flatMap((element) => element.columns ?? [])
      .flatMap((column) => column.elements).filter((element) => element.tag === 'button');
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => button.disabled === true)).toBe(true);
  }

  it('updates the card only after a confirmed send and disables both actions', async () => {
    let finish!: (result: { messageId: string }) => void;
    const state = await setup({
      send: () => new Promise((resolve) => { finish = resolve; }),
    });
    try {
      const sending = state.controller.handleLine(callbackLine(state.issued.callbackValue, 'approve'),
        new AbortController().signal);
      await vi.waitFor(() => expect(state.sendCard).toHaveBeenCalledOnce());
      expect(state.updateCard).not.toHaveBeenCalled();
      finish({ messageId: 'sent-reply-1' });
      await expect(sending).resolves.toEqual({ status: 'sent', messageId: 'sent-reply-1' });
      expectCardState(state, '已发送');
      expect(state.database.prepare('SELECT state FROM replies').get()).toEqual({ state: 'sent' });
    } finally { state.database.close(); }
  });

  it('keeps a successful send committed when the card update fails and never resends', async () => {
    const state = await setup({ update: async () => { throw new Error('private callback token'); } });
    const line = callbackLine(state.issued.callbackValue, 'approve');
    try {
      await expect(state.controller.handleLine(line, new AbortController().signal))
        .resolves.toEqual({ status: 'sent', messageId: 'sent-reply-1' });
      expect(state.database.prepare('SELECT state FROM replies').get()).toEqual({ state: 'sent' });
      const audit = state.database.prepare(
        `SELECT payload_json FROM audit_log WHERE kind = 'reply.approval_card_update_failed'`,
      ).all();
      expect(audit).toHaveLength(1);
      expect(JSON.stringify(audit)).not.toContain('private callback token');
      await expect(state.controller.handleLine(line, new AbortController().signal))
        .resolves.toEqual({ status: 'duplicate' });
      expect(state.sendCard).toHaveBeenCalledOnce();
    } finally { state.database.close(); }
  });

  it('disables actions and shows manual verification when sending is uncertain', async () => {
    const state = await setup({ send: async () => { throw new Error('synthetic network loss'); } });
    try {
      await expect(state.controller.handleLine(callbackLine(state.issued.callbackValue, 'approve'),
        new AbortController().signal)).resolves.toEqual({ status: 'uncertain' });
      expectCardState(state, '需人工核实');
      expect(JSON.stringify(state.updateCard.mock.calls)).not.toContain('已发送');
    } finally { state.database.close(); }
  });

  it.each(['discard', 'expired'] as const)('updates terminal cards without sending: %s', async (status) => {
    const state = await setup();
    try {
      if (status === 'expired') state.database.prepare('UPDATE approvals SET expires_at = 2000').run();
      await state.controller.handleLine(callbackLine(state.issued.callbackValue,
        status === 'discard' ? 'reject' : 'approve'), new AbortController().signal);
      expect(state.sendCard).not.toHaveBeenCalled();
      expectCardState(state, status === 'discard' ? '已放弃' : '已过期');
    } finally { state.database.close(); }
  });

  it('ignores forged terminal-card refreshes from a different owner or card', async () => {
    const state = await setup();
    try {
      const line = callbackLine(state.issued.callbackValue, 'approve');
      await state.controller.handleLine(line, new AbortController().signal);
      const updateCount = state.updateCard.mock.calls.length;
      for (const change of [{ operator_id: 'not-owner' }, { message_id: 'wrong-card' },
        { action_value: JSON.stringify({ ...state.issued.callbackValue, nonce: 'wrong-nonce' }) }]) {
        await state.controller.handleLine(JSON.stringify({ ...JSON.parse(line) as object, ...change }),
          new AbortController().signal);
      }
      expect(state.updateCard).toHaveBeenCalledTimes(updateCount);
      expect(state.sendCard).toHaveBeenCalledOnce();
    } finally { state.database.close(); }
  });

  it('does not display a changed draft under an already-consumed approval hash', async () => {
    const state = await setup();
    try {
      const line = callbackLine(state.issued.callbackValue, 'approve');
      await state.controller.handleLine(line, new AbortController().signal);
      const updates = state.updateCard.mock.calls.length;
      state.database.prepare(`UPDATE replies SET draft = 'Changed synthetic draft'`).run();
      await state.controller.handleLine(line, new AbortController().signal);
      expect(state.updateCard).toHaveBeenCalledTimes(updates);
      expect(state.sendCard).toHaveBeenCalledOnce();
    } finally { state.database.close(); }
  });

  it('preserves a completed send if its callback does not contain an update token', async () => {
    const state = await setup();
    try {
      const event = JSON.parse(callbackLine(state.issued.callbackValue, 'approve')) as Record<string, unknown>;
      delete event.token;
      await expect(state.controller.handleLine(JSON.stringify(event), new AbortController().signal))
        .resolves.toEqual({ status: 'sent', messageId: 'sent-reply-1' });
      expect(state.updateCard).not.toHaveBeenCalled();
      expect(state.database.prepare('SELECT state FROM replies').get()).toEqual({ state: 'sent' });
      expect(state.database.prepare(`SELECT payload_json FROM audit_log
        WHERE kind = 'reply.approval_card_update_failed'`).get())
        .toEqual({ payload_json: expect.stringContaining('missing_token') });
    } finally { state.database.close(); }
  });

  it('shows an unsent failure when the responder is disabled', async () => {
    const state = await setup({ enabled: false });
    try {
      await expect(state.controller.handleLine(callbackLine(state.issued.callbackValue, 'approve'),
        new AbortController().signal)).resolves.toEqual({ status: 'disabled' });
      expect(state.sendCard).not.toHaveBeenCalled();
      expectCardState(state, '未发送 · 处理失败');
      expect(state.database.prepare('SELECT state FROM tasks').get()).toEqual({ state: 'FAILED' });
    } finally { state.database.close(); }
  });

  it('keeps resolved names and Chinese controls when refreshing the result card', async () => {
    const state = await setup();
    try {
      state.database.prepare('UPDATE messages SET text = ?, mentions_json = ?').run(
        '请查看 @_user_1', JSON.stringify([{ key: '@_user_1', id: 'owner-1', name: '合成主人' }]),
      );
      await state.controller.handleLine(callbackLine(state.issued.callbackValue, 'approve'),
        new AbortController().signal);
      const card = JSON.stringify(state.updateCard.mock.calls.at(-1)?.[0]?.card);
      expect(card).toContain('请查看 @合成主人');
      expect(card).not.toContain('@_user_1');
      expect(card).toContain('同意并发送');
      expect(card).toContain('不发送');
      expectCardState(state, '已发送');
    } finally { state.database.close(); }
  });

  it('sends exactly once as the owner after a valid Bot card approval', async () => {
    const state = await setup();

    await expect(state.controller.handleLine(
      callbackLine(state.issued.callbackValue, 'approve'),
      new AbortController().signal,
    )).resolves.toEqual({ status: 'sent', messageId: 'sent-reply-1' });

    expect(state.sendCard).toHaveBeenCalledOnce();
    expect(state.database.prepare(
      `SELECT state FROM tasks WHERE id = 'task-1'`,
    ).get()).toEqual({ state: 'DONE' });
    await expect(state.controller.handleLine(
      callbackLine(state.issued.callbackValue, 'approve'),
      new AbortController().signal,
    )).resolves.toEqual({ status: 'duplicate' });
    expect(state.sendCard).toHaveBeenCalledOnce();
  });

  it('lets a bound owner approval authorize sending during the active window', async () => {
    const state = await setup({ ownerActive: true });

    await expect(state.controller.handleLine(
      callbackLine(state.issued.callbackValue, 'approve'),
      new AbortController().signal,
    )).resolves.toEqual({ status: 'sent', messageId: 'sent-reply-1' });

    expect(state.sendCard).toHaveBeenCalledOnce();
    expect(state.database.prepare(
      `SELECT state FROM tasks WHERE id = 'task-1'`,
    ).get()).toEqual({ state: 'DONE' });
    expect(state.database.prepare(
      `SELECT COUNT(*) AS count FROM audit_log
       WHERE kind = 'reply.owner_active_approved'`,
    ).get()).toEqual({ count: 1 });
  });

  it('dispatches an active auto-mode downgrade after bound owner approval', async () => {
    const state = await setup({ ownerActive: true, mode: 'auto' });

    await expect(state.controller.handleLine(
      callbackLine(state.issued.callbackValue, 'approve'),
      new AbortController().signal,
    )).resolves.toEqual({ status: 'sent', messageId: 'sent-reply-1' });

    expect(state.sendCard).toHaveBeenCalledOnce();
  });

  it('does not send when the owner discards the draft', async () => {
    const state = await setup();

    await expect(state.controller.handleLine(
      callbackLine(state.issued.callbackValue, 'reject'),
      new AbortController().signal,
    )).resolves.toEqual({ status: 'rejected_by_owner' });
    expect(state.sendCard).not.toHaveBeenCalled();
    expect(state.database.prepare(
      `SELECT state FROM replies WHERE id = 'reply-1'`,
    ).get()).toEqual({ state: 'rejected' });
  });

  it('ignores malformed callback data without exposing it to the responder', async () => {
    const state = await setup();
    await expect(state.controller.handleLine(
      '{"malformed":"private synthetic callback"}',
      new AbortController().signal,
    )).resolves.toEqual({ status: 'rejected' });
    expect(state.sendCard).not.toHaveBeenCalled();
  });
});
