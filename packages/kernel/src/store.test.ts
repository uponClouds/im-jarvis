import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Store } from './store.ts';
import { makeMessage } from './testing.ts';

const owner = 'ou_test_owner';

/** What undoes each migration since the asks table, newest first: a new migration adds its line at the top. */
const undoSinceAsks = [
  'DROP INDEX tasks_origin; ALTER TABLE tasks DROP COLUMN origin_id',
  'ALTER TABLE approvals DROP COLUMN relook',
  'ALTER TABLE topics DROP COLUMN description; ALTER TABLE topic_facts DROP COLUMN source',
  'ALTER TABLE approvals DROP COLUMN feedback',
  'DROP TABLE workflow_runs; ALTER TABLE waits DROP COLUMN workflow_run_id',
  'DROP TABLE attachments',
  '', // the owner_said columns go with the asks table
  '', // closing settled asks changed rows only
  'DROP TABLE asks; ALTER TABLE tickets DROP COLUMN pending_events',
];

/** Takes a state file back `steps` migrations (by default to before asks), as an older Jarvis left it. */
function rewind(path: string, steps = undoSinceAsks.length): void {
  const raw = new DatabaseSync(path);
  const version = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (const undo of undoSinceAsks.slice(0, steps)) raw.exec(undo);
  raw.exec(`PRAGMA user_version = ${version - steps}`);
  raw.close();
}

