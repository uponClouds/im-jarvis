import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IngestBatch } from '../../core/src/ingest/index.js';
import { openDatabase, runMigrations, type SqliteDatabase } from '../../core/src/store/index.js';
import { OwnerClarificationHub } from './clarification.js';
import type { ApprovalTransport } from './index.js';

const databases: SqliteDatabase[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
function setup() {
  const database = openDatabase(':memory:'); databases.push(database);
  runMigrations(database, new URL('../../../db/migrations/', import.meta.url).pathname);
  database.exec(`INSERT INTO conversations (id,platform,type) VALUES ('conversation-1','lark','group');
    INSERT INTO tasks (id,conv_id,request_ids_json,state,mode,risk_level,created_at,idempotency_key)
    VALUES ('task-1','conversation-1','["message-1"]','NEEDS_INFO','auto','L2',1000,'key-1')`);
  let now = 2000;
  const transport: ApprovalTransport = {
    sendCard: vi.fn(async () => ({ messageId: 'card-1' })), updateCard: vi.fn(async () => {}),
  };
  const hub = new OwnerClarificationHub({ database, transport, ownerOpenId: 'owner-1',
    now: () => now, createNonce: () => 'synthetic-nonce' });
  const batch: IngestBatch = { key: 'batch', openedAt: 1000, dueAt: 1000, messages: [{
    platform: 'lark', messageId: 'message-1', conversationId: 'conversation-1', conversationType: 'group',
    senderId: 'requester-1', senderIsBot: false, senderTenant: null, messageType: 'text',
    text: '合成项目现在顺利吗？', mentions: [], timestamp: 1000,
  }] };
  const issue = (clarificationId = 'clarification-1') => hub.issue({ clarificationId, taskId: 'task-1', batch,
    question: '合成项目目前进展如何？哪些信息可以回复对方？', expiresAt: 10000,
    retentionUntil: 20000, signal: new AbortController().signal });
  const line = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    event_id: 'event-1', operator_id: 'owner-1', message_id: 'card-1', action_tag: 'button',
    action_name: 'owner_info_submit_synthetic-nonce', token: 'synthetic-update',
    form_value: JSON.stringify({ owner_answer: '已完成联调，明天验收。' }), ...overrides,
  });
  return { database, hub, transport, issue, line, advance: (time = 11000) => { now = time; } };
}

