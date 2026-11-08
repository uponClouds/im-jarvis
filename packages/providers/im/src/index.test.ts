import type { CapabilityContext } from '@im-jarvis/kernel';
import { makeMessage } from '@im-jarvis/kernel/testing';
import { describe, expect, it, vi } from 'vitest';
import { imConversationReadCapability, imConversationsCapability, imGrantedReadCapability, imHistoryCapability } from './index.ts';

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

const directory = () => [
  { id: 'oc_test_group', name: '后端测试群', kind: 'group' as const },
  { id: 'oc_test_group2', name: '前端测试群', kind: 'group' as const },
  { id: 'oc_test_dm', name: '与同事甲的私聊', kind: 'p2p' as const },
];

describe('im.conversations.list', () => {
  it('lists watched conversations by name and kind, without platform IDs', async () => {
    const capability = imConversationsCapability({ conversations: directory });
    const result = await capability.execute({}, ctx);
    expect(result).toEqual([{ name: '后端测试群', kind: 'group' }, { name: '前端测试群', kind: 'group' }, { name: '与同事甲的私聊', kind: 'p2p' }]);
    expect(capability.risk({}, ctx)).toBe(0);
  });
});

describe('im.conversation.read', () => {
  const source = vi.fn((conversationId: string) => [makeMessage({ id: 'om_1', conversationId, senderName: '同事甲', text: `来自 ${conversationId === 'oc_test_dm' ? '私聊' : '群'}`, createdAt: 0 })]);
  const capability = imConversationReadCapability({ conversations: directory, source, ownerId: 'ou_test_owner', now: () => 86_400_000 });

  it('reads a watched conversation picked by exact or unique partial name', async () => {
    await expect(capability.execute({ conversation: '与同事甲的私聊', days: 1, limit: 5 }, ctx)).resolves.toEqual([
      { sender: '同事甲', role: 'member', at: '1970-01-01T00:00:00.000Z', text: '来自 私聊' },
    ]);
    await capability.execute({ conversation: '后端', days: 1, limit: 5 }, ctx);
    expect(source).toHaveBeenLastCalledWith('oc_test_group', 0, 5);
    expect(capability.targets({ conversation: '后端', days: 1, limit: 5 }, ctx)).toEqual(['conversation:后端']);
  });

  it('refuses unknown or ambiguous names and lists what exists', async () => {
    await expect(capability.execute({ conversation: '运营群', days: 1, limit: 5 }, ctx)).rejects.toThrow(/找不到.*后端测试群/u);
    await expect(capability.execute({ conversation: '测试群', days: 1, limit: 5 }, ctx)).rejects.toThrow(/多个.*后端测试群.*前端测试群/u);
  });
});

describe('im.granted.read', () => {
  const source = () => [makeMessage({ id: 'om_1', senderId: 'ou_test_peer', senderName: '同事乙', text: '令牌在系统里申请', createdAt: 0 })];
  const capability = () => imGrantedReadCapability({ conversations: directory, source, ownerId: 'ou_test_owner', now: () => 86_400_000 });

  it('reads a conversation the owner allowed for this task, by name', async () => {
    const allowed = { ...ctx, readable: ['oc_test_group'] };
    await expect(capability().execute({ conversation: '后端', days: 1, limit: 10 }, allowed)).resolves.toEqual([
      { sender: '同事乙', role: 'member', at: '1970-01-01T00:00:00.000Z', text: '令牌在系统里申请' },
    ]);
    expect(capability().risk({ conversation: '后端', days: 1, limit: 10 }, allowed)).toBe(0);
  });

  it('refuses conversations the owner did not allow, without naming the others', async () => {
    await expect(capability().execute({ conversation: '前端', days: 1, limit: 10 }, { ...ctx, readable: ['oc_test_group'] })).rejects.toThrow('没有允许');
    await expect(capability().execute({ conversation: '后端', days: 1, limit: 10 }, ctx)).rejects.toThrow('没有允许');
    await expect(capability().execute({ conversation: '前端', days: 1, limit: 10 }, { ...ctx, readable: ['oc_test_group'] })).rejects.not.toThrow('后端');
  });
});