describe('Store', () => {
  it('grants the lease to one holder until it expires', () => {
    const store = Store.open(':memory:');
    expect(store.acquireLease('a', 0, 100)).toBe(true);
    expect(store.acquireLease('b', 50, 100)).toBe(false);
    expect(store.acquireLease('a', 60, 100)).toBe(true);
    expect(store.acquireLease('b', 161, 100)).toBe(true);
  });

  it('keeps hand-off windows per conversation until cleared', () => {
    const store = Store.open(':memory:');
    expect(store.handoffUntil('oc_test_group')).toBeNull();
    store.setHandoff('oc_test_group', 5_000);
    store.setHandoff('oc_test_dm', 9_000);
    expect(store.handoffUntil('oc_test_group')).toBe(5_000);
    expect(store.handoffs()).toEqual([{ conversationId: 'oc_test_dm', until: 9_000 }, { conversationId: 'oc_test_group', until: 5_000 }]);
    store.clearHandoff('oc_test_group');
    expect(store.handoffUntil('oc_test_group')).toBeNull();
    expect(store.handoffs()).toEqual([{ conversationId: 'oc_test_dm', until: 9_000 }]);
  });

  it('tracks unassigned requests excluding owner, bots and recalled messages', () => {
    const store = Store.open(':memory:');
    store.upsertMessage(makeMessage({ id: 'm1' }), 0);
    store.upsertMessage(makeMessage({ id: 'm2', senderId: owner }), 0);
    store.upsertMessage(makeMessage({ id: 'm3', senderIsBot: true }), 0);
    store.upsertMessage(makeMessage({ id: 'm4', recalled: true }), 0);
    expect(store.unassignedRequests('oc_test_dm', owner).map((m) => m.id)).toEqual(['m1']);
    const task = store.createTask('t1', 'oc_test_dm', 0);
    store.assignMessages(task.id, ['m1']);
    expect(store.unassignedRequests('oc_test_dm', owner)).toEqual([]);
    expect(store.lastOwnerMessageAt('oc_test_dm', owner)).toBe(1_000);
  });

  it('lets the engine mark bot messages as requests and demote them again', () => {
    const store = Store.open(':memory:');
    store.upsertMessage(makeMessage({ id: 'b1', senderIsBot: true }), 0, true);
    expect(store.unassignedRequests('oc_test_dm', owner).map((m) => m.id)).toEqual(['b1']);
    store.demoteRequests(['b1']);
    expect(store.unassignedRequests('oc_test_dm', owner)).toEqual([]);
    expect(store.conversationsWithUnassignedRequests(owner)).toEqual([]);
  });

  it('drops the body when a message is recalled', () => {
    const store = Store.open(':memory:');
    store.upsertMessage(makeMessage({ id: 'm1' }), 0);
    expect(store.upsertMessage(makeMessage({ id: 'm1' }), 0)).toBe('unchanged');
    expect(store.upsertMessage(makeMessage({ id: 'm1', recalled: true }), 0)).toBe('updated');
    expect(store.getMessage('m1')?.text).toBeNull();
  });

  it('resolves an approval exactly once', () => {
    const store = Store.open(':memory:');
    store.createTask('t1', 'oc_test_dm', 0);
    store.insertApproval({ id: 'a1', taskId: 't1', kind: 'reply', hash: 'h', nonce: 'n', payload: null, createdAt: 0, expiresAt: 10 });
    expect(store.resolveApproval('a1', 'approved', 1)).toBe(true);
    expect(store.resolveApproval('a1', 'rejected', 2)).toBe(false);
    expect(store.getApproval('a1')?.status).toBe('approved');
  });

  it('gives as decided replies only this conversation\'s, really sent or turned down, with text still kept', () => {
    const store = Store.open(':memory:');
    store.createTask('t1', 'oc_test_dm', 0);
    store.createTask('t2', 'oc_test_group', 0);
    const draft = (id: string, taskId = 't1', extra: { conversationId?: string } = {}) => store.insertApproval({
      id, taskId, kind: 'reply', hash: 'h', nonce: id, payload: { draft: id, replyToMessageId: null, level: 1, reasons: [], summary: 's', ...extra }, createdAt: 0, expiresAt: 10,
    });
    const send = (id: string, status: 'sent' | 'failed') => {
      store.insertOutbox({ id: `o-${id}`, taskId: 't1', approvalId: id, conversationId: 'oc_test_dm', idempotencyKey: id, createdAt: 1 });
      store.finishOutbox(`o-${id}`, status, status === 'sent' ? `om_${id}` : null, 2);
    };
    for (const id of ['sent', 'failed', 'work_only']) { draft(id); store.resolveApproval(id, 'approved', 1); }
    send('sent', 'sent');
    send('failed', 'failed');
    draft('no'); draft('elsewhere', 't2'); draft('proposed', 't1', { conversationId: 'oc_test_other' });
    for (const id of ['no', 'elsewhere', 'proposed']) store.resolveApproval(id, 'rejected', 3);
    expect(store.decidedReplies('oc_test_dm', 'approved', 9).map((approval) => approval.id)).toEqual(['sent']);
    expect(store.decidedReplies('oc_test_dm', 'rejected', 9).map((approval) => approval.id)).toEqual(['no']);

    expect(store.setApprovalFeedback('sent', 'empty')).toBe(false);
    expect(store.setApprovalFeedback('no', 'empty')).toBe(true);
    expect(store.setApprovalFeedback('no', 'too_long')).toBe(false);
    // The text goes with retention; the reason, a code, stays countable.
    store.purgeBefore(5);
    expect(store.decidedReplies('oc_test_dm', 'rejected', 9)).toEqual([]);
    expect(store.feedbackCounts(0)).toEqual([{ code: 'empty', count: 1 }]);
    expect(store.feedbackCounts(4)).toEqual([]);
  });

  it('keeps which expired approvals wait for a second look; ones that expired before it existed do not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-relook-'));
    try {
      const path = join(dir, 'state.db');
      const older = Store.open(path);
      older.createTask('t1', 'oc_test_dm', 0);
      const draft = (store: Store, id: string, createdAt: number) => store.insertApproval({
        id, taskId: 't1', kind: 'reply', hash: 'h', nonce: id, payload: { draft: id, replyToMessageId: null, level: 1, reasons: [], summary: 's' }, createdAt, expiresAt: createdAt + 10,
      });
      draft(older, 'old', 0);
      older.resolveApproval('old', 'expired', 10);
      older.close();
      rewind(path, 2);

      const store = Store.open(path);
      expect(store.getApproval('old')).toMatchObject({ status: 'expired', relook: null });
      expect(store.approvalsToRelook()).toEqual([]);
      draft(store, 'b', 30);
      draft(store, 'a', 20);
      for (const id of ['a', 'b']) { store.resolveApproval(id, 'expired', 40); store.setRelook(id, 'waiting'); }
      expect(store.approvalsToRelook().map((approval) => approval.id)).toEqual(['a', 'b']);
      store.setRelook('a', 'done');
      store.setRelook('b', 'dropped');
      expect(store.approvalsToRelook()).toEqual([]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tells whether the owner was around between two moments: decided a card or wrote, not what Jarvis sent for them', () => {
    const store = Store.open(':memory:');
    const said = (id: string, createdAt: number, senderId = 'ou_test_owner') => store.upsertMessage(makeMessage({ id, conversationId: 'oc_test_dm', senderId, createdAt }), createdAt, false);
    store.createTask('t1', 'oc_test_dm', 0);
    store.insertApproval({ id: 'a1', taskId: 't1', kind: 'clarify', hash: 'h', nonce: 'n', payload: null, createdAt: 0, expiresAt: 100 });
    store.resolveApproval('a1', 'approved', 5);
    said('om_own', 15);
    said('om_other', 25, 'ou_test_colleague');
    said('om_sent', 35);
    store.insertOutbox({ id: 'o1', taskId: 't1', approvalId: null, conversationId: 'oc_test_dm', idempotencyKey: 'k', createdAt: 34 });
    store.finishOutbox('o1', 'sent', 'om_sent', 35);
    const around = ([[0, 10], [10, 20], [20, 30], [30, 40]] as const).map(([from, to]) => store.ownerAroundBetween('ou_test_owner', from, to));
    expect(around).toEqual([true, true, false, false]);
  });

  it('claims each callback event once', () => {
    const store = Store.open(':memory:');
    expect(store.claimEvent('e1', 0)).toBe(true);
    expect(store.claimEvent('e1', 1)).toBe(false);
  });

  it('keeps the audit log append-only and redacted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-store-'));
    try {
      const path = join(dir, 'state.db');
      const store = Store.open(path);
      store.audit('reply.sent', null, { text: '秘密内容', length: 4 }, 0);
      expect(store.auditLog()[0]?.data).toEqual({ text: '[4 chars]', length: 4 });
      store.close();
      const raw = new DatabaseSync(path);
      expect(() => raw.exec('DELETE FROM audit')).toThrow(/append-only/);
      expect(() => raw.exec("UPDATE audit SET type = 'x'")).toThrow(/append-only/);
      raw.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps what a topic is about and where each fact came from, unknown for facts from before', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-topics-'));
    try {
      const path = join(dir, 'state.db');
      const older = Store.open(path);
      older.upsertTopic({ id: 'p1', name: '发布', conversations: [], repos: [], keywords: [] }, 1);
      older.addTopicFact('p1', '发版要走灰度', 1);
      older.close();
      rewind(path, 3);

      const store = Store.open(path);
      expect(store.getTopic('p1')?.description).toBeNull();
      expect(store.topicFacts('p1')).toEqual([{ text: '发版要走灰度', createdAt: 1, source: null }]);
      store.addTopicFact('p1', '窗口是周四下午', 2, 'oc_test_group');
      expect(store.topicFacts('p1')[1]).toEqual({ text: '窗口是周四下午', createdAt: 2, source: 'oc_test_group' });
      store.upsertTopic({ id: 'p1', name: '发布', description: '发版、灰度和回滚', conversations: [], repos: [], keywords: [] }, 3);
      // Renaming a topic says nothing about its description: it stays.
      store.upsertTopic({ id: 'p1', name: '发布与回滚', conversations: [], repos: [], keywords: [] }, 4);
      expect(store.getTopic('p1')).toMatchObject({ name: '发布与回滚', description: '发版、灰度和回滚' });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps tickets with their basis, subscriptions and tasks', () => {
    const store = Store.open(':memory:');
    const basis = { source: 'lark' as const, thread: 'lark:oc_test_dm', requesterId: 'ou_test_a', strength: 'explicit' as const, requestedAt: 1 };
    store.createTicket({ id: 'k1', title: '登录接口 500', topicId: null, basis, createdAt: 1 });
    expect(store.getTicket('k1')).toEqual({ id: 'k1', title: '登录接口 500', topicId: null, state: 'open', basis, notes: null, createdAt: 1, updatedAt: 1, endedAt: null });
    store.subscribe('k1', 'lark:oc_test_dm', 2);
    store.subscribe('k1', 'lark:oc_test_dm', 3);
    store.subscribe('k1', 'lark:oc_test_group#omt_1', 3);
    expect(store.ticketSubscriptions('k1')).toEqual(['lark:oc_test_dm', 'lark:oc_test_group#omt_1']);
    store.createTicket({ id: 'k2', title: '另一件事', topicId: null, basis, createdAt: 5 });
    store.subscribe('k2', 'lark:oc_test_dm', 5);
    expect(store.ticketsForThread('lark:oc_test_dm').map((t) => t.id)).toEqual(['k2', 'k1']);

    const task = store.createTask('t1', 'oc_test_dm', 6, 'k1');
    expect(task.ticketId).toBe('k1');
    expect(store.createTask('t2', 'oc_test_dm', 6).ticketId).toBeNull();
    expect(store.ticketTasks('k1').map((t) => t.id)).toEqual(['t1']);

    store.updateTicket('k1', { notes: '已定位到 src/a.ts', title: '登录接口 500（已定位）' }, 7);
    store.updateTicket('k1', { state: 'ended' }, 8);
    expect(store.getTicket('k1')).toMatchObject({ state: 'ended', notes: '已定位到 src/a.ts', title: '登录接口 500（已定位）', updatedAt: 8, endedAt: 8 });
    store.updateTicket('k1', { state: 'open' }, 9);
    expect(store.getTicket('k1')).toMatchObject({ state: 'open', endedAt: null });
    expect(store.openTickets().map((t) => t.id)).toEqual(['k1', 'k2']);
    store.unsubscribe('k1', 'lark:oc_test_dm');
    expect(store.ticketSubscriptions('k1')).toEqual(['lark:oc_test_group#omt_1']);
  });

  it('keeps which round a split-off one came from; rounds from before have none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-origin-'));
    try {
      const path = join(dir, 'state.db');
      const older = Store.open(path);
      older.createTask('t1', 'oc_test_dm', 0);
      older.close();
      rewind(path, 1);

      const store = Store.open(path);
      expect(store.getTask('t1')?.originId).toBeNull();
      expect(store.createTask('t2', 'oc_test_dm', 1, null, 't1').originId).toBe('t1');
      store.createTask('t3', 'oc_test_dm', 2);
      for (const id of ['t1', 't2']) expect(store.taskFamily(id).map((task) => task.id)).toEqual(['t1', 't2']);
      expect(store.taskFamily('t3').map((task) => task.id)).toEqual(['t3']);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shares messages and worker reports between a round and those split off it', () => {
    const store = Store.open(':memory:');
    store.createTask('t1', 'oc_test_dm', 0);
    store.createTask('t2', 'oc_test_dm', 1, null, 't1');
    store.upsertMessage(makeMessage({ id: 'm1', createdAt: 1 }), 0);
    store.upsertMessage(makeMessage({ id: 'm2', createdAt: 2 }), 0);
    store.assignMessages('t1', ['m1', 'm2']);
    expect(store.taskMessages('t2').map((message) => message.id)).toEqual(['m1', 'm2']);
    store.insertWorkerRun({ id: 'w1', taskId: 't2', worker: 'codex', repo: null, brief: 'a', createdAt: 2 });
    store.finishWorkerRun('w1', { status: 'succeeded', report: 'r1' }, 3);
    store.insertWorkerRun({ id: 'w2', taskId: 't1', worker: 'codex', repo: null, brief: 'b', createdAt: 4 });
    expect(store.familyRuns('t1').map((run) => run.id)).toEqual(['w1', 'w2']);
    expect(store.familyRuns('t2').map((run) => run.id)).toEqual(['w1', 'w2']);
    // Whether a round itself has a worker at it is still asked per round.
    expect(store.workerRuns('t2').map((run) => run.id)).toEqual(['w1']);
    // What came of an operation goes with the round's own report, else with one its family has.
    store.appendWorkerReport('t1', '[已批准操作]');
    expect(store.familyRuns('t1')[0]?.report).toBe('r1\n\n[已批准操作]');
    store.finishWorkerRun('w2', { status: 'succeeded', report: 'r2' }, 5);
    store.appendWorkerReport('t1', '[主人拒绝]');
    store.appendWorkerReport('t2', '[执行失败]');
    expect(store.familyRuns('t1').map((run) => run.report)).toEqual(['r1\n\n[已批准操作]\n\n[执行失败]', 'r2\n\n[主人拒绝]']);
  });

  it('keeps topics with what they cover and their remembered facts', () => {
    const store = Store.open(':memory:');
    store.upsertTopic({ id: 'p1', name: '发布', conversations: ['oc_test_group'], repos: ['example/app'], keywords: ['release', '发版'] }, 1);
    store.upsertTopic({ id: 'p1', name: '发布', conversations: ['oc_test_group', 'oc_test_dm'], repos: ['example/app'], keywords: ['release'] }, 2);
    expect(store.topics()).toEqual([{ id: 'p1', name: '发布', description: null, conversations: ['oc_test_group', 'oc_test_dm'], repos: ['example/app'], keywords: ['release'], createdAt: 1, updatedAt: 2 }]);
    expect(store.topicByName('发布')?.id).toBe('p1');
    store.addTopicFact('p1', '发版窗口是周四下午', 3);
    store.addTopicFact('p1', '发版需要 Andy 审批', 4);
    expect(store.topicFacts('p1').map((f) => f.text)).toEqual(['发版窗口是周四下午', '发版需要 Andy 审批']);
    store.purgeBefore(100);
    expect(store.topicFacts('p1')).toHaveLength(2);
  });

  it('keeps open tickets through retention and clears notes of long-ended ones', () => {
    const store = Store.open(':memory:');
    const basis = { source: 'owner' as const, thread: 'lark:oc_test_owner', requesterId: owner, strength: 'explicit' as const, requestedAt: 1 };
    store.createTicket({ id: 'open', title: 'a', topicId: null, basis, createdAt: 1 });
    store.createTicket({ id: 'old', title: 'b', topicId: null, basis, createdAt: 1 });
    store.updateTicket('open', { notes: '仍在进行' }, 2);
    store.updateTicket('old', { notes: '早已结束', state: 'ended' }, 2);
    store.purgeBefore(10);
    expect(store.getTicket('open')?.notes).toBe('仍在进行');
    expect(store.getTicket('old')?.notes).toBeNull();
  });

  it('purges message bodies past retention', () => {
    const store = Store.open(':memory:');
    store.upsertMessage(makeMessage({ id: 'old', createdAt: 5 }), 0);
    store.upsertMessage(makeMessage({ id: 'new', createdAt: 50 }), 0);
    store.purgeBefore(10);
    expect(store.getMessage('old')).toBeNull();
    expect(store.getMessage('new')).not.toBeNull();
  });

  it('tells who holds the lease until when, and when audit events of some types last happened', () => {
    const store = Store.open(':memory:');
    expect(store.leaseInfo()).toBeNull();
    store.acquireLease('h1', 1_000, 30_000);
    expect(store.leaseInfo()).toEqual({ holder: 'h1', expiresAt: 31_000 });
    expect(store.lastAuditAt(['reply.sent'])).toBeNull();
    store.audit('reply.sent', null, {}, 5);
    store.audit('capability.executed', null, {}, 7);
    store.audit('reply.sent', null, {}, 9);
    expect(store.lastAuditAt(['reply.sent'])).toBe(9);
    expect(store.lastAuditAt(['capability.executed', 'other'])).toBe(7);
  });

  it('keeps a message\'s image keys, and drops them when it is recalled', () => {
    const store = Store.open(':memory:');
    const base = { id: 'om_i', conversationId: 'oc_test_dm', senderId: 'ou_test_a', senderIsBot: false, text: '[图片]', mentions: [], parentId: null, rootId: null, threadId: null, createdAt: 1, recalled: false };
    store.upsertMessage({ ...base, images: ['img_v3_test_a'] }, 1);
    expect(store.getMessage('om_i')?.images).toEqual(['img_v3_test_a']);
    store.upsertMessage({ ...base, id: 'om_t', text: '没有图' }, 1);
    expect(store.getMessage('om_t')).not.toHaveProperty('images');
    store.upsertMessage({ ...base, recalled: true, images: ['img_v3_test_a'] }, 2);
    expect(store.getMessage('om_i')).not.toHaveProperty('images');
  });
});

