import type { CapabilityContext } from '@im-jarvis/kernel';
import { makeMessage } from '@im-jarvis/kernel/testing';
import { describe, expect, it, vi } from 'vitest';
import { imHistoryCapability } from './index.ts';

const ctx: CapabilityContext = { taskId: 't1', conversationId: 'oc_test_dm', caller: 'brain', signal: new AbortController().signal };

describe('im.history.read', () => {
  it('reads only the task conversation and strips platform IDs', async () => {
    const source = vi.fn(() => [
      makeMessage({ id: 'om_1', senderId: 'ou_test_owner', senderName: '主人', text: '早', createdAt: 0 }),
      makeMessage({ id: 'om_2', recalled: true, text: null }),
    ]);
    const capability = imHistoryCapability({ source, ownerId: 'ou_test_owner', now: () => 2 * 86_400_000 });
    const result = await capability.execute({ days: 1, limit: 10 }, ctx);
    expect(source).toHaveBeenCalledWith('oc_test_dm', 86_400_000, 10);
    expect(result).toEqual([{ sender: '主人', role: 'owner', at: '1970-01-01T00:00:00.000Z', text: '早' }]);
    expect(JSON.stringify(result)).not.toContain('om_');
    expect(capability.risk({ days: 1, limit: 10 }, ctx)).toBe(0);
  });
});
