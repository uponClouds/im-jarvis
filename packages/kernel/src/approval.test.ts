import { describe, expect, it } from 'vitest';
import { buildClarifyCard, buildReadCard, buildReplyApprovalCard, buildResolvedCard, clarifyInputName, readHash, replyHash, reviseInputName, verifyCardAction, verifyFeedback } from './approval.ts';
import type { ApprovalRecord } from './store.ts';
import type { CardAction } from './types.ts';

const owner = 'ou_test_owner';

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: 'a1',
    taskId: 't1',
    kind: 'reply',
    status: 'pending',
    hash: 'h1',
    nonce: 'n1',
    payload: { draft: 'ok', replyToMessageId: null, level: 1, reasons: [], summary: 's' },
    cardMessageId: 'om_card',
    cardSynced: true,
    createdAt: 0,
    expiresAt: 100,
    decidedAt: null,
    feedback: null,
    relook: null,
    ...overrides,
  };
}

describe('verifyFeedback', () => {
  const tap = (value: Record<string, string> = {}, overrides: Partial<CardAction> = {}) => action(overrides, { verb: 'feedback', option: '1', ...value });
  const check = (record: ApprovalRecord, by: CardAction) => verifyFeedback({ action: by, approval: record, ownerId: owner });

  it('takes a reason only from the owner, once, on the rejected reply\'s own card', () => {
    const rejected = approval({ status: 'rejected' });
    expect(check(rejected, tap())).toEqual({ ok: true, code: 'empty' });
    expect(check(rejected, tap({}, { operatorId: 'ou_test_other' }))).toEqual({ ok: false, reason: 'not_owner' });
    expect(check(rejected, tap({}, { cardMessageId: 'om_other' }))).toEqual({ ok: false, reason: 'card_mismatch' });
    expect(check(rejected, tap({ nonce: 'n2' }))).toEqual({ ok: false, reason: 'binding_mismatch' });
    for (const option of ['9', '-1', '', '1x']) expect(check(rejected, tap({ option }))).toEqual({ ok: false, reason: 'invalid_option' });
    expect(check(approval({ status: 'rejected', feedback: 'empty' }), tap())).toEqual({ ok: false, reason: 'already_given' });
    // It is no way around a pending approval, nor onto another kind of card.
    expect(check(approval(), tap())).toEqual({ ok: false, reason: 'invalid_verb' });
    expect(check(approval({ status: 'rejected', kind: 'action' }), tap())).toEqual({ ok: false, reason: 'invalid_verb' });
    expect(verifyCardAction({ action: tap(), approval: approval(), ownerId: owner, now: 1 })).toEqual({ ok: false, reason: 'invalid_verb' });
  });
});

function action(overrides: Partial<CardAction> = {}, value: Record<string, string> = {}): CardAction {
  return {
    eventId: 'e1',
    operatorId: owner,
    cardMessageId: 'om_card',
    value: { nonce: 'n1', verb: 'approve', ...value },
    formValue: {},
    ...overrides,
  };
}

