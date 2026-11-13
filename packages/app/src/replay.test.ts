import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainDecision, BrainInput, RouteDecision, RouteInput } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { formatReplayReport, parseReplayDataset, runReplay } from './replay.ts';

const dataset = `
owner: { name: 主人, aliases: [老板] }
cases:
  - name: 私聊求助
    conversation: { kind: p2p, name: 与同事甲的私聊 }
    messages:
      - { from: 同事甲, text: 登录接口 500 了，帮忙看下？ }
    expect: { addressed: true, decision: reply }
  - name: 群里闲聊
    conversation: { kind: group, name: 测试群 }
    messages:
      - { from: 同事乙, text: 午饭吃什么 }
    expect: { addressed: false }
  - name: 群里 @ 主人
    conversation: { kind: group, name: 测试群 }
    messages:
      - { from: 同事乙, text: 这周能上线吗, at_owner: true }
    expect: { addressed: true, decision: ignore }
  - name: 后续归入工单
    conversation: { kind: p2p, name: 与同事甲的私聊 }
    messages:
      - { from: 同事甲, text: 日志发你了 }
    tickets:
      - { id: k1, title: 登录接口 500, notes: 等日志, here: true }
    expect: { route: k1 }
`;

class FakeBrain {
  readonly inputs: BrainInput[] = [];
  readonly routes: RouteInput[] = [];
  async run(input: BrainInput): Promise<BrainDecision> {
    this.inputs.push(input);
    return { kind: 'reply', draft: '在看', confidence: 0.9, riskHint: 1, summary: 's' };
  }
  route = async (input: RouteInput): Promise<RouteDecision> => {
    this.routes.push(input);
    return { items: [{ refs: input.messages.map((message) => message.ref), target: { kind: 'new' } }], reason: 'r' };
  };
}

describe('parseReplayDataset', () => {
  it('reads cases and rejects malformed ones with the case named', () => {
    const parsed = parseReplayDataset(dataset);
    expect(parsed.cases.map((c) => c.name)).toEqual(['私聊求助', '群里闲聊', '群里 @ 主人', '后续归入工单']);
    expect(() => parseReplayDataset('cases: [{ name: x, conversation: { kind: chat, name: y }, messages: [], expect: {} }]')).toThrow(/x.*conversation.kind/u);
    expect(() => parseReplayDataset('cases: [{ name: x, conversation: { kind: p2p, name: y }, messages: [], expect: { decision: shout } }]')).toThrow(/expect.decision/u);
  });
});

describe('runReplay', () => {
  it('replays through the real kernel gate, scores the brain and the router, and lists what went wrong', async () => {
    const brain = new FakeBrain();
    const result = await runReplay(parseReplayDataset(dataset), brain);
    expect(result.gate).toEqual({ total: 3, correct: 3 });
    expect(result.decision).toEqual({ total: 2, correct: 1 });
    expect(result.route).toEqual({ total: 1, correct: 0 });
    expect(result.mismatches).toEqual([
      '群里 @ 主人：大脑决策应为 ignore，实际 reply',
      '后续归入工单：路由应为 k1，实际 new',
    ]);
    expect(brain.inputs[0]?.requests.map((r) => r.text)).toEqual(['登录接口 500 了，帮忙看下？']);
    // Delegating is a real option in replay, as in production.
    expect(brain.inputs[0]?.canDelegate).toBe(true);
    expect(brain.inputs[0]?.workers.map((worker) => worker.name)).toEqual(['codex']);
    expect(brain.routes[0]?.tickets).toEqual([{ id: 'k1', title: '登录接口 500', notes: '等日志', where: [], here: true, asks: [] }]);
    expect(formatReplayReport(result)).toEqual([
      '唤醒判定：3/3（100%）',
      '大脑决策：1/2（50%）',
      '路由：0/1（0%）',
      '不一致：',
      '- 群里 @ 主人：大脑决策应为 ignore，实际 reply',
      '- 后续归入工单：路由应为 k1，实际 new',
    ]);
  });

  it('without a brain checks the gate only, spending no tokens', async () => {
    const result = await runReplay(parseReplayDataset(dataset), null);
    expect(result.gate).toEqual({ total: 3, correct: 3 });
    expect(result.decision).toEqual({ total: 0, correct: 0 });
    expect(result.route).toEqual({ total: 0, correct: 0 });
  });

  it('the bundled sample dataset passes the gate on the current kernel', async () => {
    const sample = parseReplayDataset(readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'replay', 'sample.yaml'), 'utf8'));
    const result = await runReplay(sample, null);
    expect(result.mismatches).toEqual([]);
    expect(result.gate.total).toBeGreaterThanOrEqual(8);
  });
});
