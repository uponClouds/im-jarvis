import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Store } from './store.ts';
import { makeMessage } from './testing.ts';

const owner = 'ou_test_owner';

describe('Store', () => {
  it('grants the lease to one holder until it expires', () => {
    const store = Store.open(':memory:');
    expect(store.acquireLease('a', 0, 100)).toBe(true);
    expect(store.acquireLease('b', 50, 100)).toBe(false);
    expect(store.acquireLease('a', 60, 100)).toBe(true);
    expect(store.acquireLease('b', 161, 100)).toBe(true);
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

  it('keeps topics with what they cover and their remembered facts', () => {
    const store = Store.open(':memory:');
    store.upsertTopic({ id: 'p1', name: '发布', conversations: ['oc_test_group'], repos: ['example/app'], keywords: ['release', '发版'] }, 1);
    store.upsertTopic({ id: 'p1', name: '发布', conversations: ['oc_test_group', 'oc_test_dm'], repos: ['example/app'], keywords: ['release'] }, 2);
    expect(store.topics()).toEqual([{ id: 'p1', name: '发布', conversations: ['oc_test_group', 'oc_test_dm'], repos: ['example/app'], keywords: ['release'], createdAt: 1, updatedAt: 2 }]);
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