describe('verifyCardAction', () => {
  const check = (a: CardAction, r = approval(), now = 10) => verifyCardAction({ action: a, approval: r, ownerId: owner, now });

  it('accepts the owner approving the bound card', () => {
    expect(check(action())).toEqual({ ok: true, verb: 'approve', answer: null });
  });

  it('rejects anyone who is not the owner', () => {
    expect(check(action({ operatorId: 'ou_test_other' }))).toEqual({ ok: false, reason: 'not_owner' });
  });

  it('rejects actions from another card or with a stale nonce', () => {
    expect(check(action({ cardMessageId: 'om_other' }))).toMatchObject({ ok: false, reason: 'card_mismatch' });
    expect(check(action({}, { nonce: 'x' }))).toMatchObject({ ok: false, reason: 'binding_mismatch' });
  });

  it('rejects resolved or expired approvals', () => {
    expect(check(action(), approval({ status: 'approved' }))).toMatchObject({ ok: false, reason: 'already_approved' });
    expect(check(action(), approval(), 100)).toMatchObject({ ok: false, reason: 'expired' });
  });

  it('rejects verbs that do not belong to the approval kind', () => {
    expect(check(action({}, { verb: 'answer' }))).toMatchObject({ ok: false, reason: 'invalid_verb' });
  });

  it('requires a non-empty answer for clarification', () => {
    const clarify = approval({ kind: 'clarify' });
    expect(check(action({}, { verb: 'answer' }), clarify)).toMatchObject({ ok: false, reason: 'empty_answer' });
    expect(check(action({ formValue: { [clarifyInputName]: ' 周五上线 ' } }, { verb: 'answer' }), clarify))
      .toEqual({ ok: true, verb: 'answer', answer: '周五上线' });
  });

  it('accepts a non-empty revision note on a reply approval card', () => {
    expect(check(action({}, { verb: 'revise' }))).toMatchObject({ ok: false, reason: 'empty_answer' });
    expect(check(action({ formValue: { [reviseInputName]: ' 语气柔和点，补充周五上线 ' } }, { verb: 'revise' })))
      .toEqual({ ok: true, verb: 'revise', answer: '语气柔和点，补充周五上线' });
  });

  it('accepts run_only on a reply approval card only when payload carries a follow-up action', () => {
    expect(check(action({}, { verb: 'run_only' }))).toEqual({ ok: false, reason: 'no_follow_action' });
    const withThen = approval({
      payload: {
        draft: '收到，马上查',
        replyToMessageId: null,
        level: 1,
        reasons: [],
        summary: 's',
        then: { worker: 'codex', mode: 'act', brief: '排查接口报错', repo: 'example/app' },
      },
    });
    expect(check(action({}, { verb: 'run_only' }), withThen)).toEqual({ ok: true, verb: 'run_only', answer: null });
  });
});

describe('cards', () => {
  const label = { name: '与同事甲的私聊', requester: '同事甲', requestPreview: '帮我看下' };

  it('binds every button to the approval nonce only', () => {
    const card = buildReplyApprovalCard(approval(), { draft: 'd', replyToMessageId: null, level: 2, reasons: ['commitment'], summary: 's' }, label);
    expect(card.buttons.map((b) => b.value)).toEqual([
      { verb: 'approve', nonce: 'n1' },
      { verb: 'reject', nonce: 'n1' },
      { verb: 'revise', nonce: 'n1' },
    ]);
    expect(card.buttons[2]?.submit).toBe(true);
    expect(card.input?.name).toBe(reviseInputName);
    expect(card.tone).toBe('warning');

    const withThen = buildReplyApprovalCard(approval(), {
      draft: '收到，马上查',
      replyToMessageId: null,
      level: 1,
      reasons: [],
      summary: 's',
      then: { worker: 'codex', mode: 'act', brief: '排查接口报错', repo: 'example/app' },
    }, label);
    expect(withThen.buttons.map((b) => ({ label: b.label, verb: b.value.verb }))).toEqual([
      { label: '同意发送', verb: 'approve' },
      { label: '不发送，直接去办', verb: 'run_only' },
      { label: '不发送', verb: 'reject' },
      { label: '按意见重拟', verb: 'revise' },
    ]);
  });

  it('removes buttons and inputs once resolved', () => {
    const card = buildClarifyCard(approval({ kind: 'clarify' }), { question: 'q', summary: 's' }, label);
    const resolved = buildResolvedCard(card, 'expired');
    expect(resolved.buttons).toEqual([]);
    expect(resolved.input).toBeUndefined();
    expect(resolved.footnote).toBe('已过期');
  });

  it('changes the reply hash when any bound field changes', () => {
    const base = { taskId: 't1', conversationId: 'c1', draft: 'd', replyToMessageId: null };
    expect(replyHash(base)).not.toBe(replyHash({ ...base, draft: 'd2' }));
    expect(replyHash(base)).not.toBe(replyHash({ ...base, replyToMessageId: 'm1' }));
    expect(replyHash(base)).not.toBe(replyHash({ ...base, inThread: true }));
    expect(replyHash(base)).toBe(replyHash({ ...base, inThread: false }));
    expect(replyHash(base)).not.toBe(replyHash({ ...base, askIds: ['ask-1'] }));
    expect(replyHash({ ...base, askIds: ['ask-1'] })).not.toBe(replyHash({ ...base, askIds: ['ask-2'] }));
    expect(replyHash(base)).not.toBe(replyHash({ ...base, mentions: ['ou_test_a'] }));
    expect(replyHash(base)).toBe(replyHash({ ...base, askIds: [], mentions: [] }));
  });

  it('says first when it was made on a second look, on both kinds of card', () => {
    const reply = { draft: 'ok', replyToMessageId: null, level: 1, reasons: [], summary: 's' };
    const clarify = { question: '周五能上线吗？', summary: 's' };
    expect(buildReplyApprovalCard(approval(), { ...reply, again: true }, label).sections[0]?.text).toContain('上一份过期了、没有发出');
    expect(buildClarifyCard(approval({ kind: 'clarify' }), { ...clarify, again: true }, label).sections[0]?.text).toContain('上一份过期了、没有发出');
    expect(JSON.stringify([buildReplyApprovalCard(approval(), reply, label), buildClarifyCard(approval({ kind: 'clarify' }), clarify, label)])).not.toContain('过期');
  });

  it('shows which matter, whom the reply answers and whom it will @', () => {
    const card = buildReplyApprovalCard(approval(), {
      draft: 'd', replyToMessageId: 'om_3', level: 1, reasons: [], summary: 's',
      askIds: ['ask-1', 'ask-2'], answers: [{ from: '乙', summary: '需要谁配合' }, { from: '甲', summary: '老线能不能切' }],
      mentions: [{ id: 'ou_test_a', name: '甲' }],
    }, { ...label, matter: '新基建推进' });
    expect(card.title).toBe('回复审批 · 与同事甲的私聊 · 新基建推进');
    const text = card.sections.map((section) => `${section.label ?? ''}:${section.text}`).join('\n');
    expect(text).toContain('回应:乙：需要谁配合\n甲：老线能不能切');
    expect(text).toContain('同时 @:甲');
  });
});

