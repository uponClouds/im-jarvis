import { CapabilityUserError } from '@im-jarvis/kernel';
import type { CapabilityContext } from '@im-jarvis/kernel';
import { makeMessage } from '@im-jarvis/kernel/testing';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';
import { imageRef, imConversationImageCapability, imConversationReadCapability, imConversationsCapability, imGrantedReadCapability, imHistoryCapability } from './index.ts';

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
  it('lists watched conversations by name, kind and platform, without platform IDs', async () => {
    const mixed = () => [
      ...directory(),
      { id: 'C0TESTSL', name: '后端测试群', kind: 'group' as const, platform: 'slack' as const },
    ];
    const capability = imConversationsCapability({ conversations: mixed });
    const result = await capability.execute({}, ctx);
    expect(result).toEqual([
      { name: '后端测试群', kind: 'group', platform: 'lark' },
      { name: '前端测试群', kind: 'group', platform: 'lark' },
      { name: '与同事甲的私聊', kind: 'p2p', platform: 'lark' },
      { name: '后端测试群', kind: 'group', platform: 'slack' },
    ]);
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

  it('disambiguates same-named Lark and Slack conversations by platform or prefix', async () => {
    const mixed = () => [
      { id: 'oc_test_rel', name: 'release', kind: 'group' as const, platform: 'lark' as const },
      { id: 'C0TESTREL', name: 'release', kind: 'group' as const, platform: 'slack' as const },
    ];
    const read = imConversationReadCapability({ conversations: mixed, source, ownerId: 'ou_test_owner', now: () => 86_400_000, timeZone: 'Asia/Shanghai' });
    await expect(read.execute({ conversation: 'release', days: 1, limit: 5 }, ctx)).rejects.toThrow(CapabilityUserError);
    await expect(read.execute({ conversation: 'release', days: 1, limit: 5 }, ctx)).rejects.toThrow(/飞书 · release.*Slack · release/u);
    const entries = await read.execute({ conversation: 'release', platform: 'slack', days: 1, limit: 5 }, ctx) as { at: string }[];
    expect(source).toHaveBeenLastCalledWith('C0TESTREL', 0, 5);
    expect(entries[0]?.at).toBe('1970-01-01 08:00');
    await read.execute({ conversation: '飞书 · release', days: 1, limit: 5 }, ctx);
    expect(source).toHaveBeenLastCalledWith('oc_test_rel', 0, 5);
  });

  it('falls back to remote channel history (up to 30 days) when local cache is empty or incomplete, dedupes, and caches fetched rows', async () => {
    const now = 20 * 86_400_000;
    const local = vi.fn(() => [] as ReturnType<typeof makeMessage>[]);
    const fetched: ReturnType<typeof makeMessage>[] = [];
    const remote = vi.fn(async () => [
      makeMessage({ id: 'om_old', conversationId: 'oc_test_group', senderName: '财务甲', text: '发票抬头需修改', createdAt: now - 10 * 86_400_000 }),
      makeMessage({ id: 'om_new', conversationId: 'oc_test_group', senderName: '财务乙', text: '补一下单据', createdAt: now - 2 * 86_400_000 }),
    ]);
    const read = imConversationReadCapability({
      conversations: directory,
      source: local,
      remote,
      onFetched: (msgs) => fetched.push(...msgs),
      ownerId: 'ou_test_owner',
      now: () => now,
    });
    expect(Check(read.parameters, { conversation: '后端', days: 14, limit: 50 })).toBe(true);
    expect(Check(read.parameters, { conversation: '后端', days: 30, limit: 50 })).toBe(true);
    expect(Check(read.parameters, { conversation: '后端', days: 31, limit: 50 })).toBe(false);

    const entries = await read.execute({ conversation: '后端', days: 14, limit: 10 }, ctx) as { sender: string; text: string }[];
    expect(remote).toHaveBeenCalledWith({ conversationId: 'oc_test_group', sinceMs: now - 14 * 86_400_000, signal: ctx.signal });
    expect(entries.map((e) => `${e.sender}:${e.text}`)).toEqual(['财务甲:发票抬头需修改', '财务乙:补一下单据']);
    expect(fetched.map((m) => m.id)).toEqual(['om_old', 'om_new']);

    // When remote fails and local is empty, surface a clear CapabilityUserError instead of returning a silent [].
    const failing = imConversationReadCapability({
      conversations: directory,
      source: () => [],
      remote: async () => { throw new Error('lark api 99991672: no permission'); },
      ownerId: 'ou_test_owner',
      now: () => now,
    });
    await expect(failing.execute({ conversation: '后端', days: 7, limit: 10 }, ctx)).rejects.toThrow(CapabilityUserError);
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

  it('disambiguates granted conversations across platforms when both share a name', async () => {
    const mixed = () => [
      { id: 'oc_test_rel', name: 'release', kind: 'group' as const, platform: 'lark' as const },
      { id: 'C0TESTREL', name: 'release', kind: 'group' as const, platform: 'slack' as const },
    ];
    const readSource = vi.fn((conversationId: string) => [makeMessage({ id: 'm1', conversationId, senderName: '同事乙', text: conversationId, createdAt: 0 })]);
    const cap = imGrantedReadCapability({ conversations: mixed, source: readSource, ownerId: 'ou_test_owner', now: () => 86_400_000 });
    const allowed = { ...ctx, readable: ['oc_test_rel', 'C0TESTREL'] };
    await cap.execute({ conversation: 'release', platform: 'slack', days: 1, limit: 10 }, allowed);
    expect(readSource).toHaveBeenLastCalledWith('C0TESTREL', 0, 10);
  });
});

describe('images in another conversation', () => {
  const directory = () => [{ id: 'oc_test_group', name: '后端测试群', kind: 'group' as const }];
  const messages = [
    makeMessage({ id: 'om_img', conversationId: 'oc_test_group', text: '[图片]', images: ['img_key_1', 'img_key_2'], createdAt: 1_000 }),
    makeMessage({ id: 'om_txt', conversationId: 'oc_test_group', text: '看上面', createdAt: 2_000 }),
  ];
  const source = vi.fn(() => messages);

  it('lists each message\'s images by a reference, never the platform keys', async () => {
    const read = imConversationReadCapability({ conversations: directory, source, ownerId: 'ou_test_owner', now: () => 86_400_000 });
    const result = await read.execute({ conversation: '后端', days: 1, limit: 10 }, ctx) as { images?: string[] }[];
    expect(result[0]?.images).toEqual([imageRef('om_img', 'img_key_1'), imageRef('om_img', 'img_key_2')]);
    expect(result[1]?.images).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('img_key');
  });

  it('downloads one referenced image for the brain to look at', async () => {
    const downloads: unknown[] = [];
    const view = imConversationImageCapability({
      conversations: directory, source, now: () => 86_400_000,
      download: async (input) => { downloads.push(input); return { mimeType: 'image/png', data: 'aGVsbG8=' }; },
    });
    expect(view.name).toBe('im.conversation.image');
    const result = await view.execute({ conversation: '后端', image: imageRef('om_img', 'img_key_2'), days: 7 }, ctx);
    expect(result).toEqual({ $image: { mimeType: 'image/png', data: 'aGVsbG8=' }, from: '同事甲' });
    expect(downloads).toEqual([expect.objectContaining({ messageId: 'om_img', imageKey: 'img_key_2' })]);
    expect(Check(view.parameters, { conversation: '后端', image: imageRef('om_img', 'img_key_2') })).toBe(true);
    await expect(view.execute({ conversation: '后端', image: imageRef('om_img', 'img_key_2') }, ctx)).resolves.toMatchObject({ from: '同事甲' });
    await expect(view.execute({ conversation: '后端', image: 'img-0000000000', days: 7 }, ctx)).rejects.toThrow(CapabilityUserError);
  });
});
