import { describe, expect, it } from 'vitest';
import { Store } from './store.ts';
import { ticketReport } from './tickets.ts';

const basis = { source: 'lark' as const, thread: 'lark:oc_test_dm', requesterId: 'ou_test_a', strength: 'explicit' as const, requestedAt: 1 };

function setup() {
  const store = Store.open(':memory:');
  store.createTicket({ id: 'k1', title: '登录接口 500', topicId: null, basis, createdAt: 1 });
  const task = (id: string, at: number) => store.createTask(id, 'oc_test_dm', at, 'k1');
  const approval = (taskId: string, kind: 'reply' | 'clarify' | 'action') => store.insertApproval({
    id: `a-${taskId}-${kind}`,
    taskId,
    kind,
    hash: 'h',
    nonce: `n-${taskId}-${kind}`,
    payload: kind === 'clarify' ? { question: '要不要回滚？', summary: '' } : kind === 'reply' ? { draft: '在查', summary: '', confidence: 0.5 } : { description: '合并 PR', summary: '' },
    createdAt: 2,
    expiresAt: 1_000_000,
  } as never);
  return { store, task, approval };
}

describe('ticketReport', () => {
  it('is in progress while a round runs or has not started yet', () => {
    const t = setup();
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'progress', settled: false });
    t.task('t1', 2);
    t.store.updateTask('t1', { state: 'working', outcome: 'delegated' }, 3);
    expect(ticketReport(t.store, 'k1')).toEqual({ status: 'progress', reason: '已委派，执行中', settled: false });
  });

  it('waits on the owner for a question and is ready while a draft awaits approval', () => {
    const t = setup();
    t.task('t1', 2);
    t.store.updateTask('t1', { state: 'waiting_owner' }, 3);
    t.approval('t1', 'clarify');
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'waiting', reason: '等你回答：要不要回滚？', settled: false });
    t.approval('t1', 'reply');
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'ready', reason: '草稿待你审批', settled: false });
  });

  it('owes an answer while someone still waits on the owner, and settles once nobody does', () => {
    const t = setup();
    t.task('t1', 2);
    t.store.updateTask('t1', { state: 'done', outcome: 'replied' }, 3);
    t.store.openAsk({ id: 'ask-1', ticketId: 'k1', askerId: 'ou_test_a', askerName: '甲', summary: '能不能切', messageIds: [] }, 2);
    t.store.openAsk({ id: 'ask-2', ticketId: 'k1', askerId: 'ou_test_b', askerName: null, summary: '要谁配合', messageIds: [] }, 2);
    expect(ticketReport(t.store, 'k1')).toEqual({ status: 'blocked', reason: '欠回应：甲、对方在等你回应', settled: false });
    t.store.closeAsk('ask-1', 'answered', 4);
    t.store.closeAsk('ask-2', 'superseded', 4);
    expect(ticketReport(t.store, 'k1')).toEqual({ status: 'waiting', reason: '已答复，等对方回应', settled: true });
  });

  it('is blocked when a send has an unknown result, whatever came later', () => {
    const t = setup();
    t.task('t1', 2);
    t.store.updateTask('t1', { state: 'uncertain', outcome: 'send_uncertain' }, 3);
    t.task('t2', 4);
    t.store.updateTask('t2', { state: 'done', outcome: 'replied' }, 5);
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'blocked', settled: false });
  });

  it('reads the latest finished round: failed, blocked, dropped or answered', () => {
    const t = setup();
    t.task('t1', 2);
    t.store.updateTask('t1', { state: 'failed', outcome: 'send_failed' }, 3);
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'failed', settled: false });
    t.task('t2', 4);
    t.store.updateTask('t2', { state: 'done', outcome: 'clarify_limit' }, 5);
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'blocked', settled: false });
    t.task('t3', 6);
    t.store.updateTask('t3', { state: 'done', outcome: 'ignored' }, 7);
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'dropped', settled: true });
    t.task('t4', 8);
    t.store.updateTask('t4', { state: 'done', outcome: 'replied' }, 9);
    expect(ticketReport(t.store, 'k1')).toEqual({ status: 'waiting', reason: '已答复，等对方回应', settled: true });
  });

  it('reads a round that did several things from the part that ended last, not from one that gave way', () => {
    const t = setup();
    const part = (id: string, at: number) => t.store.createTask(id, 'oc_test_dm', at, 'k1', 't1');
    t.task('t1', 2);
    part('t2', 2);
    t.store.updateTask('t1', { state: 'done', outcome: 'replied' }, 9);
    t.store.updateTask('t2', { state: 'done', outcome: 'worker_failed' }, 5);
    expect(ticketReport(t.store, 'k1')).toEqual({ status: 'waiting', reason: '已答复，等对方回应', settled: true });
    // A later part that stopped short is where the matter stands.
    part('t3', 6);
    t.store.updateTask('t3', { state: 'done', outcome: 'approval_expired' }, 12);
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'blocked', settled: false });
    // Folded into another thought, or replaced by a fuller draft: it says nothing of its own.
    part('t4', 13);
    t.store.updateTask('t4', { state: 'done', outcome: 'merged' }, 14);
    part('t5', 13);
    t.store.updateTask('t5', { state: 'done', outcome: 'replaced' }, 15);
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'blocked', settled: false });
    // A round of its own is read by itself, whenever the earlier one's parts ended.
    t.task('t6', 16);
    t.store.updateTask('t6', { state: 'done', outcome: 'ignored' }, 17);
    t.store.updateTask('t3', { state: 'done', outcome: 'approval_expired' }, 20);
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'dropped', settled: true });
  });

  it('keeps waiting while a promised later answer is owed', () => {
    const t = setup();
    t.task('t1', 2);
    t.store.updateTask('t1', { state: 'done', outcome: 'replied' }, 3);
    t.store.setSetting('ticket.owed.k1', JSON.stringify({ dueAt: 10, request: 'x', reminded: false }));
    expect(ticketReport(t.store, 'k1')).toEqual({ status: 'waiting', reason: '答应稍后回复，还没给出答复', settled: false });
  });

  it('reports a stopped ticket as dropped and has nothing for ended or unknown ones', () => {
    const t = setup();
    t.store.updateTicket('k1', { state: 'stopped' }, 2);
    expect(ticketReport(t.store, 'k1')).toMatchObject({ status: 'dropped', settled: true });
    t.store.updateTicket('k1', { state: 'ended' }, 3);
    expect(ticketReport(t.store, 'k1')).toBeNull();
    expect(ticketReport(t.store, 'nope')).toBeNull();
  });

  it('reports a GitHub ticket with no rounds as waiting on the owner there', () => {
    const store = Store.open(':memory:');
    store.createTicket({ id: 'g1', title: '修复登录', topicId: null, basis: { ...basis, source: 'github', thread: 'github:example/app#12', requesterId: '' }, createdAt: 1 });
    expect(ticketReport(store, 'g1')).toEqual({ status: 'waiting', reason: '在 GitHub 上等你处理', settled: true });
  });
});
