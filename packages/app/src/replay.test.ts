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

  it('scores everything a round does together: one action too many or too few is a miss', async () => {
    const both = (name: string, decision: string) => `
  - name: ${name}
    conversation: { kind: p2p, name: 与同事甲的私聊 }
    messages: [{ from: 同事甲, text: 周四几点发版来着？另外登录 500 了 }]
    expect: { decision: ${decision} }`;
    const parsed = parseReplayDataset(`cases:${both('两件事', '[delegate, reply]')}${both('只该去查', 'delegate')}${both('还该问主人', '[reply, delegate, ask_owner]')}`);
    const brain = {
      run: async (): Promise<BrainDecision> => ({
        kind: 'reply', draft: '周四下午三点', confidence: 0.9, riskHint: 1, summary: 's',
        also: [{ kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查登录 500', repo: null, summary: 's' }],
      }),
    };
    const result = await runReplay(parsed, brain);
    expect(result.decision).toEqual({ total: 3, correct: 1 });
    expect(result.mismatches).toEqual([
      '只该去查：大脑决策应为 delegate，实际 reply + delegate',
      '还该问主人：大脑决策应为 reply + delegate + ask_owner，实际 reply + delegate',
    ]);
    expect(() => parseReplayDataset('cases: [{ name: x, conversation: { kind: p2p, name: y }, messages: [], expect: { decision: [reply, ignore] } }]')).toThrow(/expect.decision/u);
    expect(() => parseReplayDataset('cases: [{ name: x, conversation: { kind: p2p, name: y }, messages: [], expect: { decision: [] } }]')).toThrow(/expect.decision/u);
  });

  it('scores which topic a matter is filed under, or that none fits', async () => {
    const filed = (name: string, topic: string) => `
  - name: ${name}
    conversation: { kind: p2p, name: 与同事甲的私聊 }
    messages: [{ from: 同事甲, text: 老线什么时候切？ }]
    topics: [{ name: 发布, description: 发版和切流量 }, { name: 招聘 }]
    expect: { route: new, topic: ${topic} }`;
    const brain = new FakeBrain();
    brain.route = async (input) => {
      brain.routes.push(input);
      return { items: [{ refs: ['m1'], target: { kind: 'new' }, topic: brain.routes.length === 3 ? null : 't1' }], reason: 'r' };
    };
    const result = await runReplay(parseReplayDataset(`cases:${filed('归到发布', '发布')}${filed('归错了', '招聘')}${filed('都不属于', 'none')}`), brain);
    expect(brain.routes[0]?.topics).toEqual([{ ref: 't1', name: '发布', description: '发版和切流量', facts: [] }, { ref: 't2', name: '招聘', facts: [] }]);
    expect(result.topic).toEqual({ total: 3, correct: 2 });
    expect(result.route).toEqual({ total: 3, correct: 3 });
    expect(result.mismatches).toEqual(['归错了：主题应为 招聘，实际 发布']);
    expect(formatReplayReport(result)).toContain('主题归类：2/3（67%）');
    expect(() => parseReplayDataset('cases: [{ name: x, conversation: { kind: p2p, name: y }, messages: [], expect: { topic: 发布 } }]')).toThrow(/expect.topic/u);
  });

  describe('when the model cannot be reached', () => {
    const offline = () => new Error('router made no decision: Connection error.');
    /** Fails the first `times` calls of each kind, then answers. */
    const flaky = (times: number, error: () => Error = offline) => {
      const brain = new FakeBrain();
      const calls = { run: 0, route: 0 };
      return {
        calls,
        run: async (input: BrainInput) => {
          if ((calls.run += 1) <= times) throw error();
          return await brain.run(input);
        },
        route: async (input: RouteInput) => {
          if ((calls.route += 1) <= times) throw error();
          return await brain.route(input);
        },
      };
    };

    it('tries again, and scores as if nothing had happened', async () => {
      const brain = flaky(2);
      const result = await runReplay(parseReplayDataset(dataset), brain, { retryDelaysMs: [0, 0] });
      expect(brain.calls).toEqual({ run: 4, route: 3 });
      expect(result.unmeasured).toEqual([]);
      expect(result).toMatchObject({ gate: { total: 3, correct: 3 }, decision: { total: 2, correct: 1 }, route: { total: 1, correct: 0 } });
    });

    it('leaves out what it could not measure, says so, and keeps the rest', async () => {
      const brain = flaky(2);
      const result = await runReplay(parseReplayDataset(dataset), brain, { retryDelaysMs: [0] });
      // The brain was woken: that much is known without an answer from it.
      expect(result.gate).toEqual({ total: 3, correct: 3 });
      expect(result.decision).toEqual({ total: 1, correct: 0 });
      expect(result.route).toEqual({ total: 0, correct: 0 });
      expect(result.unmeasured).toEqual(['私聊求助：大脑决策', '后续归入工单：路由']);
      expect(result.mismatches).toEqual(['群里 @ 主人：大脑决策应为 ignore，实际 reply']);
      expect(formatReplayReport(result).slice(-3)).toEqual(['没测成（连不上模型，不计入准确率）：', '- 私聊求助：大脑决策', '- 后续归入工单：路由']);
    });

    it('stops calling after three cases in a row without a connection', async () => {
      const brain = flaky(Infinity);
      const one = (name: string) => `
  - name: ${name}
    conversation: { kind: p2p, name: 与同事甲的私聊 }
    messages: [{ from: 同事甲, text: 帮忙看下 }]
    expect: { decision: reply }`;
      const result = await runReplay(parseReplayDataset(`cases:${['一', '二', '三', '四', '五'].map(one).join('')}`), brain, { retryDelaysMs: [0] });
      expect(brain.calls.run).toBe(6);
      expect(result.unmeasured).toHaveLength(5);
      expect(result.gate).toEqual({ total: 5, correct: 5 });
    });

    it('counts a model that answered without deciding as a miss, at once', async () => {
      const brain = flaky(Infinity, () => new Error('brain made no decision: no tool call'));
      const result = await runReplay(parseReplayDataset(dataset), brain, { retryDelaysMs: [0] });
      expect(brain.calls).toEqual({ run: 2, route: 1 });
      expect(result.unmeasured).toEqual([]);
      expect(result).toMatchObject({ gate: { total: 3, correct: 3 }, decision: { total: 2, correct: 0 }, route: { total: 1, correct: 0 } });
      expect(result.mismatches).toEqual([
        '私聊求助：大脑决策应为 reply，实际 没有结果（brain made no decision: no tool call）',
        '群里 @ 主人：大脑决策应为 ignore，实际 没有结果（brain made no decision: no tool call）',
        '后续归入工单：路由应为 k1，实际 没有结果（brain made no decision: no tool call）',
      ]);
    });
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