describe('Store asks (who waits on the owner for what)', () => {
  const ticket = (store: Store, id: string, state: 'open' | 'ended' = 'open') => {
    store.createTicket({ id, title: `事情 ${id}`, topicId: null, basis: { source: 'lark', thread: 'lark:oc_test_group#omt_1', requesterId: 'ou_test_a', strength: 'explicit', requestedAt: 1 }, createdAt: 1 });
    if (state === 'ended') store.updateTicket(id, { state: 'ended' }, 2);
  };

  it('opens, extends and closes an ask once, listing the open ones of a ticket', () => {
    const store = Store.open(':memory:');
    ticket(store, 'k1');
    store.openAsk({ id: 'a1', ticketId: 'k1', askerId: 'ou_test_a', askerName: '甲', summary: '能不能切 100%', messageIds: ['om_1'] }, 10);
    store.openAsk({ id: 'a2', ticketId: 'k1', askerId: 'ou_test_b', askerName: '乙', summary: '要谁配合', messageIds: ['om_2'] }, 11);
    store.extendAsk('a1', ['om_3', 'om_1'], 12);
    expect(store.getAsk('a1')).toMatchObject({ status: 'open', messageIds: ['om_1', 'om_3'], askerName: '甲', updatedAt: 12 });
    expect(store.closeAsk('a1', 'superseded', 13)).toBe(true);
    expect(store.closeAsk('a1', 'answered', 14)).toBe(false);
    expect(store.getAsk('a1')).toMatchObject({ status: 'superseded', closedAt: 13, answeredBy: null });
    expect(store.closeAsk('a2', 'answered', 15, 'ob_1')).toBe(true);
    expect(store.getAsk('a2')?.answeredBy).toBe('ob_1');
    store.openAsk({ id: 'a3', ticketId: 'k1', askerId: 'ou_test_c', askerName: null, summary: '还有一个', messageIds: ['om_4'] }, 16);
    expect(store.openAsks('k1').map((ask) => ask.id)).toEqual(['a3']);
    expect(store.asks('k1').map((ask) => ask.id)).toEqual(['a1', 'a2', 'a3']);
  });

  it('notes when the owner spoke after an open ask in its conversation (待核对), and closes it as answered by the owner', () => {
    const store = Store.open(':memory:');
    ticket(store, 'k1');
    const say = (id: string, conversationId: string, createdAt: number) => store.upsertMessage({
      id, conversationId, senderId: 'ou_test_a', senderName: '甲', senderIsBot: false, text: 'x', mentions: [],
      parentId: null, rootId: null, threadId: null, createdAt, recalled: false,
    }, createdAt, true);
    say('om_1', 'oc_test_group', 100);
    say('om_2', 'oc_test_group', 300);
    say('om_3', 'oc_test_other', 100);
    store.openAsk({ id: 'a1', ticketId: 'k1', askerId: 'ou_test_a', askerName: '甲', summary: '早问的', messageIds: ['om_1'] }, 100);
    store.openAsk({ id: 'a2', ticketId: 'k1', askerId: 'ou_test_b', askerName: '乙', summary: '后问的', messageIds: ['om_2'] }, 300);
    store.openAsk({ id: 'a3', ticketId: 'k1', askerId: 'ou_test_c', askerName: '丙', summary: '别的会话', messageIds: ['om_3'] }, 100);
    store.openAsk({ id: 'a4', ticketId: 'k1', askerId: 'ou_test_d', askerName: null, summary: '没有消息', messageIds: [] }, 100);
    expect(store.noteOwnerSaid('oc_test_group', 'om_owner_1', 200, 210).map((ask) => ask.id)).toEqual(['a1']);
    expect(store.noteOwnerSaid('oc_test_group', 'om_owner_1', 200, 211)).toEqual([]);
    expect(store.noteOwnerSaid('oc_test_group', 'om_owner_2', 400, 410).map((ask) => ask.id)).toEqual(['a1', 'a2']);
    expect(store.getAsk('a1')).toMatchObject({ status: 'open', ownerSaid: ['om_owner_1', 'om_owner_2'], ownerSaidAt: 200 });
    expect(store.getAsk('a2')).toMatchObject({ ownerSaid: ['om_owner_2'], ownerSaidAt: 400 });
    expect(store.getAsk('a3')).toMatchObject({ ownerSaid: [], ownerSaidAt: null });
    expect(store.getAsk('a4')?.ownerSaid).toEqual([]);
    expect(store.asksToCheckBefore(205).map((ask) => ask.id)).toEqual(['a1']);
    expect(store.closeAsk('a1', 'owner_answered', 500)).toBe(true);
    expect(store.getAsk('a1')?.status).toBe('owner_answered');
    expect(store.asksToCheckBefore(1_000).map((ask) => ask.id)).toEqual(['a2']);
  });

  it('tells Jarvis\'s own sends apart from what the owner wrote', () => {
    const store = Store.open(':memory:');
    store.createTask('t1', 'oc_test_group', 1);
    expect(store.isOwnSend('oc_test_group', 'om_x', 10)).toBe(false);
    store.insertOutbox({ id: 'ob1', taskId: 't1', approvalId: null, conversationId: 'oc_test_group', idempotencyKey: 'k1', createdAt: 1 });
    expect(store.isOwnSend('oc_test_group', 'om_x', 10)).toBe(true);
    expect(store.isOwnSend('oc_test_group', 'om_x', 1 + 5 * 60_000 + 1)).toBe(false);
    expect(store.isOwnSend('oc_test_other', 'om_x', 10)).toBe(false);
    store.finishOutbox('ob1', 'sent', 'om_sent', 2);
    expect(store.isOwnSend('oc_test_group', 'om_sent', 10)).toBe(true);
    expect(store.isOwnSend('oc_test_group', 'om_x', 10)).toBe(false);
  });

  it('keeps events for a ticket until a round of it takes them', () => {
    const store = Store.open(':memory:');
    ticket(store, 'k1');
    store.addTicketEvent('k1', '乙决定走新基建');
    store.addTicketEvent('k1', '丙补充了背景');
    expect(store.takeTicketEvents('k1')).toEqual(['乙决定走新基建', '丙补充了背景']);
    expect(store.takeTicketEvents('k1')).toEqual([]);
  });

  it('drops closed asks past retention and keeps open ones', () => {
    const store = Store.open(':memory:');
    ticket(store, 'k1');
    store.openAsk({ id: 'a1', ticketId: 'k1', askerId: 'ou_test_a', askerName: null, summary: 'x', messageIds: [] }, 10);
    store.openAsk({ id: 'a2', ticketId: 'k1', askerId: 'ou_test_a', askerName: null, summary: 'y', messageIds: [] }, 10);
    store.closeAsk('a1', 'answered', 20);
    store.purgeBefore(100);
    expect(store.asks('k1').map((ask) => ask.id)).toEqual(['a2']);
  });

  it('gives each open ticket one open ask when upgrading an older database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-asks-'));
    try {
      const path = join(dir, 'state.db');
      const store = Store.open(path);
      ticket(store, 'k1');
      ticket(store, 'k2', 'ended');
      store.close();
      rewind(path);
      const upgraded = Store.open(path);
      expect(upgraded.openAsks('k1')).toMatchObject([{ askerId: 'ou_test_a', summary: '事情 k1', messageIds: [] }]);
      expect(upgraded.asks('k2')).toEqual([]);
      upgraded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not count a matter as owed when its last round already answered or set it aside', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-asks-'));
    try {
      const path = join(dir, 'state.db');
      const store = Store.open(path);
      for (const [id, outcome] of [['k1', 'replied'], ['k2', 'ignored'], ['k3', 'approval_expired'], ['k4', 'notified']] as const) {
        ticket(store, id);
        store.createTask(`t-${id}`, 'oc_test_group', 2, id);
        store.updateTask(`t-${id}`, { state: 'done', outcome }, 3);
      }
      store.close();
      rewind(path);
      const upgraded = Store.open(path);
      expect(['k1', 'k2', 'k3', 'k4'].map((id) => upgraded.asks(id).map((ask) => ask.status))).toEqual([['answered'], ['withdrawn'], ['open'], ['answered']]);
      upgraded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Store for the read-only panel', () => {
  it('opens an existing database read-only: reads work, writes fail', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-store-ro-'));
    try {
      const file = join(dir, 'state.db');
      const writer = Store.open(file);
      writer.setSetting('k', 'v');
      const reader = Store.openReadOnly(file);
      expect(reader.getSetting('k')).toBe('v');
      expect(() => reader.setSetting('k', 'w')).toThrow();
      reader.close();
      writer.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a database that was never set up instead of creating it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-store-ro-'));
    try {
      expect(() => Store.openReadOnly(join(dir, 'missing.db'))).toThrow();
      const file = join(dir, 'empty.db');
      new DatabaseSync(file).close();
      expect(() => Store.openReadOnly(file)).toThrow(/jarvis run/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts messages and requests per conversation since a time', () => {
    const store = Store.open(':memory:');
    store.upsertMessage(makeMessage({ id: 'm1', createdAt: 5_000 }), 0, true);
    store.upsertMessage(makeMessage({ id: 'm2', createdAt: 6_000, senderId: owner }), 0, false);
    store.upsertMessage(makeMessage({ id: 'm3', createdAt: 100 }), 0, true);
    store.upsertMessage(makeMessage({ id: 'm4', conversationId: 'oc_test_group', createdAt: 7_000 }), 0, true);
    expect(store.conversationActivity(1_000)).toEqual([
      { conversationId: 'oc_test_dm', messages: 2, requests: 1, lastAt: 6_000 },
      { conversationId: 'oc_test_group', messages: 1, requests: 1, lastAt: 7_000 },
    ]);
  });

  it('lists settings by prefix, literally', () => {
    const store = Store.open(':memory:');
    store.setSetting('read.grant.t1', '["a"]');
    store.setSetting('read.grant.t2', '["b"]');
    store.setSetting('readXgrant.t3', 'no');
    store.setSetting('other', 'no');
    expect(store.settingsWithPrefix('read.grant.')).toEqual([
      { key: 'read.grant.t1', value: '["a"]' },
      { key: 'read.grant.t2', value: '["b"]' },
    ]);
  });

  it('counts tasks by state and approvals by kind and status since a time', () => {
    const store = Store.open(':memory:');
    store.createTask('t0', 'oc_test_dm', 10);
    store.createTask('t1', 'oc_test_dm', 2_000);
    store.createTask('t2', 'oc_test_dm', 3_000);
    store.updateTask('t2', { state: 'done' }, 3_000);
    expect(store.taskStateCounts(1_000)).toEqual({ open: 1, done: 1 });
    store.insertApproval({ id: 'a0', taskId: 't0', kind: 'reply', hash: 'h', nonce: 'n', payload: null, createdAt: 10, expiresAt: 99 });
    store.insertApproval({ id: 'a1', taskId: 't1', kind: 'reply', hash: 'h', nonce: 'n', payload: null, createdAt: 2_000, expiresAt: 9_000 });
    store.insertApproval({ id: 'a2', taskId: 't2', kind: 'reply', hash: 'h', nonce: 'n', payload: null, createdAt: 3_000, expiresAt: 9_000 });
    store.insertApproval({ id: 'a3', taskId: 't2', kind: 'clarify', hash: 'h', nonce: 'n', payload: null, createdAt: 3_000, expiresAt: 9_000 });
    store.resolveApproval('a2', 'approved', 3_500);
    expect(store.approvalStats(1_000)).toEqual([
      { kind: 'clarify', status: 'pending', count: 1 },
      { kind: 'reply', status: 'approved', count: 1 },
      { kind: 'reply', status: 'pending', count: 1 },
    ]);
  });

  it('lists the latest worker runs, newest first', () => {
    const store = Store.open(':memory:');
    store.createTask('t1', 'oc_test_dm', 0);
    store.insertWorkerRun({ id: 'w1', taskId: 't1', worker: 'codex', repo: null, brief: 'b', createdAt: 1 });
    store.insertWorkerRun({ id: 'w2', taskId: 't1', worker: 'codex', repo: 'example/repo', brief: 'b', createdAt: 2 });
    store.insertWorkerRun({ id: 'w3', taskId: 't1', worker: 'codex', repo: null, brief: 'b', createdAt: 3 });
    expect(store.recentWorkerRuns(2).map((run) => run.id)).toEqual(['w3', 'w2']);
  });

  it('numbers a task’s attachments f1, f2… across runs and purges them past retention', () => {
    const store = Store.open(':memory:');
    store.createTask('t1', 'oc_test_dm', 0);
    store.createTask('t2', 'oc_test_dm', 0);
    const file = (name: string, sha256: string) => ({ name, kind: 'csv', size: 3, sha256, verdict: 'clean' as const, preview: 'a,b', summary: null });
    let next = 0;
    const newId = () => `a${(next += 1)}`;
    const first = store.insertAttachments('t1', 'w1', [file('a.csv', 'a'.repeat(64)), file('b.csv', 'b'.repeat(64))], 10, newId);
    const second = store.insertAttachments('t1', 'w2', [file('c.csv', 'a'.repeat(64))], 20, newId);
    store.insertAttachments('t2', 'w3', [file('d.csv', 'd'.repeat(64))], 30, newId);
    expect([...first, ...second].map((record) => record.label)).toEqual(['f1', 'f2', 'f3']);
    expect(store.taskAttachments('t1').map((record) => [record.label, record.name, record.runId])).toEqual([
      ['f1', 'a.csv', 'w1'], ['f2', 'b.csv', 'w1'], ['f3', 'c.csv', 'w2'],
    ]);
    expect(store.taskAttachments('t2').map((record) => record.label)).toEqual(['f1']);
    expect(store.attachmentsBefore(15).map((record) => record.label)).toEqual(['f1', 'f2']);
    store.purgeAttachment('a1', 40);
    expect(store.taskAttachments('t1').map((record) => record.label)).toEqual(['f2', 'f3']);
    // Content-addressed: the file stays while another live record uses it.
    expect(store.attachmentInUse('a'.repeat(64))).toBe(true);
    store.purgeAttachment('a3', 40);
    expect(store.attachmentInUse('a'.repeat(64))).toBe(false);
    expect(store.attachmentsBefore(100).map((record) => record.name)).toEqual(['b.csv', 'd.csv']);
  });

  it('persists workflow runs across updates and links condition waits by workflowRunId', () => {
    const store = Store.open(':memory:');
    store.createTicket({
      id: 'tk1',
      title: 'Fix login 500',
      topicId: null,
      basis: { source: 'owner', thread: 'owner:w1', requesterId: 'ou_owner', strength: 'explicit', requestedAt: 1 },
      createdAt: 1,
    });
    const task = store.createTask('t1', 'oc_owner', 1, 'tk1');
    store.insertWorkflowRun({
      id: 'wf1',
      ticketId: 'tk1',
      taskId: task.id,
      conversationId: 'oc_owner',
      workflowId: 'bugfix-release',
      repo: 'my-org/web-app',
      state: 'running',
      currentStageId: 'investigate',
      stageAttempts: {},
      context: { summary: 'Login 500', ownerInitiated: true },
      spec: {
        id: 'bugfix-release',
        name: 'Bugfix',
        description: 'Fix and ship',
        stages: [{ id: 'investigate', name: 'Investigate', kind: 'delegate', mode: 'investigate', approval: 'auto' }],
      },
      createdAt: 10,
    });
    expect(store.activeWorkflowRunForTicket('tk1')?.id).toBe('wf1');
    store.updateWorkflowRun('wf1', { state: 'waiting_condition', stageAttempts: { investigate: 1 } }, 20);
    expect(store.getWorkflowRun('wf1')).toMatchObject({ state: 'waiting_condition', stageAttempts: { investigate: 1 }, updatedAt: 20 });

    store.addWait({
      id: 'w1',
      ticketId: 'tk1',
      workflowRunId: 'wf1',
      spec: { kind: 'checks_done', repo: 'my-org/web-app', number: 42, hours: 2 },
      createdAt: 20,
      deadlineAt: 7_220_000,
    });
    expect(store.openWaits('tk1')[0]?.workflowRunId).toBe('wf1');
    expect(store.openWorkflowRuns().map((r) => r.id)).toEqual(['wf1']);

    store.updateWorkflowRun('wf1', { state: 'done' }, 30);
    expect(store.activeWorkflowRunForTicket('tk1')).toBeNull();
    expect(store.openWorkflowRuns()).toEqual([]);
  });
});