describe('private owner clarification', () => {
  it('privately asks the owner using a form, never creates a sendable reply or grant', async () => {
    const state = setup(); await state.issue();
    expect(state.transport.sendCard).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner-1' }));
    const input = vi.mocked(state.transport.sendCard).mock.calls[0]![0];
    expect(input).not.toHaveProperty('chatId');
    expect(JSON.stringify(input.card)).toContain('补充并继续');
    expect(JSON.stringify(input.card)).not.toContain('同意并发送');
    expect(input.idempotencyKey.length).toBeLessThanOrEqual(50);
    expect(state.database.prepare('SELECT COUNT(*) AS count FROM replies').get()).toEqual({ count: 0 });
    expect(state.database.prepare('SELECT COUNT(*) AS count FROM grants').get()).toEqual({ count: 0 });
  });

  it('accepts an authenticated, card-bound answer once and refreshes the form without sending', async () => {
    const state = setup(); await state.issue();
    expect(await state.hub.handleLine(state.line(), new AbortController().signal)).toBe(true);
    expect(state.database.prepare('SELECT state,answer FROM owner_clarifications').get())
      .toEqual({ state: 'answered', answer: '已完成联调，明天验收。' });
    await state.hub.handleLine(state.line({ form_value: '{"owner_answer":"不要覆盖"}' }), new AbortController().signal);
    expect(state.database.prepare('SELECT answer FROM owner_clarifications').get()).toEqual({ answer: '已完成联调，明天验收。' });
    expect(JSON.stringify(vi.mocked(state.transport.updateCard).mock.calls[0]![0].card)).toContain('已收到补充');
    expect(state.database.prepare('SELECT state FROM tasks').get()).toEqual({ state: 'NEEDS_INFO' });
    const audit = JSON.stringify(state.database.prepare('SELECT payload_json FROM audit_log').all());
    expect(audit).not.toContain('已完成联调'); expect(audit).not.toContain('合成项目');
  });

  it.each([
    { operator_id: 'attacker' }, { message_id: 'foreign-card' }, { action_tag: 'input' },
    { action_name: 'owner_info_submit_foreign' }, { form_value: 'invalid' },
    { form_value: '{"owner_answer":""}' }, { form_value: JSON.stringify({ owner_answer: 'x'.repeat(1001) }) },
  ])('rejects forged, malformed or unbound answers: %j', async (overrides) => {
    const state = setup(); await state.issue();
    await state.hub.handleLine(state.line(overrides), new AbortController().signal);
    expect(state.database.prepare('SELECT state,answer FROM owner_clarifications').get()).toEqual({ state: 'pending', answer: null });
    expect(state.transport.updateCard).not.toHaveBeenCalled();
  });

  it('expires unanswered questions, ignores late answers and clears retained content', async () => {
    const state = setup(); await state.issue(); state.advance(); state.hub.expireDue();
    await state.hub.handleLine(state.line(), new AbortController().signal);
    expect(state.database.prepare('SELECT state,answer FROM owner_clarifications').get()).toEqual({ state: 'expired', answer: null });
    expect(state.database.prepare('SELECT state FROM tasks').get()).toEqual({ state: 'CANCELLED' });
  });

  it('honors kill switches and task cancellation before accepting supplements', async () => {
    const state = setup(); await state.issue();
    state.database.exec("INSERT INTO settings (key,value) VALUES ('kill_switch','on')");
    await state.hub.handleLine(state.line(), new AbortController().signal);
    expect(state.database.prepare('SELECT answer FROM owner_clarifications').get()).toEqual({ answer: null });
  });

  it('cancels without requiring an answer and disables the form', async () => {
    const state = setup(); await state.issue();
    await state.hub.handleLine(state.line({ action_name: 'owner_info_cancel_synthetic-nonce', form_value: '' }), new AbortController().signal);
    expect(state.database.prepare('SELECT state FROM tasks').get()).toEqual({ state: 'CANCELLED' });
    expect(state.database.prepare('SELECT state,answer FROM owner_clarifications').get()).toEqual({ state: 'cancelled', answer: null });
    const updated = JSON.stringify(vi.mocked(state.transport.updateCard).mock.calls[0]![0].card);
    expect(updated).toContain('已取消'); expect(updated).toContain('"disabled":true');
  });

  it('clears all private question, answer and request bodies at retention expiry', async () => {
    const state = setup(); await state.issue();
    await state.hub.handleLine(state.line(), new AbortController().signal);
    state.advance(21000); state.hub.expireDue();
    expect(state.database.prepare('SELECT request_json,question,answer,state FROM owner_clarifications').get())
      .toEqual({ request_json: '{}', question: '', answer: null, state: 'expired' });
  });

  it('records ambiguous delivery without retrying, even if the original error contains private data', async () => {
    const state = setup();
    vi.mocked(state.transport.sendCard).mockRejectedValue(new Error('PRIVATE_DELIVERY_ERROR'));
    await expect(state.issue()).rejects.toThrow('could not be confirmed');
    await expect(state.issue('clarification-2')).rejects.toThrow();
    expect(state.transport.sendCard).toHaveBeenCalledOnce();
    expect(state.database.prepare('SELECT state FROM owner_clarifications').get()).toEqual({ state: 'uncertain' });
    expect(JSON.stringify(state.database.prepare('SELECT payload_json FROM audit_log').all())).not.toContain('PRIVATE_DELIVERY_ERROR');
  });

  it('keeps the accepted answer when a card update fails', async () => {
    const state = setup(); await state.issue();
    vi.mocked(state.transport.updateCard).mockRejectedValue(new Error('PRIVATE_UPDATE_ERROR'));
    await state.hub.handleLine(state.line(), new AbortController().signal);
    expect(state.database.prepare('SELECT state FROM owner_clarifications').get()).toEqual({ state: 'answered' });
    const audit = JSON.stringify(state.database.prepare('SELECT kind,payload_json FROM audit_log').all());
    expect(audit).toContain('owner_info.card_refresh_failed'); expect(audit).not.toContain('PRIVATE_UPDATE_ERROR');
  });

  it('rejects tampered question snapshots and other workflows', async () => {
    const state = setup(); await state.issue();
    expect(await state.hub.handleLine('invalid json', new AbortController().signal)).toBe(false);
    expect(await state.hub.handleLine('{}', new AbortController().signal)).toBe(false);
    state.database.exec("UPDATE owner_clarifications SET question = 'tampered'");
    await state.hub.handleLine(state.line(), new AbortController().signal);
    expect(state.database.prepare('SELECT state,answer FROM owner_clarifications').get()).toEqual({ state: 'pending', answer: null });
  });

  it('does not send private questions for shadow, forbidden or cancelled tasks', async () => {
    const state = setup(); state.database.exec("UPDATE tasks SET mode = 'shadow'");
    await expect(state.issue()).rejects.toThrow('not allowed');
    state.database.exec("UPDATE tasks SET mode = 'ask',risk_level = 'L4'");
    await expect(state.issue()).rejects.toThrow('not allowed');
    state.database.exec("UPDATE tasks SET risk_level = 'L1',state = 'CANCELLED'");
    await expect(state.issue()).rejects.toThrow('not allowed');
    expect(state.transport.sendCard).not.toHaveBeenCalled();
  });

  it('rejects a question snapshot belonging to another request or conversation', async () => {
    const state = setup();
    state.database.exec("UPDATE tasks SET request_ids_json = '[\"foreign-request\"]'");
    await expect(state.issue()).rejects.toThrow('not allowed');
    expect(state.transport.sendCard).not.toHaveBeenCalled();
  });
});