describe('read approvals', () => {
  const label = { name: '与同事甲的私聊', requester: '同事甲', requestPreview: '给我个只读令牌' };

  it('asks to read one named conversation, saying the reply still needs approval', () => {
    const card = buildReadCard({ nonce: 'n1' }, { conversationId: 'oc_test_other', conversationName: '与同事乙的私聊', reason: '主人说令牌在那里', summary: 's' }, label);
    expect(card.title).toBe('申请读取会话 · 与同事甲的私聊');
    expect(card.sections.map((section) => section.text).join('\n')).toContain('与同事乙的私聊');
    expect(card.sections.map((section) => section.text).join('\n')).toContain('仍要你审批');
    expect(card.buttons.map((button) => [button.label, button.value.verb])).toEqual([['允许读取', 'approve'], ['不允许', 'reject']]);
  });

  it('binds the task and the conversation, and takes only approve or reject', () => {
    expect(readHash({ taskId: 't1', conversationId: 'oc_a' })).not.toBe(readHash({ taskId: 't1', conversationId: 'oc_b' }));
    const pending = approval({ kind: 'read', payload: { conversationId: 'oc_a', conversationName: 'A', reason: 'r', summary: 's' } });
    expect(verifyCardAction({ action: action({}, { verb: 'approve', nonce: 'n1' }), approval: pending, ownerId: owner, now: 1 })).toEqual({ ok: true, verb: 'approve', answer: null });
    expect(verifyCardAction({ action: action({}, { verb: 'answer', nonce: 'n1' }), approval: pending, ownerId: owner, now: 1 })).toEqual({ ok: false, reason: 'invalid_verb' });
  });

  it('lists clarify options in full in the card and numbers the buttons, so narrow screens lose no words', () => {
    const option = '不给令牌，让 Kai 走南京 voice_calls 表的只读库账号申请';
    const card = buildClarifyCard({ nonce: 'n1' }, { question: 'q', options: [option, '不处理这件事'], summary: 's' }, label);
    expect(card.sections.find((section) => section.label === '可选答复')?.text).toBe(`1. ${option}\n2. 不处理这件事`);
    expect(card.buttons.slice(1, 3).map((button) => [button.label, button.value])).toEqual([
      ['选 1', { verb: 'answer', nonce: 'n1', option: '0' }],
      ['选 2', { verb: 'answer', nonce: 'n1', option: '1' }],
    ]);
  });
});
