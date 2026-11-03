import type { BrainInput } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { systemPrompt, userPrompt } from './prompt.ts';

const input: BrainInput = {
  taskId: 't1',
  conversation: { kind: 'group', name: '测试群' },
  owner: { name: '主人', aliases: [] },
  history: [],
  requests: [
    { ref: 'm1', role: 'member', senderName: '同事甲', text: '@同事乙 帮忙看下这个问题', at: 0, mentionsOwner: false, mentionsOthers: ['同事乙'] },
    { ref: 'm2', role: 'member', senderName: '同事甲', text: '你也看看', at: 0, mentionsOwner: true, mentionsOthers: ['同事乙'] },
    { ref: 'm3', role: 'member', senderName: '同事甲', text: '大家好', at: 0, mentionsOwner: false },
    { ref: 'm4', role: 'member', senderName: '同事乙', text: '我也遇到了', at: 0, mentionsOwner: false, aside: true },
  ],
  canDelegate: false,
  workers: [],
  repos: [],
  workerReports: [],
  ownerNotes: [],
  contextIncomplete: false,
} as unknown as BrainInput;

describe('prompt', () => {
  it('marks who each message @s, and when the owner is not among them', () => {
    const lines = userPrompt(input).split('\n');
    expect(lines.find((line) => line.startsWith('[m1]'))).toContain('@同事乙（未 @ 主人）：');
    expect(lines.find((line) => line.startsWith('[m2]'))).toContain('@主人 @同事乙：');
    expect(lines.find((line) => line.startsWith('[m3]'))).toContain('（成员）：大家好');
    expect(lines.find((line) => line.startsWith('[m4]'))).toContain('（成员）〔仅供理解〕：我也遇到了');
  });

  it('tells the brain that a message @ing only others is not addressed to the owner', () => {
    expect(systemPrompt({ name: '主人', aliases: [] }, '')).toContain('只 @ 了别人、没有 @ 主人');
  });
});
