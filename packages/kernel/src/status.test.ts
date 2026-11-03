import { pause } from './engine.ts';
import { Store } from './store.ts';
import type { CapabilityContext } from './types.ts';
import { describe, expect, it } from 'vitest';
import { jarvisStatusCapability } from './status.ts';

const ctx: CapabilityContext = { taskId: 't0', conversationId: 'oc_test_owner_bot', caller: 'brain', signal: new AbortController().signal };

describe('jarvis.status', () => {
  it('reports mode, pending approvals and uncertain tasks by conversation name, and the pause state', async () => {
    const store = Store.open(':memory:');
    store.createTask('t1', 'oc_test_group', 1_000);
    store.insertApproval({ id: 'a1', taskId: 't1', kind: 'reply', hash: 'h', nonce: 'n', payload: null, createdAt: 1_000, expiresAt: 999_000 });
    store.createTask('t2', 'oc_test_dm', 2_000);
    store.updateTask('t2', { state: 'uncertain', outcome: 'send_interrupted' }, 2_000);
    const capability = jarvisStatusCapability({
      store,
      mode: () => 'auto',
      label: (conversationId) => (conversationId === 'oc_test_group' ? '测试群' : '与同事甲的私聊'),
      now: () => 61_000,
    });
    const result = await capability.execute({}, ctx);
    expect(result).toEqual({
      paused: false,
      mode: 'auto',
      pendingApprovals: [{ conversation: '测试群', kind: 'reply', waitingMinutes: 1 }],
      uncertain: [{ conversation: '与同事甲的私聊', outcome: 'send_interrupted' }],
      runningWorkers: [],
    });
    expect(JSON.stringify(result)).not.toContain('oc_');
    expect(capability.risk({}, ctx)).toBe(0);
    pause(store, 3_000);
    await expect(capability.execute({}, ctx)).resolves.toMatchObject({ paused: true, pendingApprovals: [] });
    store.close();
  });
});
