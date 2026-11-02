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

  it('purges message bodies past retention', () => {
    const store = Store.open(':memory:');
    store.upsertMessage(makeMessage({ id: 'old', createdAt: 5 }), 0);
    store.upsertMessage(makeMessage({ id: 'new', createdAt: 50 }), 0);
    store.purgeBefore(10);
    expect(store.getMessage('old')).toBeNull();
    expect(store.getMessage('new')).not.toBeNull();
  });
});
