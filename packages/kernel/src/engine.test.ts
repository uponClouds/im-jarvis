import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { AttachmentArchive } from './attachments.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { clarifyInputName } from './approval.ts';
import { WatchedConversations } from './conversations.ts';
import { Engine, isNewerVersion, isPaused, isTransientModelError, pause, requestControlCard, resume, workerTimeoutMs } from './engine.ts';
import { forgeKey, matchRepo, RoutedForge } from './forge.ts';
import type { ChangeState, ForgeNotice, ForgeWatch } from './forge.ts';
import { githubKey } from './github.ts';
import type { GitHubNotice, GitHubWatch, PullState } from './github.ts';
import type { HttpProbe } from './waits.ts';
import type { WorkflowSpec } from './workflow.ts';
import type { ConfigEditor, EngineConfig, EngineDeps } from './engine.ts';
import { Store } from './store.ts';
import { FakeChannel, MemoryLearnedPlaybook, emptyHub, fakeSecrets, makeMessage } from './testing.ts';
import { DeliveryRejectedError, OwnerCardExpiredError } from './types.ts';
import type { UserLoginResult } from './types.ts';
import type { Brain, BrainDecision, BrainInput, LocalActionCheck, LocalActionVerdict, RouteAsk, RouteDecision, RouteInput, RouteTarget, CapabilityContext, CapabilityHub, CardAction, Message, OwnerCard, OwnerDecision, OwnerTaskInput, ProposedChange, TopicSuggestion, TopicSuggestionInput, Worker, WorkerTask } from './types.ts';

const owner = 'ou_test_owner';
const dm = 'oc_test_dm';
const group = 'oc_test_group';
const testBot = 'cli_test_bot';

class ScriptedBrain implements Brain {
  readonly inputs: BrainInput[] = [];
  readonly routeInputs: RouteInput[] = [];
  readonly #decisions: (BrainDecision | Error | ((input: BrainInput) => BrainDecision))[];
  /** Set to give this brain a router; each call takes the next route. */
  routes: (RouteDecision | Error)[] | null = null;

  constructor(decisions: (BrainDecision | Error | ((input: BrainInput) => BrainDecision))[]) {
    this.#decisions = decisions;
  }

  get route(): ((input: RouteInput) => Promise<RouteDecision>) | undefined {
    const routes = this.routes;
    if (routes === null) return undefined;
    return async (input: RouteInput) => {
      this.routeInputs.push(input);
      const next = routes.shift();
      if (next === undefined) throw new Error('no scripted route');
      if (next instanceof Error) throw next;
      return next;
    };
  }

  /** Set to let this brain judge local actions; each call takes the next verdict. */
  judgements: (LocalActionVerdict | Error)[] | null = null;
  readonly judgeInputs: LocalActionCheck[] = [];

  get judgeLocal(): ((input: LocalActionCheck) => Promise<LocalActionVerdict>) | undefined {
    const judgements = this.judgements;
    if (judgements === null) return undefined;
    return async (input: LocalActionCheck) => {
      this.judgeInputs.push(input);
      const next = judgements.shift();
      if (next === undefined) throw new Error('no scripted verdict');
      if (next instanceof Error) throw next;
      return next;
    };
  }

  /** Set to let this brain suggest topics; each call takes the next suggestion. */
  suggestions: (TopicSuggestion | null | Error)[] | null = null;
  readonly suggestInputs: TopicSuggestionInput[] = [];

  get suggestTopic(): ((input: TopicSuggestionInput) => Promise<TopicSuggestion | null>) | undefined {
    const suggestions = this.suggestions;
    if (suggestions === null) return undefined;
    return async (input: TopicSuggestionInput) => {
      this.suggestInputs.push(input);
      const next = suggestions.shift();
      if (next === undefined) throw new Error('no scripted suggestion');
      if (next instanceof Error) throw next;
      return next;
    };
  }

  /** Capability calls each run makes before deciding, as a brain using tools would. */
  calls: string[] = [];

  run = async (input: BrainInput): Promise<BrainDecision> => {
    this.inputs.push(input);
    for (const name of this.calls) await input.capabilities.invoke(name, {});
    const next = this.#decisions.shift();
    if (next === undefined) throw new Error('no scripted decision');
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(input) : next;
  }
}

const ignoreDecision = (): BrainDecision => ({ kind: 'ignore', summary: '无需处理' });

const reply = (draft: string, extra: Partial<Extract<BrainDecision, { kind: 'reply' }>> = {}): BrainDecision => ({
  kind: 'reply',
  draft,
  confidence: 0.95,
  riskHint: 0,
  summary: '对方问发版时间',
  ...extra,
});

function setup(decisions: (BrainDecision | Error | ((input: BrainInput) => BrainDecision))[], config: Partial<EngineConfig> = {}, workers: Worker[] = [], hub: CapabilityHub = emptyHub, givenStore?: Store, github?: GitHubWatch, http?: HttpProbe, extra: Partial<EngineDeps> = {}) {
  let clock = 10_000;
  let ids = 0;
  const store = givenStore ?? Store.open(':memory:');
  const channel = new FakeChannel();
  const brain = new ScriptedBrain(decisions);
  const engine = new Engine({
    store,
    channel,
    brain,
    hub,
    workers,
    ...(github === undefined ? {} : { github }),
    ...(http === undefined ? {} : { http }),
    ...extra,
    now: () => clock,
    newId: () => `id${(ids += 1)}`,
    log: { info() {}, warn() {}, error() {} },
    config: {
      owner: { id: owner, name: '主人', aliases: ['老板'] },
      mode: 'ask',
      conversations: new Map([
        [dm, { kind: 'p2p', name: '与同事甲的私聊' }],
        [group, { kind: 'group', name: '测试群', testBots: [testBot] }],
      ]),
      reportAllDecisions: false,
      approvalTtlMs: 60_000,
      autoConfidenceThreshold: 0.8,
      ownerActiveWindowMs: 5_000,
      historyWindowMs: 86_400_000,
      retentionMs: 7 * 86_400_000,
      maxClarifyRounds: 3,
      replyMark: 'Agent Reply',
      brainGrant: [],
      concurrency: 2,
      loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
      repos: ['example/app'],
      maxDelegations: 2,
      workerTimeoutMs: 60_000,
      ...config,
    },
  });
  const advance = (ms: number) => { clock += ms; };
  const receive = async (id: string, overrides: Parameters<typeof makeMessage>[0] extends infer T ? Partial<T> : never = {}) => {
    await engine.handle({ type: 'message', message: makeMessage({ id, conversationId: dm, createdAt: clock, ...overrides }) });
    await engine.idle({ workers: false });
  };
  const click = async (cardIndex: number, buttonIndex: number, overrides: Partial<CardAction> = {}) => {
    const sent = channel.cards[cardIndex];
    if (sent === undefined) throw new Error('no such card');
    const button = sent.card.buttons[buttonIndex];
    if (button === undefined) throw new Error('no such button');
    await engine.handle({
      type: 'card_action',
      action: {
        eventId: `ev${(ids += 1)}`,
        operatorId: owner,
        cardMessageId: sent.messageId,
        value: button.value,
        formValue: {},
        ...overrides,
      },
    });
    await engine.idle();
  };
  return { store, channel, brain, engine, advance, receive, click, deps: { store, channel, brain, hub, workers, now: () => clock, newId: () => `id${(ids += 1)}`, log: { info() {}, warn() {}, error() {} }, config: engine.config } };
}

/** The same dependencies as a setup's engine, to build a variant of it. */
function engineDeps(t: ReturnType<typeof setup>) {
  return t.deps;
}

describe('Engine tickets', () => {
  const day = 86_400_000;

  it('keys a Slack conversation\'s threads and tickets as Slack, and follows them there', async () => {
    const slackDm = 'D0TESTDM1';
    const slackChannel = 'C0TESTCH1';
    const t = setup([ignoreDecision(), ignoreDecision(), ignoreDecision()], {
      conversations: new Map([
        [dm, { kind: 'p2p', name: '与同事甲的私聊' }],
        [slackDm, { kind: 'p2p', name: '与同事乙的 Slack 私聊', platform: 'slack' }],
        [slackChannel, { kind: 'group', name: 'Slack 频道', platform: 'slack' }],
      ]),
    });
    await t.receive('m1', { conversationId: slackDm, senderId: 'U0TESTB', senderName: '同事乙', text: '登录接口 500 了' });
    const ticket = t.store.getTicket(t.store.getTask('id1')?.ticketId ?? '');
    expect(ticket).toMatchObject({ basis: { source: 'slack', thread: `slack:${slackDm}`, requesterId: 'U0TESTB' } });
    expect(t.store.ticketSubscriptions(ticket?.id ?? '')).toEqual([`slack:${slackDm}`]);
    // A follow-up in the same Slack chat stays on that ticket.
    t.advance(60_000);
    await t.receive('m2', { conversationId: slackDm, senderId: 'U0TESTB', senderName: '同事乙', text: '日志在这里', createdAt: 70_000 });
    expect(t.store.openTickets()).toHaveLength(1);
    // A topic in a Slack channel, addressed to the owner.
    t.advance(60_000);
    await t.receive('m3', { conversationId: slackChannel, senderId: 'U0TESTC', senderName: '同事丙', text: '@主人 看下', mentions: [{ id: owner }], threadId: '1700000000.000100', createdAt: 130_000 });
    const topic = t.store.openTickets().find((open) => open.basis.thread.startsWith(`slack:${slackChannel}`));
    expect(topic?.basis.thread).toBe(`slack:${slackChannel}#1700000000.000100`);
  });

  it('opens a ticket for a private-chat request and resumes it within a day, then opens a new one', async () => {
    const t = setup([ignoreDecision(), ignoreDecision(), ignoreDecision()]);
    await t.receive('om_1', { text: '登录接口 500 了' });
    const first = t.store.getTask('id1');
    expect(first?.ticketId).not.toBeNull();
    const ticket = t.store.getTicket(first?.ticketId ?? '');
    expect(ticket).toMatchObject({ state: 'open', title: '登录接口 500 了', basis: { source: 'lark', thread: `lark:${dm}`, strength: 'explicit' } });
    expect(t.store.ticketSubscriptions(ticket?.id ?? '')).toEqual([`lark:${dm}`]);

    t.store.updateTicket(ticket?.id ?? '', { state: 'ended' }, 10_000);
    t.advance(day - 1_000);
    await t.receive('om_2', { text: '修好了吗' });
    expect(t.store.getTicket(ticket?.id ?? '')?.state).toBe('open');
    expect(t.store.ticketTasks(ticket?.id ?? '')).toHaveLength(2);

    t.store.updateTicket(ticket?.id ?? '', { state: 'ended' }, 10_000 + day - 1_000);
    t.advance(2 * day);
    await t.receive('om_3', { text: '另一个问题' });
    expect(t.store.openTickets().map((k) => k.title)).toEqual(['另一个问题']);
  });

  it('keeps a group requester\'s later messages on their open ticket without a new @', async () => {
    const t = setup([ignoreDecision(), ignoreDecision()]);
    await t.receive('om_1', { conversationId: group, text: '@主人 CI 挂了', mentions: [{ id: owner }] });
    t.advance(2 * 3_600_000);
    await t.receive('om_2', { conversationId: group, text: '日志在这里', createdAt: 10_000 + 2 * 3_600_000 });
    await t.receive('om_3', { conversationId: group, senderId: 'ou_test_b', senderName: '同事乙', text: '午饭吃什么', createdAt: 10_000 + 2 * 3_600_000 });
    const [ticket] = t.store.openTickets();
    expect(t.store.openTickets()).toHaveLength(1);
    expect(t.store.ticketSubscriptions(ticket?.id ?? '')).toEqual([`lark:${group}@ou_test_colleague`]);
    expect(t.brain.inputs.map((input) => input.requests.filter((m) => m.aside !== true).map((m) => m.text))).toEqual([['@主人 CI 挂了'], ['日志在这里']]);
    expect(t.store.ticketTasks(ticket?.id ?? '')).toHaveLength(2);
  });

  it('takes anyone\'s message in a topic its ticket follows, and never a stopped ticket\'s', async () => {
    const t = setup([ignoreDecision(), ignoreDecision(), ignoreDecision()]);
    const topic = { conversationId: group, threadId: 'omt_test_9', rootId: 'om_root', parentId: 'om_root' };
    await t.receive('om_1', { ...topic, text: '@主人 看下这个', mentions: [{ id: owner }] });
    const [ticket] = t.store.openTickets();
    expect(t.store.ticketSubscriptions(ticket?.id ?? '')).toEqual([`lark:${group}#omt_test_9`]);
    await t.receive('om_2', { ...topic, senderId: 'ou_test_b', senderName: '同事乙', text: '我这边也复现了' });
    expect(t.brain.inputs).toHaveLength(2);
    t.store.updateTicket(ticket?.id ?? '', { state: 'stopped' }, 10_000);
    await t.receive('om_3', { ...topic, senderId: 'ou_test_b', senderName: '同事乙', text: '还在吗' });
    expect(t.brain.inputs).toHaveLength(2);
  });

  it('opens a new ticket for a new request on a group\'s main timeline instead of reopening an ended one', async () => {
    const t = setup([ignoreDecision(), ignoreDecision()]);
    await t.receive('om_1', { conversationId: group, text: '@主人 CI 挂了', mentions: [{ id: owner }] });
    const [first] = t.store.openTickets();
    t.store.updateTicket(first?.id ?? '', { state: 'ended' }, 10_000);
    t.advance(3_600_000);
    await t.receive('om_2', { conversationId: group, text: '@主人 另一件事', mentions: [{ id: owner }] });
    expect(t.store.openTickets().map((k) => k.title)).toEqual(['@主人 另一件事']);
    expect(t.store.getTicket(first?.id ?? '')?.state).toBe('ended');
  });

  it('gives the brain the ticket with its notes and earlier rounds, and keeps the notes it writes', async () => {
    const t = setup([
      { ...ignoreDecision(), ticket: { note: '同事甲反馈登录 500，等日志' } },
      ignoreDecision(),
    ]);
    await t.receive('om_1', { text: '登录接口 500 了' });
    t.advance(2 * day);
    t.store.updateTicket(t.store.openTickets()[0]?.id ?? '', {}, t.store.openTickets()[0]?.updatedAt ?? 0);
    await t.receive('om_2', { text: '日志发你了' });
    const input = t.brain.inputs[1];
    expect(input?.ticket).toMatchObject({ title: '登录接口 500 了', notes: '同事甲反馈登录 500，等日志', requester: '同事甲' });
    expect(input?.ticket?.earlier).toEqual([{ at: 10_000, outcome: 'ignored', summary: '无需处理' }]);
    expect(input?.history.map((m) => m.text)).toContain('登录接口 500 了');
  });

  it('ends the ticket when the brain says it is done, after an approved reply is sent', async () => {
    const t = setup([
      (input) => reply('已修复，请再试', { ticket: { done: true }, resolves: input.ticket?.asks?.map((ask) => ask.id) ?? [] }),
      // Without a router a thank-you opens an ask too; the brain closes it as needing no answer.
      (input) => ({ ...ignoreDecision(), ticket: { done: true }, asks: (input.ticket?.asks ?? []).map((ask) => ({ id: ask.id, status: 'withdrawn' as const, why: '道谢' })) }),
    ]);
    await t.receive('om_1', { text: '登录接口 500 了' });
    const [ticket] = t.store.openTickets();
    expect(t.store.getTicket(ticket?.id ?? '')?.state).toBe('open');
    await t.click(0, 0);
    expect(t.channel.replies).toHaveLength(1);
    expect(t.store.getTicket(ticket?.id ?? '')?.state).toBe('ended');
    await t.receive('om_2', { text: '谢谢' });
    expect(t.store.getTicket(ticket?.id ?? '')?.state).toBe('ended');
  });

  it('files new tickets under a topic by conversation, repo or keyword, and keeps what the brain remembers', async () => {
    const t = setup([
      { ...ignoreDecision(), ticket: { remember: '发版窗口是周四下午' } },
      ignoreDecision(),
      ignoreDecision(),
    ]);
    t.store.upsertTopic({ id: 'p1', name: '发布', conversations: [group], repos: ['example/app'], keywords: ['发版'] }, 1);
    t.store.addTopicFact('p1', '发版需要 Andy 审批', 1, group);
    await t.receive('om_1', { conversationId: group, text: '@主人 今天发吗', mentions: [{ id: owner }] });
    expect(t.store.openTickets()[0]?.topicId).toBe('p1');
    expect(t.brain.inputs[0]?.topic).toEqual({ name: '发布', facts: [{ text: '发版需要 Andy 审批' }] });
    expect(t.store.topicFacts('p1')).toMatchObject([{ text: '发版需要 Andy 审批', source: group }, { text: '发版窗口是周四下午', source: group }]);

    await t.receive('om_2', { text: '下周发版能带上我的改动吗' });
    expect(t.store.getTicket(t.store.getTask(t.brain.inputs[1]?.taskId ?? '')?.ticketId ?? '')?.topicId).toBe('p1');
    await t.receive('om_3', { conversationId: 'oc_test_dm', text: '帮我看下 example/app 的报错', createdAt: 99_000 });
    expect(t.brain.inputs[2]?.topic?.name).toBe('发布');
  });

  it('says which conversation a fact came from, and sends nothing on its own once a round has seen one from elsewhere', async () => {
    for (const [source, from] of [[dm, undefined], [group, '测试群'], ['oc_test_gone', '一个已不在监听的会话'], [null, '来源不明的会话']] as const) {
      const t = setup([reply('周四下午')], { mode: 'auto' });
      t.store.upsertTopic({ id: 'p1', name: '发布', conversations: [dm], repos: [], keywords: [] }, 1);
      t.store.addTopicFact('p1', '发版窗口是周四下午', 1, source);
      await t.receive('om_1', { text: '哪天发版' });
      expect(t.brain.inputs[0]?.topic?.facts).toEqual([{ text: '发版窗口是周四下午', ...(from === undefined ? {} : { from }) }]);
      // A fact learned in this very conversation is nothing new to it.
      expect(t.channel.replies).toHaveLength(from === undefined ? 1 : 0);
      expect(t.store.pendingApprovals()).toHaveLength(from === undefined ? 0 : 1);
    }
  });

  it('updates one report card per ticket instead of sending a new one, for a day', async () => {
    const notify = (notice: string): BrainDecision => ({ kind: 'notify_owner', notice, summary: 's' });
    const t = setup([notify('同事甲在问发版'), notify('同事甲又催了一次'), notify('隔天的新进展'), notify('另一件事')]);
    await t.receive('om_1', { text: '今天发版吗' });
    await t.receive('om_2', { text: '催一下' });
    const reports = () => t.channel.cards.filter((c) => c.card.title.startsWith('需要你知道'));
    expect(reports()).toHaveLength(1);
    expect(t.channel.updates.at(-1)?.messageId).toBe(reports()[0]?.messageId);
    expect(t.channel.updates.at(-1)?.card.sections.map((section) => section.text).join('\n')).toContain('同事甲又催了一次');
    expect(t.channel.updates.at(-1)?.card.footnote).toContain('第 2 次');
    t.advance(day + 1);
    await t.receive('om_3', { text: '还发吗' });
    expect(reports()).toHaveLength(2);
    await t.receive('om_4', { conversationId: group, text: '@主人 别的事', mentions: [{ id: owner }] });
    expect(reports()).toHaveLength(3);
  });

  it('remembers a promised later answer and reminds the owner when it comes due', async () => {
    const t = setup([reply('我确认下再回你', { deferMinutes: 30, ticket: { done: true } }), ignoreDecision()]);
    await t.receive('om_1', { text: '接口什么时候能好？' });
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    const [ticket] = t.store.openTickets();
    expect(ticket).toBeDefined();
    t.advance(29 * 60_000);
    await t.engine.tick();
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('答应稍后回复'))).toEqual([]);
    t.advance(2 * 60_000);
    await t.engine.tick();
    await t.engine.tick();
    const due = t.channel.cards.filter((c) => c.card.title.startsWith('答应稍后回复'));
    expect(due).toHaveLength(1);
    expect(due[0]?.card.sections.map((section) => section.text).join('\n')).toContain('接口什么时候能好？');
    await t.receive('om_2', { text: '好了吗' });
    expect(t.brain.inputs[1]?.ticket?.owes).toBe('已答应对方稍后回复，还没给出答复');
  });

  it('lets the brain retitle the matter as it moves on', async () => {
    const t = setup([{ ...ignoreDecision(), ticket: { title: `  新基建推进：${'很长'.repeat(30)}  ` } }]);
    await t.receive('om_1', { text: '老线能切 100% 吗' });
    const ticket = t.store.getTask(t.brain.inputs[0]?.taskId ?? '')?.ticketId ?? '';
    expect(t.store.getTicket(ticket)?.title).toBe(`新基建推进：${'很长'.repeat(30)}`.slice(0, 40));
    expect(t.store.auditLog().some((entry) => entry.type === 'ticket.retitled')).toBe(true);
  });

  it('tells the brain where the ticket stands and does not end it on the brain\'s word while an answer is owed', async () => {
    const t = setup([
      reply('我确认下再回你', { deferMinutes: 30 }),
      { kind: 'ignore', summary: '已经说过了', ticket: { done: true } },
      // Nobody waits any more: the colleague said thanks.
      (input) => ({ kind: 'ignore', summary: '结束', ticket: { done: true }, asks: (input.ticket?.asks ?? []).map((ask) => ({ id: ask.id, status: 'withdrawn' as const, why: '对方道谢' })) }),
    ]);
    await t.receive('om_1', { text: '接口什么时候能好？' });
    expect(t.brain.inputs[0]?.ticket?.status).toBe('进行中：刚建立，尚未处理');
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    await t.receive('om_2', { text: '好的' });
    expect(t.brain.inputs[1]?.ticket?.status).toBe('等待：答应稍后回复，还没给出答复');
    const [ticket] = t.store.openTickets();
    expect(ticket).toBeDefined();
    expect(t.store.auditLog().filter((a) => a.type === 'ticket.done_refused')).toHaveLength(1);
    t.store.setSetting(`ticket.owed.${ticket?.id ?? ''}`, '');
    await t.receive('om_3', { text: '谢谢' });
    expect(t.store.getTicket(ticket?.id ?? '')?.state).toBe('ended');
  });

  it('forgets the promise once a real reply goes out on the ticket', async () => {
    const t = setup([reply('我确认下再回你', { deferMinutes: 30 }), reply('明天上午能好')]);
    await t.receive('om_1', { text: '接口什么时候能好？' });
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    await t.receive('om_2', { text: '大概几点？' });
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批') && c.card.sections.some((section) => section.text === '明天上午能好')), 0);
    t.advance(31 * 60_000);
    await t.engine.tick();
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('答应稍后回复'))).toEqual([]);
  });

  it('keeps each round\'s working log and hands the newest ones to the next round, trimming old ones', async () => {
    const t = setup([]);
    let round = 0;
    t.brain.run = async (input) => {
      t.brain.inputs.push(input);
      round += 1;
      input.record?.(`${round === 1 ? 'A' : 'B'} 查了 github_pr_list：${'x'.repeat(5_000)}`);
      return ignoreDecision();
    };
    await t.receive('om_1', { text: '登录 500' });
    t.advance(1_000);
    await t.receive('om_2', { text: '日志发你了' });
    t.advance(1_000);
    await t.receive('om_3', { text: '好了吗' });
    expect(t.brain.inputs[0]?.session).toBeUndefined();
    const second = t.brain.inputs[1]?.session ?? [];
    expect(second).toHaveLength(1);
    expect(second[0]?.startsWith('A 查了 github_pr_list')).toBe(true);
    expect(second[0]?.length).toBeLessThanOrEqual(3_000);
    const third = t.brain.inputs[2]?.session ?? [];
    expect(third[0]).toContain('更早的几轮已省略');
    expect(third.at(-1)?.startsWith('B ')).toBe(true);
    expect(third.join('').length).toBeLessThanOrEqual(5_100);
  });

  it('records a heartbeat on every tick for the health check', async () => {
    const t = setup([]);
    await t.engine.tick();
    expect(t.store.getSetting('jarvis.tick_at')).toBe('10000');
  });

  it('hands the brain the owner\'s playbook, read fresh each round', async () => {
    const t = setup([ignoreDecision(), ignoreDecision()]);
    let text: string | null = '指标看 Grafana「CN 概览」';
    const engine = new Engine({ ...engineDeps(t), playbook: () => text });
    await engine.handle({ type: 'message', message: makeMessage({ id: 'om_1', conversationId: dm, createdAt: 10_000 }) });
    await engine.idle({ workers: false });
    text = null;
    await engine.handle({ type: 'message', message: makeMessage({ id: 'om_2', conversationId: dm, text: '还有一件事', createdAt: 10_001 }) });
    await engine.idle({ workers: false });
    expect(t.brain.inputs[0]?.playbook).toBe('指标看 Grafana「CN 概览」');
    expect(t.brain.inputs[1]).not.toHaveProperty('playbook');
  });

  it('shows the brain the images of the messages it handles, at most three a round, skipping ones that fail to download', async () => {
    const t = setup([ignoreDecision()]);
    const asked: string[] = [];
    t.channel.downloadImage = async (input) => {
      asked.push(input.imageKey);
      if (input.imageKey === 'img_v3_test_broken') throw new Error('gone');
      return { mimeType: 'image/png', data: `data-${input.imageKey}` };
    };
    // Both arrive before the round starts, so one round handles them together.
    t.store.upsertMessage(makeMessage({ id: 'om_1', conversationId: dm, text: '看下这个报错 [图片]', images: ['img_v3_test_a', 'img_v3_test_broken'], createdAt: 10_000 }), 10_000, true);
    t.store.upsertMessage(makeMessage({ id: 'om_2', conversationId: dm, text: '[图片][图片][图片]', images: ['img_v3_test_b', 'img_v3_test_c', 'img_v3_test_d'], createdAt: 10_000 }), 10_000, true);
    t.engine.schedule();
    await t.engine.idle({ workers: false });
    const input = t.brain.inputs[0];
    const refs = new Map((input?.requests ?? []).map((request) => [request.text, request.ref]));
    expect(input?.images).toEqual([
      { ref: refs.get('看下这个报错 [图片]'), mimeType: 'image/png', data: 'data-img_v3_test_a' },
      { ref: refs.get('[图片][图片][图片]'), mimeType: 'image/png', data: 'data-img_v3_test_b' },
      { ref: refs.get('[图片][图片][图片]'), mimeType: 'image/png', data: 'data-img_v3_test_c' },
    ]);
    expect(asked).toEqual(['img_v3_test_a', 'img_v3_test_broken', 'img_v3_test_b', 'img_v3_test_c']);
    expect(JSON.stringify(t.store.auditLog())).not.toContain('data-img');
  });

  it('ends tickets idle for three days', async () => {
    const t = setup([ignoreDecision()]);
    await t.receive('om_1', { text: '在吗' });
    const [ticket] = t.store.openTickets();
    t.advance(3 * day + 1);
    await t.engine.tick();
    expect(t.store.getTicket(ticket?.id ?? '')?.state).toBe('ended');
  });
});

describe('Engine router', () => {
  const to = (target: RouteTarget, refs: string[] = ['m1'], asks?: RouteAsk[]): RouteDecision => ({ items: [{ refs, target, ...(asks === undefined ? {} : { asks }) }], reason: '测试' });
  const open = (t: ReturnType<typeof setup>, id: string, thread: string, title: string) => {
    t.store.createTicket({ id, title, topicId: null, basis: { source: 'lark', thread, requesterId: 'ou_test_colleague', strength: 'explicit', requestedAt: 1 }, createdAt: 1 });
    t.store.subscribe(id, thread, 1);
  };

  it('lets the router decide unsure messages: not for the owner means no task, no ask, and no chain', async () => {
    const inGroup = (overrides: Partial<Message> = {}) => ({ conversationId: group, ...overrides });
    const t = setup([ignoreDecision(), ignoreDecision()]);
    t.brain.routes = [to({ kind: 'new' }), to({ kind: 'not_for_owner' }), to({ kind: 'new' })];
    await t.receive('om_a', inGroup({ text: '@主人 CI 挂了', mentions: [{ id: owner }] }));
    // The sure one is not marked unsure.
    expect(t.brain.routeInputs[0]?.messages[0]?.unsure).toBeUndefined();
    t.advance(60_000);
    // A follow-up without @ from the same person: unsure, the router decides.
    await t.receive('om_b', inGroup({ text: '午饭吃什么', createdAt: 70_000 }));
    expect(t.brain.routeInputs[1]?.messages[0]).toMatchObject({ text: '午饭吃什么', unsure: true });
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.store.isRequestMessage('om_b')).toBe(false);
    expect(t.store.auditLog().some((entry) => entry.type === 'router.not_for_owner')).toBe(true);
    // A reply to it is not carried to the owner either.
    t.advance(60_000);
    await t.receive('om_c', inGroup({ text: '吃面', senderId: 'ou_test_b', senderName: '同事乙', parentId: 'om_b', createdAt: 130_000 }));
    expect(t.brain.routeInputs).toHaveLength(2);
  });

  it('does not let the router turn away a message that is surely for the owner', async () => {
    const inGroup = (overrides: Partial<Message> = {}) => ({ conversationId: group, ...overrides });
    const t = setup([ignoreDecision(), ignoreDecision()]);
    t.brain.routes = [to({ kind: 'not_for_owner' })];
    await t.receive('om_a', inGroup({ text: '@主人 CI 挂了', mentions: [{ id: owner }] }));
    expect(t.brain.inputs).toHaveLength(1);
    // Nor a reply to the owner's own message.
    t.store.upsertMessage(makeMessage({ id: 'om_own', conversationId: group, senderId: owner, senderName: '主人', text: '我看看', createdAt: 9_000 }), 9_000, false);
    t.brain.routes = [to({ kind: 'not_for_owner' })];
    await t.receive('om_b', inGroup({ text: '好，等你', senderId: 'ou_test_b', senderName: '同事乙', parentId: 'om_own', createdAt: 11_000 }));
    expect(t.brain.routeInputs.at(-1)?.messages[0]?.unsure).toBeUndefined();
    expect(t.brain.inputs).toHaveLength(2);
  });

  it.each([
    ['named', '这个我昨天问过老板了，已经好了'],
    ['broadcast', '@_all 周五下午茶照旧'],
  ] as const)('lets the router turn away a message that is only %s, and notes why it was asked', async (basis, words) => {
    const t = setup([], { ackEmoji: 'Get' });
    t.brain.routes = [to({ kind: 'not_for_owner' })];
    await t.receive('om_a', { conversationId: group, text: words });
    expect(t.brain.routeInputs[0]?.messages[0]).toMatchObject({ unsure: true, basis });
    expect(t.brain.inputs).toEqual([]);
    expect(t.channel.reactions).toEqual([]);
    expect(t.store.openTickets()).toEqual([]);
    expect(t.store.isRequestMessage('om_a')).toBe(false);
    const entry = t.store.auditLog().find((item) => item.type === 'router.not_for_owner');
    expect(entry?.data).toMatchObject({ messages: 1, turnedAway: [{ id: 'om_a', basis }] });
    expect(JSON.stringify(t.store.auditLog())).not.toContain(words);
  });

  it.each(['这个得问老板', '@_all 今晚发版'])('still takes a named or broadcast message when the router fails: %s', async (words) => {
    const t = setup([ignoreDecision()]);
    t.brain.routes = [new Error('router made no decision: invalid arguments')];
    await t.receive('om_a', { conversationId: group, text: words });
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.store.auditLog().find((item) => item.type === 'router.failed')?.data).toEqual({ reason: 'invalid_arguments' });
  });

  it('shows the router the talk just before an unsure message, from the same thread only', async () => {
    const t = setup([]);
    const earlier = (id: string, createdAt: number, overrides: Partial<Message> = {}) =>
      t.store.upsertMessage(makeMessage({ id, conversationId: group, senderId: 'ou_test_b', senderName: '同事乙', text: id, createdAt, ...overrides }), createdAt, false);
    for (let index = 0; index < 10; index += 1) earlier(`om_h${index}`, 8_000 + index);
    earlier('om_long', 8_100, { text: '长'.repeat(1_000) });
    earlier('om_own', 8_200, { senderId: owner, senderName: '主人', text: '画布的事我在看' });
    earlier('om_gone', 8_300, { recalled: true });
    earlier('om_topic', 8_400, { threadId: 'omt_other', text: '别的话题' });
    t.brain.routes = [to({ kind: 'not_for_owner' })];
    await t.receive('om_a', { conversationId: group, text: '这个得问老板', createdAt: 10_000 });
    const before = t.brain.routeInputs[0]?.before ?? [];
    expect(before).toHaveLength(8);
    expect(before.at(-1)).toEqual({ from: '主人', text: '画布的事我在看' });
    expect([...(before.at(-2)?.text ?? '')].length).toBeLessThanOrEqual(301);
    expect(before.map((message) => message.text)).not.toContain('om_gone');
    expect(before.map((message) => message.text)).not.toContain('别的话题');
  });

  it('sends the router no earlier talk when every message is surely for the owner', async () => {
    const t = setup([ignoreDecision()]);
    t.store.upsertMessage(makeMessage({ id: 'om_0', conversationId: group, text: '闲聊', createdAt: 9_000 }), 9_000, false);
    t.brain.routes = [to({ kind: 'new' })];
    await t.receive('om_a', { conversationId: group, text: '@主人 CI 挂了', mentions: [{ id: owner }] });
    expect(t.brain.routeInputs[0]?.before).toBeUndefined();
  });

  it('tells the router whom each message is for, the way the brain is told', async () => {
    const t = setup([ignoreDecision()]);
    t.brain.routes = [to({ kind: 'new' }, ['m1', 'm2'])];
    // 同事乙 answers 同事丙's message (already on file), mentioning nobody: it is for 同事丙, not the owner.
    // (The message it replies to was itself taken as a request, so the reply reaches the router.)
    t.store.upsertMessage(makeMessage({ id: 'om_0', conversationId: group, senderId: 'ou_test_c', senderName: '同事丙', text: 'PR 提好了，麻烦审一下', createdAt: 9_000 }), 9_000, true);
    await t.receive('om_1', { conversationId: group, senderId: 'ou_test_b', senderName: '同事乙', text: '审过了，合入前补两处', parentId: 'om_0', rootId: 'om_0' });
    const reply = t.brain.routeInputs[0]?.messages.find((message) => message.from === '同事乙');
    expect(reply).toMatchObject({ to: ['同事丙'], text: '审过了，合入前补两处' });
  });

  it('marks the owner as the one addressed when the owner is mentioned or it is a private chat', async () => {
    const t = setup([ignoreDecision(), ignoreDecision()]);
    t.brain.routes = [to({ kind: 'new' }), to({ kind: 'new' })];
    await t.receive('om_1', { conversationId: group, text: '@主人 CI 挂了', mentions: [{ id: owner }] });
    expect(t.brain.routeInputs[0]?.messages[0]?.to).toEqual(['主人']);
    t.advance(1_000);
    await t.receive('om_2', { text: '报销怎么走' });
    expect(t.brain.routeInputs[1]?.messages[0]?.to).toEqual(['主人']);
  });

  it('routes a request with candidate tickets: a new ticket, a join elsewhere, or an ignore beside a live one', async () => {
    const t = setup([ignoreDecision(), ignoreDecision()]);
    t.brain.routes = [to({ kind: 'new' }), to({ kind: 'join', ticketId: 'kg' }), to({ kind: 'ignore' })];
    open(t, 'kd', `lark:${dm}`, '发版时间');
    open(t, 'kg', `lark:${group}#omt_1`, 'CI 挂了');
    await t.receive('om_1', { text: '另外问下报销流程' });
    expect(t.brain.routeInputs[0]).toMatchObject({ messages: [{ ref: 'm1', text: '另外问下报销流程' }], conversation: { name: '与同事甲的私聊', kind: 'p2p' } });
    expect(t.brain.routeInputs[0]?.tickets.map((k) => [k.id, k.here])).toEqual([['kd', true], ['kg', false]]);
    const fresh = t.store.getTask(t.brain.inputs[0]?.taskId ?? '')?.ticketId;
    expect(fresh).not.toBe('kd');
    expect(t.store.getTicket(fresh ?? '')?.title).toBe('另外问下报销流程');

    t.advance(1_000);
    await t.receive('om_2', { text: '群里那个 CI 怎么样了' });
    expect(t.store.getTask(t.brain.inputs[1]?.taskId ?? '')?.ticketId).toBe('kg');
    expect(t.store.ticketSubscriptions('kg')).toContain(`lark:${dm}`);

    t.advance(1_000);
    await t.receive('om_3', { text: '谢谢' });
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.store.auditLog().some((entry) => entry.type === 'router.ignored')).toBe(true);
  });

  describe('filing matters under topics', () => {
    const filed = (topic: string | null | undefined, target: RouteTarget = { kind: 'new' }): RouteDecision =>
      ({ items: [{ refs: ['m1'], target, ...(topic === undefined ? {} : { topic }) }], reason: '测试' });
    const withTopics = (decisions: BrainDecision[] = [ignoreDecision()]) => {
      const t = setup(decisions);
      t.store.upsertTopic({ id: 'p-release', name: '发布', description: '发版、灰度和回滚', conversations: [dm], repos: [], keywords: ['发版'] }, 1);
      t.store.upsertTopic({ id: 'p-billing', name: '计费', conversations: [], repos: ['example/app'], keywords: [] }, 2);
      for (const text of ['最早的一条', '账单每月 1 日出', '退款找财务', '对账脚本每天跑']) t.store.addTopicFact('p-billing', text, 2, group);
      return t;
    };
    const topicOf = (t: ReturnType<typeof setup>, input = 0) => t.store.getTicket(t.store.getTask(t.brain.inputs[input]?.taskId ?? '')?.ticketId ?? '')?.topicId;

    it('shows the router the topics, what they remember and what the fixed rules noticed', async () => {
      const t = withTopics();
      t.brain.routes = [filed('t2')];
      open(t, 'kb', `lark:${group}#omt_1`, '账单差了一分钱');
      t.store.updateTicket('kb', { topicId: 'p-billing' }, 1);
      await t.receive('om_1', { text: '这个月的账单为什么对不上' });
      expect(t.brain.routeInputs[0]?.topics).toEqual([
        { ref: 't1', name: '发布', description: '发版、灰度和回滚', facts: [], hint: 'conversation' },
        { ref: 't2', name: '计费', facts: ['账单每月 1 日出', '退款找财务', '对账脚本每天跑'] },
      ]);
      expect(t.brain.routeInputs[0]?.tickets.find((ticket) => ticket.id === 'kb')?.topic).toBe('t2');
      // The router read what it is about; the conversation rule alone would have said 发布.
      expect(topicOf(t)).toBe('p-billing');
      expect(t.store.auditLog().filter((entry) => entry.type === 'ticket.filed')).toMatchObject([{ data: { topic: 'p-billing', via: 'router' } }]);
    });

    it('leaves a matter out of every topic when the router says so, and goes by the rules when it says nothing or names none that exists', async () => {
      for (const [topic, expected] of [[null, null], [undefined, 'p-release'], ['t9', 'p-release']] as const) {
        const t = withTopics();
        t.brain.routes = [filed(topic)];
        await t.receive('om_1', { text: '午饭报销怎么走' });
        expect(topicOf(t)).toBe(expected);
      }
      const failing = withTopics();
      failing.brain.routes = [new Error('router down')];
      await failing.receive('om_1', { text: '午饭报销怎么走' });
      expect(topicOf(failing)).toBe('p-release');
    });

    it('files an open matter that has no topic yet, and never moves one that has', async () => {
      const t = withTopics([ignoreDecision(), ignoreDecision()]);
      open(t, 'kn', `lark:${dm}`, '账单对不上');
      open(t, 'kr', `lark:${group}#omt_1`, '灰度比例');
      t.store.updateTicket('kr', { topicId: 'p-release' }, 1);
      t.brain.routes = [filed('t2', { kind: 'join', ticketId: 'kn' }), filed('t2', { kind: 'join', ticketId: 'kr' })];
      await t.receive('om_1', { text: '还是对不上' });
      expect(t.store.getTicket('kn')?.topicId).toBe('p-billing');
      t.advance(1_000);
      await t.receive('om_2', { text: '灰度到多少了' });
      expect(t.store.getTicket('kr')?.topicId).toBe('p-release');
    });
  });

  it('routes new messages even while a matter waits on the owner, and leaves its draft alone when they are another matter', async () => {
    const t = setup([reply('老线可以切'), reply('需要后端同学配合')]);
    await t.receive('om_1', { text: '老线能切 100% 吗' });
    const first = t.store.pendingApprovals();
    expect(first).toHaveLength(1);
    t.brain.routes = [to({ kind: 'new' })];
    t.advance(1_000);
    await t.receive('om_2', { text: '新基建需要谁配合' });
    expect(t.brain.routeInputs).toHaveLength(1);
    const pending = t.store.pendingApprovals();
    expect(pending.map((approval) => approval.id)).toContain(first[0]?.id);
    expect(pending).toHaveLength(2);
    const tickets = pending.map((approval) => t.store.getTask(approval.taskId)?.ticketId);
    expect(new Set(tickets).size).toBe(2);
    expect(t.brain.inputs[1]?.requests.map((r) => r.text)).toEqual(['新基建需要谁配合']);
  });

  it('a message routed to the same matter still replaces its stale draft', async () => {
    const t = setup([reply('第一版'), reply('第二版')]);
    await t.receive('om_1', { text: '老线能切 100% 吗' });
    const ticket = t.store.getTask(t.brain.inputs[0]?.taskId ?? '')?.ticketId ?? '';
    t.brain.routes = [to({ kind: 'join', ticketId: ticket })];
    t.advance(1_000);
    await t.receive('om_2', { text: '补充一下，是主站' });
    expect(t.store.pendingApprovals()).toHaveLength(1);
    expect(t.brain.inputs[1]?.taskId).toBe(t.brain.inputs[0]?.taskId);
    expect(t.brain.inputs[1]?.requests.map((r) => r.text)).toEqual(['老线能切 100% 吗', '补充一下，是主站']);
  });

  it('works on another matter while a worker runs on the first one', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate(), reply('另一件事的回复'), reply('收到')], {}, [worker]);
    await t.receive('om_1', { text: '登录 500' });
    t.brain.routes = [to({ kind: 'new' })];
    t.advance(1_000);
    await t.receive('om_2', { text: '报销流程是什么' });
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.requests.map((r) => r.text)).toEqual(['报销流程是什么']);
    worker.finish({ report: '原因找到了' });
    await t.engine.idle();
    // The other matter's message stays in view only as an aside.
    expect(t.brain.inputs[2]?.taskId).toBe(t.brain.inputs[0]?.taskId);
    expect(t.brain.inputs[2]?.requests.filter((r) => r.aside !== true).map((r) => r.text)).toEqual(['登录 500']);
  });

  it('does not end an idle ticket while one of its rounds is unfinished', async () => {
    const t = setup([]);
    open(t, 'kd', `lark:${dm}`, '发版时间');
    t.store.createTask('t1', dm, 1, 'kd');
    t.store.updateTask('t1', { state: 'waiting_owner' }, 1);
    t.advance(4 * 86_400_000);
    await t.engine.tick();
    expect(t.store.getTicket('kd')?.state).toBe('open');
  });

  it('splits a batch in one topic between two matters, keeping the first matter\'s draft and noting what changed for it', async () => {
    const t = setup([reply('老线可以切'), reply('需要后端同学配合')], { groupDebounceMs: 5_000 });
    const topic = { conversationId: group, threadId: 'omt_test_1', rootId: 'om_1', parentId: 'om_1' };
    t.brain.routes = [to({ kind: 'new' }, ['m1'], [{ ref: 'm1', summary: '老线能不能切 100%' }])];
    await t.engine.handle({ type: 'message', message: makeMessage({ id: 'om_1', conversationId: group, threadId: 'omt_test_1', rootId: 'om_1', senderId: 'ou_test_a', senderName: '甲', text: '@主人 老线能切 100% 吗', mentions: [{ id: owner }], createdAt: 10_000 }) });
    t.advance(6_000);
    await t.engine.tick();
    await t.engine.idle({ workers: false });
    const first = t.store.pendingApprovals();
    expect(first).toHaveLength(1);
    const ticketA = t.store.getTask(first[0]?.taskId ?? '')?.ticketId ?? '';
    expect(t.store.openAsks(ticketA)).toMatchObject([{ askerId: 'ou_test_a', askerName: '甲', summary: '老线能不能切 100%', messageIds: ['om_1'] }]);

    t.brain.routes = [{
      items: [{ refs: ['m1', 'm2', 'm3'], target: { kind: 'new', title: '新基建推进' }, asks: [{ ref: 'm2', summary: '需要谁配合' }] }],
      affects: [{ ticketId: ticketA, note: '乙决定走新基建，老线的事下周再讨论' }],
      reason: '另一件事',
    }];
    for (const [id, sender, name, text] of [['om_2', 'ou_test_b', '乙', '决定走新基建'], ['om_3', 'ou_test_b', '乙', '@主人 需要谁配合你艾特谁'], ['om_4', 'ou_test_c', '丙', '新基建有上下文']] as const) {
      await t.engine.handle({ type: 'message', message: makeMessage({ id, ...topic, senderId: sender, senderName: name, text, createdAt: 20_000 }) });
    }
    t.advance(16_000);
    await t.engine.tick();
    await t.engine.idle({ workers: false });
    expect(t.brain.routeInputs[1]?.tickets.find((k) => k.id === ticketA)?.asks).toEqual([{ id: expect.any(String), from: '甲', summary: '老线能不能切 100%' }]);
    const pending = t.store.pendingApprovals();
    expect(pending.map((approval) => approval.id)).toContain(first[0]?.id);
    const ticketB = t.store.getTask(t.brain.inputs[1]?.taskId ?? '')?.ticketId ?? '';
    expect(t.store.getTicket(ticketB)?.title).toBe('新基建推进');
    expect(t.brain.inputs[1]?.requests.filter((r) => r.aside !== true).map((r) => r.text)).toEqual(['决定走新基建', '@主人 需要谁配合你艾特谁', '新基建有上下文']);
    expect(t.store.openAsks(ticketB)).toMatchObject([{ askerId: 'ou_test_b', summary: '需要谁配合', messageIds: ['om_3'] }]);
    expect(t.store.getTask(first[0]?.taskId ?? '')?.events).toEqual(['乙决定走新基建，老线的事下周再讨论']);
    expect(t.store.ticketSubscriptions(ticketB)).toContain(`lark:${group}#omt_test_1`);
  });

  it('keeps an affect for a matter with no round open until its next round', async () => {
    const t = setup([reply('a')]);
    open(t, 'ka', `lark:${group}#omt_9`, '老线切量');
    t.brain.routes = [{ items: [{ refs: ['m1'], target: { kind: 'new' } }], affects: [{ ticketId: 'ka', note: '决定改走新基建' }, { ticketId: 'k_unknown', note: 'x' }], reason: 'r' }];
    await t.receive('om_1', { text: '新基建谁负责' });
    expect(t.store.takeTicketEvents('ka')).toEqual(['决定改走新基建']);
    expect(t.store.takeTicketEvents('k_unknown')).toEqual([]);
  });

  it('checks the router\'s asks: the asker is the sender, never a bot, and only open asks of the same matter are extended', async () => {
    const t = setup([reply('a'), reply('b')], { groupDebounceMs: 5_000 });
    open(t, 'ka', `lark:${group}#omt_1`, '老线切量');
    open(t, 'kb', `lark:${group}#omt_2`, '新基建');
    t.store.openAsk({ id: 'ask-b', ticketId: 'kb', askerId: 'ou_test_a', askerName: '甲', summary: 'B 的问题', messageIds: [] }, 1);
    t.store.openAsk({ id: 'ask-a', ticketId: 'ka', askerId: 'ou_test_a', askerName: '甲', summary: 'A 的问题', messageIds: [] }, 1);
    t.brain.routes = [{
      items: [{ refs: ['m1', 'm2'], target: { kind: 'join', ticketId: 'ka' }, asks: [{ ref: 'm1', summary: '又问', extend: 'ask-b' }, { ref: 'm2', summary: '机器人' }, { ref: 'm9', summary: '不存在' }] }],
      reason: 'r',
    }];
    const topic = { conversationId: group, threadId: 'omt_1', rootId: 'om_r', parentId: 'om_r' };
    await t.engine.handle({ type: 'message', message: makeMessage({ id: 'om_1', ...topic, senderId: 'ou_test_a', senderName: '甲', text: '@主人 再问下', mentions: [{ id: owner }], createdAt: 10_000 }) });
    await t.engine.handle({ type: 'message', message: makeMessage({ id: 'om_2', ...topic, senderId: testBot, senderIsBot: true, text: '@主人 机器人', mentions: [{ id: owner }], createdAt: 10_000 }) });
    t.advance(6_000);
    await t.engine.tick();
    await t.engine.idle({ workers: false });
    expect(t.store.getAsk('ask-b')?.messageIds).toEqual([]);
    expect(t.store.openAsks('ka').map((ask) => [ask.summary, ask.messageIds])).toEqual([['A 的问题', []], ['又问', ['om_1']]]);
  });

  it('without a router, records one ask per person and extends it while open', async () => {
    const t = setup([reply('a'), reply('b'), reply('c')]);
    await t.receive('om_1', { senderId: 'ou_test_a', senderName: '甲', text: '登录 500 了' });
    t.advance(1_000);
    await t.receive('om_2', { senderId: 'ou_test_a', senderName: '甲', text: '注册也是' });
    const ticket = t.store.getTask(t.brain.inputs[0]?.taskId ?? '')?.ticketId ?? '';
    expect(t.store.openAsks(ticket)).toMatchObject([{ askerId: 'ou_test_a', summary: '登录 500 了', messageIds: ['om_1', 'om_2'] }]);
  });

  it('files messages the router ignores beside a live matter and still takes the rest', async () => {
    const t = setup([reply('a'), reply('b')]);
    await t.receive('om_1', { text: '发版时间定了吗' });
    const ticket = t.store.getTask(t.brain.inputs[0]?.taskId ?? '')?.ticketId ?? '';
    t.brain.routes = [{ items: [{ refs: ['m1'], target: { kind: 'ignore' } }, { refs: ['m2'], target: { kind: 'join', ticketId: ticket } }], reason: 'r' }];
    t.advance(1_000);
    await t.engine.handle({ type: 'message', message: makeMessage({ id: 'om_2', conversationId: dm, text: '谢谢', createdAt: 11_000 }) });
    await t.engine.handle({ type: 'message', message: makeMessage({ id: 'om_3', conversationId: dm, text: '最好今晚', createdAt: 11_000 }) });
    await t.engine.idle({ workers: false });
    expect(t.store.auditLog().some((entry) => entry.type === 'router.ignored')).toBe(true);
    expect(t.brain.inputs.at(-1)?.requests.filter((r) => r.aside !== true).map((r) => r.text)).toEqual(['发版时间定了吗', '最好今晚']);
  });

  it('asks the router even without candidates, and falls back when it fails or ignores with no live ticket', async () => {
    const t = setup([ignoreDecision(), ignoreDecision()]);
    t.brain.routes = [to({ kind: 'new' }), new Error('router down'), to({ kind: 'ignore' })];
    await t.receive('om_1', { text: '在吗' });
    expect(t.brain.routeInputs[0]?.tickets).toEqual([]);
    expect(t.brain.inputs).toHaveLength(1);
    open(t, 'kg', `lark:${group}#omt_1`, 'CI 挂了');
    t.store.updateTicket(t.store.getTask(t.brain.inputs[0]?.taskId ?? '')?.ticketId ?? '', { state: 'stopped' }, 10_000);
    await t.receive('om_2', { text: '报销流程' });
    expect(t.brain.inputs).toHaveLength(2);
  });

  it('does not hijack an unrelated waiting_owner group task when the router fails for a new thread', async () => {
    const t = setup([
      { kind: 'ask_owner', question: '旧问题需要确认什么？', summary: '问主人旧问题' },
      { kind: 'reply', draft: '收到，马上帮你看', confidence: 0.9, riskHint: 1, summary: '回复新问题' },
    ], { ackEmoji: 'Get' });
    t.brain.routes = [
      to({ kind: 'new', title: '旧话题' }),
      new Error('router made no decision: no decision'),
    ];
    // Colleague A asks in the group and the task enters waiting_owner (clarify pending).
    await t.receive('om_old', {
      conversationId: group,
      senderId: 'ou_colleague_a',
      senderName: '同事甲',
      text: '@主人 旧 MCP 还能用吗',
      mentions: [{ id: owner, name: '主人' }],
      createdAt: 10_000,
    });
    expect(t.store.pendingApprovals()).toHaveLength(1);
    expect(t.store.pendingApprovals()[0]?.kind).toBe('clarify');
    expect(t.brain.inputs).toHaveLength(1);

    // Colleague B starts a brand-new thread and @s the owner, while the router fails.
    await t.receive('om_new_1', {
      conversationId: group,
      senderId: 'ou_colleague_b',
      senderName: '同事乙',
      threadId: 'omt_new_thread',
      rootId: 'om_new_root',
      parentId: 'om_new_root',
      text: '@主人 帮我看下这个新问题',
      mentions: [{ id: owner, name: '主人' }],
      createdAt: 20_000,
    });
    // Must open an independent ticket/task and invoke the brain instead of silently parking under Colleague A's clarify card.
    expect(t.store.auditLog().some((entry) => entry.type === 'router.failed')).toBe(true);
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.requests.map((r) => r.text)).toEqual(['@主人 帮我看下这个新问题']);
    expect(t.brain.inputs[1]?.taskId).not.toBe(t.brain.inputs[0]?.taskId);
    expect(t.channel.reactions.some((r) => r.messageId === 'om_new_1' && r.emoji === 'Get')).toBe(true);
  });
});

describe('Engine asks: replies name whom they answer', () => {
  const topic = { conversationId: group, threadId: 'omt_test_1', rootId: 'om_root', parentId: 'om_root' };
  type Scripted = BrainDecision | ((input: BrainInput) => BrainDecision);
  const askId = (input: BrainInput, summary: string) => input.ticket?.asks?.find((ask) => ask.summary === summary)?.id ?? 'missing';
  /** One matter with asks from 甲 (om_1) and 乙 (om_2, extended by om_3), and 丙 only talking (om_4). */
  async function threeAsks(decisions: Scripted[], people = { a: 'ou_test_a', b: 'ou_test_b', c: 'ou_test_c' }) {
    const t = setup(decisions, { groupDebounceMs: 5_000 });
    const ticket = 'kn';
    t.store.createTicket({ id: ticket, title: '新基建推进', topicId: null, basis: { source: 'lark', thread: `lark:${group}#omt_test_1`, requesterId: people.b, strength: 'explicit', requestedAt: 1 }, createdAt: 1 });
    t.store.subscribe(ticket, `lark:${group}#omt_test_1`, 1);
    t.store.openAsk({ id: 'ask-b', ticketId: ticket, askerId: people.b, askerName: '乙', summary: '需要谁配合', messageIds: ['om_2'] }, 1);
    t.brain.routes = [{
      items: [{ refs: ['m1', 'm2', 'm3', 'm4'], target: { kind: 'join', ticketId: ticket }, asks: [{ ref: 'm1', summary: '老线能不能切' }, { ref: 'm3', summary: '艾特谁', extend: 'ask-b' }] }],
      reason: 'r',
    }];
    const say = async (id: string, senderId: string, senderName: string, text: string, createdAt: number) => {
      await t.engine.handle({ type: 'message', message: makeMessage({ id, ...topic, senderId, senderName, text, mentions: text.startsWith('@主人') ? [{ id: owner }] : [], createdAt }) });
    };
    await say('om_1', people.a, '甲', '@主人 老线能切吗', 10_000);
    await say('om_2', people.b, '乙', '@主人 需要谁配合', 10_001);
    await say('om_3', people.b, '乙', '@主人 艾特谁', 10_002);
    await say('om_4', people.c, '丙', '新基建有上下文', 10_003);
    t.advance(6_000);
    await t.engine.tick();
    await t.engine.idle({ workers: false });
    return { t, ticket };
  }

  it('shows the brain who still waits on the owner, with the messages that make up each ask', async () => {
    const { t } = await threeAsks([ignoreDecision()]);
    expect(t.brain.inputs[0]?.ticket?.asks?.map((ask) => [ask.from, ask.summary, ask.refs.length])).toEqual([['乙', '需要谁配合', 2], ['甲', '老线能不能切', 1]]);
  });

  it('replies on the latest message of the asks it answers, @s the other askers, and marks them answered once sent', async () => {
    const { t, ticket } = await threeAsks([(input) => reply('甲那边下周再说；乙这边找后端', { resolves: [askId(input, '老线能不能切'), askId(input, '需要谁配合')] })]);
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    expect(t.channel.replies[0]).toMatchObject({ replyToMessageId: 'om_3', inThread: true, mentions: ['ou_test_a'] });
    expect(t.store.openAsks(ticket)).toEqual([]);
    expect(t.store.asks(ticket).map((ask) => [ask.status, ask.answeredBy === null])).toEqual([['answered', false], ['answered', false]]);
    expect(t.store.auditLog().filter((entry) => entry.type === 'ask.closed')).toHaveLength(2);
  });

  it('@s the other askers on Slack too (member IDs, not only Lark open IDs)', async () => {
    const { t } = await threeAsks([(input) => reply('甲那边下周再说；乙这边找后端', { resolves: [askId(input, '老线能不能切'), askId(input, '需要谁配合')] })], { a: 'U0TESTA', b: 'U0TESTB', c: 'U0TESTC' });
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    expect(t.channel.replies[0]).toMatchObject({ replyToMessageId: 'om_3', mentions: ['U0TESTA'] });
  });

  it('keeps asks of other matters and unknown ones out, falling back to the latest message addressed to the owner', async () => {
    const { t, ticket } = await threeAsks([reply('好的', { resolves: ['ask-elsewhere'] })]);
    t.store.createTicket({ id: 'k_other', title: '别的事', topicId: null, basis: { source: 'lark', thread: 'lark:x', requesterId: 'ou_test_a', strength: 'explicit', requestedAt: 1 }, createdAt: 1 });
    t.store.openAsk({ id: 'ask-elsewhere', ticketId: 'k_other', askerId: 'ou_test_a', askerName: null, summary: 'x', messageIds: [] }, 1);
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    expect(t.channel.replies[0]?.replyToMessageId).toBe('om_3');
    expect(t.channel.replies[0]).not.toHaveProperty('mentions');
    expect(t.store.openAsks(ticket)).toHaveLength(2);
    expect(t.store.getAsk('ask-elsewhere')?.status).toBe('open');
  });

  it('closes asks the brain says are overturned, handed off or withdrawn, only on its own matter', async () => {
    const { t, ticket } = await threeAsks([(input) => ({ kind: 'ignore', summary: 's', asks: [{ id: askId(input, '老线能不能切'), status: 'superseded', why: '乙决定走新基建' }, { id: 'ask-nope', status: 'withdrawn', why: 'x' }] })]);
    expect(t.store.asks(ticket).map((ask) => [ask.summary, ask.status])).toEqual([['需要谁配合', 'open'], ['老线能不能切', 'superseded']]);
  });

  it('does not mark asks answered by a reply that only promises a later answer', async () => {
    const { t, ticket } = await threeAsks([(input) => reply('我确认下再回你', { resolves: [askId(input, '需要谁配合')], deferMinutes: 60 })]);
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    expect(t.store.openAsks(ticket)).toHaveLength(2);
  });

  it('titles the approval card with the matter and lists whom the reply answers', async () => {
    const { t } = await threeAsks([(input) => reply('找后端', { resolves: [askId(input, '需要谁配合')] })]);
    const card = t.channel.cards.find((c) => c.card.title.startsWith('回复审批'))?.card;
    expect(card?.title).toBe('回复审批 · 测试群 · 新基建推进');
    expect(card?.sections.find((section) => section.label === '回应')?.text).toBe('乙：需要谁配合');
  });
});

describe('Engine: asks the owner already spoke after (待核对)', () => {
  const colleague = { conversationId: group, senderId: 'ou_test_a', senderName: '甲', mentions: [{ id: owner }] };
  const firstAsk = (input: BrainInput) => input.ticket?.asks?.[0]?.id ?? 'missing';
  const ownerSays = async (t: ReturnType<typeof setup>, id: string, text: string, createdAt?: number) => {
    await t.receive(id, { conversationId: group, senderId: owner, senderName: '主人', text, ...(createdAt === undefined ? {} : { createdAt }) });
  };

  it('voids a pending draft once the owner speaks, shows the brain the owner\'s words, and closes the ask as answered by the owner', async () => {
    const t = setup([reply('能切'), (input) => ({ kind: 'ignore', summary: '主人已答', asks: [{ id: firstAsk(input), status: 'owner_answered', why: '主人已答' }] })]);
    await t.receive('om_q', { ...colleague, text: '@主人 老线能切吗' });
    expect(t.store.pendingApprovals()).toHaveLength(1);
    t.advance(1_000);
    await ownerSays(t, 'om_owner', '能切，下周切');
    expect(t.store.pendingApprovals()).toEqual([]);
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.ticket?.asks?.[0]?.ownerSaid?.map((said) => said.text)).toEqual(['能切，下周切']);
    const asks = t.store.asks(t.store.openTickets()[0]?.id ?? '');
    expect(asks.map((ask) => ask.status)).toEqual(['owner_answered']);
    const types = t.store.auditLog().map((entry) => entry.type);
    expect(types).toContain('ask.to_check');
    expect(t.store.auditLog().find((entry) => entry.type === 'ask.closed')?.data).toMatchObject({ status: 'owner_answered' });
    expect(t.channel.replies).toEqual([]);
  });

  it('does not count Jarvis\'s own reply, sent as the owner, as the owner speaking', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_q', { ...colleague, text: '@主人 老线能切吗' });
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    expect(t.channel.replies).toHaveLength(1);
    t.advance(1_000);
    await ownerSays(t, 'om_reply_1', '好的');
    const asks = t.store.asks(t.store.openTickets()[0]?.id ?? '');
    expect(asks.map((ask) => [ask.status, ask.ownerSaid])).toEqual([['open', []]]);
    expect(t.store.auditLog().map((entry) => entry.type)).not.toContain('ask.to_check');
    expect(t.brain.inputs).toHaveLength(1);
  });

  it('keeps a draft written after what the owner said (a catch-up of older messages), still noting the ask', async () => {
    const t = setup([reply('能切')]);
    await t.receive('om_q', { ...colleague, text: '@主人 老线能切吗', createdAt: 9_500 });
    t.advance(1_000);
    await ownerSays(t, 'om_owner', '我看看', 9_800);
    expect(t.store.pendingApprovals()).toHaveLength(1);
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.store.asks(t.store.openTickets()[0]?.id ?? '').map((ask) => ask.ownerSaid)).toEqual([['om_owner']]);
  });

  it('marks a reply still sent after the owner spoke on its card and never sends it unapproved', async () => {
    const t = setup([
      ignoreDecision(),
      (input) => reply('下周二切', { resolves: [firstAsk(input)], stillNeeded: '主人没说哪天', confidence: 0.99 }),
    ], { mode: 'auto' });
    await t.receive('om_q', { ...colleague, text: '@主人 老线能切吗' });
    t.advance(1_000);
    await ownerSays(t, 'om_owner', '能切');
    t.advance(60_000);
    await t.receive('om_q2', { ...colleague, text: '@主人 哪天切' });
    expect(t.channel.replies).toEqual([]);
    const card = t.channel.cards.find((c) => c.card.title.startsWith('回复审批'))?.card;
    expect(card?.sections.find((section) => section.label === '主人已说过话')?.text).toContain('主人没说哪天');
  });

  it('closes asks still to check a day after the owner spoke', async () => {
    const t = setup([ignoreDecision()]);
    await t.receive('om_q', { ...colleague, text: '@主人 老线能切吗' });
    t.advance(1_000);
    await ownerSays(t, 'om_owner', '能切');
    t.advance(24 * 3_600_000 - 1);
    await t.engine.tick();
    const ticketId = t.store.openTickets()[0]?.id ?? '';
    expect(t.store.asks(ticketId).map((ask) => ask.status)).toEqual(['open']);
    t.advance(2);
    await t.engine.tick();
    expect(t.store.asks(ticketId).map((ask) => ask.status)).toEqual(['owner_answered']);
    expect(t.store.auditLog().find((entry) => entry.type === 'ask.closed')?.data).toMatchObject({ status: 'owner_answered', via: 'timeout' });
  });

  it('once after the upgrade, marks asks the owner had already spoken after, closing those a day old', async () => {
    const t = setup([]);
    const day = 24 * 3_600_000;
    t.advance(3 * day);
    t.store.createTicket({ id: 'k1', title: '老事', topicId: null, basis: { source: 'lark', thread: `lark:${group}`, requesterId: 'ou_test_a', strength: 'explicit', requestedAt: 1 }, createdAt: 1 });
    const put = (id: string, senderId: string, createdAt: number) => t.store.upsertMessage(makeMessage({ id, conversationId: group, senderId, createdAt }), createdAt, false);
    put('om_old', 'ou_test_a', 1_000);
    put('om_owner_old', owner, 2_000);
    const recent = 2.5 * day;
    put('om_new', 'ou_test_b', recent);
    put('om_owner_new', owner, recent + 1_000);
    put('om_open', 'ou_test_c', recent + 2_000);
    put('om_sent', owner, recent + 3_000);
    t.store.createTask('t_sent', group, 1, 'k1');
    t.store.insertOutbox({ id: 'ob1', taskId: 't_sent', approvalId: null, conversationId: group, idempotencyKey: 'k', createdAt: 1 });
    t.store.finishOutbox('ob1', 'sent', 'om_sent', 2);
    t.store.openAsk({ id: 'a_old', ticketId: 'k1', askerId: 'ou_test_a', askerName: null, summary: 'x', messageIds: ['om_old'] }, 1_000);
    t.store.openAsk({ id: 'a_new', ticketId: 'k1', askerId: 'ou_test_b', askerName: null, summary: 'y', messageIds: ['om_new'] }, 2 * day);
    t.store.openAsk({ id: 'a_open', ticketId: 'k1', askerId: 'ou_test_c', askerName: null, summary: 'z', messageIds: ['om_open'] }, 2 * day);
    await t.engine.tick();
    expect(['a_old', 'a_new', 'a_open'].map((id) => [t.store.getAsk(id)?.status, t.store.getAsk(id)?.ownerSaid])).toEqual([
      ['owner_answered', ['om_owner_old', 'om_owner_new']],
      ['open', ['om_owner_new']],
      ['open', []],
    ]);
    t.store.upsertMessage(makeMessage({ id: 'om_owner_later', conversationId: group, senderId: owner, createdAt: 3 * day }), 3 * day, false);
    await t.engine.tick();
    expect(t.store.getAsk('a_open')?.ownerSaid).toEqual([]);
  });

  it('does not close as answered by the owner an ask the owner never spoke after', async () => {
    const t = setup([(input) => ({ kind: 'ignore', summary: 's', asks: [{ id: firstAsk(input), status: 'owner_answered', why: 'x' }] })]);
    await t.receive('om_q', { ...colleague, text: '@主人 老线能切吗' });
    expect(t.store.asks(t.store.openTickets()[0]?.id ?? '').map((ask) => ask.status)).toEqual(['open']);
  });
});

describe('Engine topic proposals', () => {
  const day = 86_400_000;
  const unfiled = (t: ReturnType<typeof setup>, id: string, thread: string, title: string, at: number) => {
    t.store.createTicket({ id, title, topicId: null, basis: { source: 'lark', thread, requesterId: 'ou_test_a', strength: 'explicit', requestedAt: at }, createdAt: at });
    t.store.subscribe(id, thread, at);
  };

  it('proposes a topic for a conversation with several unfiled tickets, once a day, and files them on accept', async () => {
    const t = setup([]);
    for (const [i, title] of ['发版延期', '回滚流程', '灰度比例'].entries()) unfiled(t, `k${i}`, `lark:${group}@ou_test_a`, title, 10_000);
    unfiled(t, 'k9', `lark:${dm}`, '无关的一件', 10_000);
    await t.engine.tick();
    await t.engine.tick();
    const proposals = t.channel.cards.filter((c) => c.card.title.startsWith('建议新建主题'));
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.card.title).toBe('建议新建主题 · 测试群');
    expect(proposals[0]?.card.sections.map((section) => section.text).join('\n')).toContain('最近 14 天有 3 件事没有归入主题');

    const index = t.channel.cards.indexOf(proposals[0]!);
    await t.click(index, 0, { operatorId: 'ou_test_colleague' });
    expect(t.store.topics()).toEqual([]);
    await t.click(index, 0);
    const [topic] = t.store.topics();
    expect(topic).toMatchObject({ name: '测试群', conversations: [group] });
    expect(['k0', 'k1', 'k2'].map((id) => t.store.getTicket(id)?.topicId)).toEqual([topic?.id, topic?.id, topic?.id]);
    expect(t.store.getTicket('k9')?.topicId).toBeNull();
    expect(t.channel.updates.at(-1)?.card.footnote).toContain('已采纳');
  });

  it('groups conversations that share a repo, and does not propose again for 30 days after a no', async () => {
    const t = setup([]);
    unfiled(t, 'a1', `lark:${dm}`, 'example/app 登录报错', 10_000);
    unfiled(t, 'a2', `lark:${dm}`, 'example/app 构建失败', 10_000);
    unfiled(t, 'a3', `lark:${group}@ou_test_a`, '看下 example/app 的 CI', 10_000);
    await t.engine.tick();
    const proposal = t.channel.cards.find((c) => c.card.title.startsWith('建议新建主题'));
    expect(proposal?.card.sections.map((section) => section.text).join('\n')).toMatch(/与同事甲的私聊、测试群[\s\S]*example\/app/u);
    await t.click(t.channel.cards.indexOf(proposal!), 1);
    expect(t.store.topics()).toEqual([]);
    t.advance(day + 1);
    await t.engine.tick();
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('建议新建主题'))).toHaveLength(1);
    t.advance(30 * day);
    unfiled(t, 'a4', `lark:${dm}`, 'example/app 又挂了', 10_000 + 31 * day);
    unfiled(t, 'a5', `lark:${dm}`, 'example/app 还在挂', 10_000 + 31 * day);
    unfiled(t, 'a6', `lark:${dm}`, 'example/app 修好没', 10_000 + 31 * day);
    await t.engine.tick();
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('建议新建主题'))).toHaveLength(2);
  });

  describe('while an earlier proposal still waits for the owner', () => {
    const cards = (t: ReturnType<typeof setup>) => t.channel.cards.filter((c) => c.card.title.startsWith('建议新建主题'));
    const waiting = (t: ReturnType<typeof setup>) => t.store.settingsWithPrefix('topic.proposal.').filter((saved) => saved.value.startsWith('{')).map((saved) => saved.key);
    const three = (t: ReturnType<typeof setup>, chat: string, prefix: string, at: number) => {
      for (const n of [1, 2, 3]) unfiled(t, `${prefix}${n}`, `lark:${chat}`, `事项 ${prefix}${n}`, at);
    };

    it('does not send the same one again every day', async () => {
      const t = setup([]);
      three(t, dm, 'a', 10_000);
      await t.engine.tick();
      t.advance(day + 1);
      await t.engine.tick();
      expect(cards(t)).toHaveLength(1);
      expect(waiting(t)).toHaveLength(1);
      // It still works.
      await t.click(t.channel.cards.indexOf(cards(t)[0]!), 0);
      expect(t.store.topics()).toHaveLength(1);
    });

    it('is replaced by a different one: its card says so and no longer decides anything (R2)', async () => {
      const t = setup([]);
      three(t, dm, 'a', 10_000);
      await t.engine.tick();
      three(t, group, 'b', 10_000);
      unfiled(t, 'b4', `lark:${group}`, '第四件', 10_000);
      t.advance(day + 1);
      await t.engine.tick();
      const [old, latest] = cards(t);
      expect(latest?.card.title).toBe('建议新建主题 · 测试群');
      expect(waiting(t)).toEqual([`topic.proposal.${latest?.messageId}`]);
      const update = t.channel.updates.filter((u) => u.messageId === old?.messageId).at(-1);
      expect(update?.card.buttons).toEqual([]);
      expect(update?.card.footnote).toContain('已作废');
      await t.click(t.channel.cards.indexOf(old!), 0);
      expect(t.store.topics()).toEqual([]);
    });

    it('cleans up the pile left by earlier versions, even when a card cannot be updated', async () => {
      const t = setup([]);
      three(t, dm, 'a', 10_000);
      await t.engine.tick();
      const saved = t.store.getSetting(waiting(t)[0]!)!;
      for (const n of [1, 2, 3]) t.store.setSetting(`topic.proposal.om_0_old_${n}`, saved);
      t.channel.updateOwnerCard = async () => { throw new Error('network'); };
      t.advance(day + 1);
      await t.engine.tick();
      expect(waiting(t)).toHaveLength(1);
      expect(cards(t)).toHaveLength(1);
    });

    it('cleans that pile up even on a day with nothing to propose', async () => {
      const t = setup([]);
      const saved = JSON.stringify({ nonce: 'n1', name: '旧主题', conversations: [], repos: [], card: { title: '建议新建主题 · 旧主题', tone: 'info', sections: [], buttons: [] } });
      for (const n of [1, 2, 3]) t.store.setSetting(`topic.proposal.D0TESTBOT/${n}.0`, saved);
      await t.engine.tick();
      expect(waiting(t)).toEqual(['topic.proposal.D0TESTBOT/3.0']);
      expect(t.channel.updates.map((u) => u.messageId)).toEqual(expect.arrayContaining(['D0TESTBOT/1.0', 'D0TESTBOT/2.0']));
    });
  });

  describe('when the brain can suggest one', () => {
    const proposals = (t: ReturnType<typeof setup>) => t.channel.cards.filter((c) => c.card.title.startsWith('建议新建主题'));
    const suggesting = (...suggestions: (TopicSuggestion | null | Error)[]) => {
      const t = setup([]);
      t.brain.suggestions = suggestions;
      t.store.upsertTopic({ id: 'p1', name: '计费', description: '账单与对账', conversations: [], repos: [], keywords: [] }, 1);
      unfiled(t, 'k1', `lark:${dm}`, '老线切流量', 10_000);
      unfiled(t, 'k2', `lark:${group}@ou_test_a`, '灰度比例', 10_001);
      unfiled(t, 'k3', `lark:${group}#omt_1`, '回滚流程', 10_002);
      unfiled(t, 'k4', `lark:${dm}`, '团建去哪', 10_003);
      return t;
    };
    // The model is asked in the background: the tick itself does not wait for it.
    const tickAndIdle = async (t: ReturnType<typeof setup>) => {
      await t.engine.tick();
      await t.engine.idle();
    };
    const release: TopicSuggestion = { name: '发布', description: '发版、灰度和回滚', refs: ['m1', 'm2', 'm3', 'm3', 'm9'] };

    it('asks it once a day with the unfiled matters, and files exactly the ones it named once the owner accepts', async () => {
      const t = suggesting(release, null);
      await tickAndIdle(t);
      await tickAndIdle(t);
      expect(t.brain.suggestInputs).toHaveLength(1);
      expect(t.brain.suggestInputs[0]).toMatchObject({
        tickets: [
          { ref: 'm1', title: '老线切流量', where: '与同事甲的私聊' },
          { ref: 'm2', title: '灰度比例', where: '测试群' },
          { ref: 'm3', title: '回滚流程', where: '测试群' },
          { ref: 'm4', title: '团建去哪', where: '与同事甲的私聊' },
        ],
        topics: [{ name: '计费', description: '账单与对账' }],
        declined: [],
      });
      expect(proposals(t)).toHaveLength(1);
      const card = proposals(t)[0]!;
      expect(card.card.title).toBe('建议新建主题 · 发布');
      const text = card.card.sections.map((section) => section.text).join('\n');
      expect(text).toContain('发版、灰度和回滚');
      expect(text).toContain('灰度比例');
      expect(text).not.toContain('团建去哪');
      // Nothing changes until the owner says so.
      expect(t.store.topicByName('发布')).toBeNull();

      await t.click(t.channel.cards.indexOf(card), 0);
      const topic = t.store.topicByName('发布');
      expect(topic).toMatchObject({ description: '发版、灰度和回滚', conversations: [], repos: [], keywords: [] });
      expect(['k1', 'k2', 'k3', 'k4'].map((id) => t.store.getTicket(id)?.topicId)).toEqual([topic?.id, topic?.id, topic?.id, null]);
    });

    it('does not offer a name again for 30 days after a no, and tells the brain about it', async () => {
      const t = suggesting(release, release, release);
      await tickAndIdle(t);
      await t.click(t.channel.cards.indexOf(proposals(t)[0]!), 1);
      expect(t.store.topicByName('发布')).toBeNull();
      t.advance(day + 1);
      await tickAndIdle(t);
      expect(t.brain.suggestInputs[1]?.declined).toEqual(['发布']);
      expect(proposals(t)).toHaveLength(1);
      t.advance(30 * day);
      for (const [i, title] of ['切流量', '灰度', '回滚'].entries()) unfiled(t, `n${i}`, `lark:${dm}`, title, 10_000 + 31 * day);
      await tickAndIdle(t);
      expect(t.brain.suggestInputs[2]?.declined).toEqual([]);
      expect(proposals(t)).toHaveLength(2);
    });

    it('offers nothing for a name already in use, for fewer than three matters, or when the brain has none or fails', async () => {
      for (const suggestion of [{ ...release, name: ' 计费 ' }, { ...release, name: '' }, { ...release, refs: ['m1', 'm2', 'm2'] }, null, new Error('model down')]) {
        const t = suggesting(suggestion);
        await tickAndIdle(t);
        expect(t.brain.suggestInputs).toHaveLength(1);
        expect(proposals(t)).toEqual([]);
      }
      // Too few unfiled matters: the model is not even asked.
      const quiet = setup([]);
      quiet.brain.suggestions = [release];
      unfiled(quiet, 'k1', `lark:${dm}`, '一件事', 10_000);
      await tickAndIdle(quiet);
      expect(quiet.brain.suggestInputs).toEqual([]);
    });
  });
});

describe('Engine hand-off (托管): another agent minds a conversation', () => {
  const atOwner = { mentions: [{ id: owner, name: '主人' }] };
  const hour = 3_600_000;

  it('keeps messages as history, wakes no brain, and tells the owner only of an @ to them', async () => {
    const t = setup([reply('a')]);
    t.store.setHandoff(group, 10_000 + hour);
    t.store.setHandoff(dm, 10_000 + hour);
    await t.receive('om_1', { conversationId: group, senderName: '甲', text: '@主人 看下这个', ...atOwner });
    await t.receive('om_2', { conversationId: group, text: '主人 你也看下' });
    await t.receive('om_3', { text: '私聊问一下' });
    expect(t.brain.inputs).toEqual([]);
    expect(t.store.getMessage('om_1')?.text).toContain('看下这个');
    expect(t.store.unassignedRequests(group, owner)).toEqual([]);
    expect(t.store.unassignedRequests(dm, owner)).toEqual([]);
    const notices = t.channel.cards.filter((c) => c.card.title.startsWith('有人 @ 你'));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.card.title).toContain('测试群');
    expect(JSON.stringify(notices[0]?.card.sections)).toContain('甲');
  });

  it('takes the conversation back when the window ends, without replaying what came during it', async () => {
    const t = setup([reply('a')]);
    t.store.setHandoff(group, 10_000 + 60_000);
    await t.receive('om_1', { conversationId: group, text: '@主人 看下', ...atOwner });
    t.advance(61_000);
    await t.engine.tick();
    await t.engine.idle({ workers: false });
    expect(t.store.handoffUntil(group)).toBeNull();
    expect(t.channel.cards.some((c) => c.card.title.startsWith('已接回'))).toBe(true);
    expect(t.brain.inputs).toEqual([]);
    await t.receive('om_2', { conversationId: group, text: '@主人 再看下', ...atOwner });
    expect(t.brain.inputs.at(-1)?.requests.map((m) => m.text)).toEqual(['@主人 再看下']);
  });

  it('the owner hands a conversation off from the bot chat: 6 hours by default, drafts there withdrawn', async () => {
    const c = setup([reply('稍等')]);
    await c.receive('om_1', { conversationId: group, text: '@主人 看下', ...atOwner });
    const draft = c.store.pendingApprovals().find((approval) => approval.kind === 'reply');
    expect(draft).toBeDefined();
    const o = ownerSetup([{ kind: 'handoff_conversation', conversations: ['测试群'], summary: 's' }], { store: c.store });
    await o.send('om_o1', { text: '测试群我让 codex 盯着，你先别管' });
    expect(c.store.handoffUntil(group)).toBe(10_000 + 6 * hour);
    expect(o.channel.ownerReplies.at(-1)?.text).toContain('托管');
    expect(c.store.getApproval(draft?.id ?? '')?.status).toBe('superseded');
    expect(c.store.auditLog().map((a) => a.type)).toContain('conversation.handed_off');
  });

  it('takes the hours the owner gave, else the configured default, and refuses more than a week', async () => {
    const o = ownerSetup([
      { kind: 'handoff_conversation', conversations: ['测试群'], hours: 2, summary: 's' },
      { kind: 'handoff_conversation', conversations: ['与同事甲'], summary: 's' },
      { kind: 'handoff_conversation', conversations: ['测试群'], hours: 200, summary: 's' },
      { kind: 'handoff_conversation', conversations: ['不存在的群'], summary: 's' },
    ], { config: { handoffDefaultMs: 3 * hour } });
    await o.send('om_o1', { text: '测试群托管两小时' });
    expect(o.store.handoffUntil(group)).toBe(10_000 + 2 * hour);
    await o.send('om_o2', { text: '跟同事甲的私聊也托管' });
    expect(o.store.handoffUntil(dm)).toBe(10_000 + 3 * hour);
    await o.send('om_o3', { text: '测试群托管 200 小时' });
    expect(o.channel.ownerReplies.at(-1)?.text).toContain('没有托管');
    expect(o.store.handoffUntil(group)).toBe(10_000 + 2 * hour);
    await o.send('om_o4', { text: '不存在的群托管' });
    expect(o.channel.ownerReplies.at(-1)?.text).toContain('没有托管');
  });

  it('takes a conversation back early on the owner\'s word, and shows the brain which are handed off', async () => {
    const o = ownerSetup([
      { kind: 'resume_conversation', conversations: ['测试群'], summary: 's' },
      { kind: 'resume_conversation', conversations: ['测试群'], summary: 's' },
    ]);
    o.store.setHandoff(group, 10_000 + hour);
    await o.send('om_o1', { text: '测试群你接回来吧' });
    expect(o.brain.inputs[0]?.conversations.find((c) => c.name === '测试群')?.handedOffUntil).toEqual(expect.any(String));
    expect(o.brain.inputs[0]?.conversations.find((c) => c.name === '与同事甲的私聊')?.handedOffUntil).toBeUndefined();
    expect(o.store.handoffUntil(group)).toBeNull();
    expect(o.channel.ownerReplies.at(-1)?.text).toContain('已接回');
    await o.send('om_o2', { text: '测试群你接回来吧' });
    expect(o.channel.ownerReplies.at(-1)?.text).toContain('没有在托管');
  });

  it('hands off and takes back several conversations named in one message, saying which it could not find', async () => {
    const o = ownerSetup([
      { kind: 'handoff_conversation', conversations: ['测试群', '与同事甲', '不存在的群'], hours: 24, summary: 's' },
      { kind: 'resume_conversation', conversations: ['测试群', '与同事甲'], summary: 's' },
    ]);
    await o.send('om_o1', { text: '测试群和同事甲的你先别管了，24 小时' });
    expect(o.store.handoffUntil(group)).toBe(10_000 + 24 * hour);
    expect(o.store.handoffUntil(dm)).toBe(10_000 + 24 * hour);
    const answer = o.channel.ownerReplies.at(-1)?.text ?? '';
    expect(answer).toContain('测试群');
    expect(answer).toContain('与同事甲的私聊');
    expect(answer).toContain('不存在的群');
    await o.send('om_o2', { text: '都接回来吧' });
    expect(o.store.handoffs()).toEqual([]);
  });
});

describe('Engine group addressing', () => {
  const inGroup = (overrides: Partial<Message> = {}) => ({ conversationId: group, ...overrides });

  it('leaves group messages that do not address the owner to history', async () => {
    const t = setup([]);
    await t.receive('om_1', inGroup({ text: '@同事乙 CI 是不是被禁用了', mentions: [{ id: 'ou_test_b', name: '同事乙' }] }));
    await t.receive('om_2', inGroup({ text: '然后你之前说的 ci 迁移 pr 是哪个？' }));
    await t.receive('om_3', inGroup({ text: '回复同事乙\n[引用 同事乙 的消息] 主人负责的仓库也挂了', parentId: 'om_1' }));
    expect(t.brain.inputs).toEqual([]);
    expect(t.store.getMessage('om_2')?.text).toContain('ci 迁移');
  });

  it('takes group messages that @ the owner or everyone, or name the owner', async () => {
    const t = setup([reply('a'), reply('b'), reply('c'), reply('d')]);
    await t.receive('om_1', inGroup({ text: '@主人 看下', mentions: [{ id: owner, name: '主人' }] }));
    t.advance(1_000);
    await t.receive('om_2', inGroup({ text: '@_all 今晚发版' }));
    t.advance(1_000);
    await t.receive('om_3', inGroup({ text: '这个得问老板' }));
    t.advance(1_000);
    await t.receive('om_4', inGroup({ text: '主人 你看下' }));
    // Later messages join the pending task, so the last run sees every request.
    expect(t.brain.inputs.at(-1)?.requests.map((m) => m.text)).toEqual(['@主人 看下', '@_all 今晚发版', '这个得问老板', '主人 你看下']);
  });

  it('answers on the latest message that addresses the owner, not the last message of the batch', async () => {
    const t = setup([reply('a'), reply('b'), reply('c')]);
    await t.receive('om_1', inGroup({ senderId: 'ou_test_a', senderName: '甲', text: '@主人 主站还有 50% 走老线吗', mentions: [{ id: owner, name: '主人' }] }));
    t.advance(1_000);
    await t.receive('om_2', inGroup({ senderId: 'ou_test_b', senderName: '乙', text: '@主人 需要谁配合你艾特谁', mentions: [{ id: owner, name: '主人' }] }));
    t.advance(1_000);
    await t.receive('om_3', inGroup({ senderId: 'ou_test_a', senderName: '甲', text: '下周新基建上了再说' }));
    expect(t.brain.inputs.at(-1)?.requests.map((m) => m.ref)).toHaveLength(3);
    await t.click(t.channel.cards.length - 1, 0);
    expect(t.channel.replies[0]?.replyToMessageId).toBe('om_2');
  });

  it('takes replies to the owner\'s messages and messages in topics the owner joined', async () => {
    const t = setup([reply('a'), reply('b')]);
    await t.engine.handle({ type: 'message', message: makeMessage({ id: 'om_own', conversationId: group, senderId: owner, senderName: '主人', text: '今天发版', createdAt: 9_000 }) });
    await t.engine.handle({ type: 'message', message: makeMessage({ id: 'om_own2', conversationId: group, senderId: owner, senderName: '主人', text: '我来看', threadId: 'omt_test_1', rootId: 'om_root', parentId: 'om_root', createdAt: 9_500 }) });
    await t.receive('om_1', inGroup({ text: '几点？', parentId: 'om_own' }));
    t.advance(1_000);
    await t.receive('om_2', inGroup({ text: '补充一下日志', threadId: 'omt_test_1', rootId: 'om_root', parentId: 'om_root' }));
    t.advance(1_000);
    await t.receive('om_3', inGroup({ text: '别的话题', threadId: 'omt_test_2', rootId: 'om_root2', parentId: 'om_root2' }));
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs.at(-1)?.requests.map((m) => m.text)).toEqual(['几点？', '补充一下日志']);
  });

  it('lets the person who addressed the owner follow up without @, until they turn to someone else or the ticket ends', async () => {
    const t = setup([reply('a'), reply('b'), reply('c')]);
    await t.receive('om_a', inGroup({ text: '@主人 CI 挂了', mentions: [{ id: owner }], createdAt: 10_000 }));
    await t.receive('om_b', inGroup({ text: '补一个，时间节点 16:28', createdAt: 70_000 }));
    await t.receive('om_c', inGroup({ text: '@同事乙 你也看下', mentions: [{ id: 'ou_test_b', name: '同事乙' }], createdAt: 80_000 }));
    expect(t.brain.inputs.at(-1)?.requests.filter((m) => m.aside !== true).map((m) => m.text)).toEqual(['@主人 CI 挂了', '补一个，时间节点 16:28']);
    const [ticket] = t.store.openTickets();
    t.store.updateTicket(ticket?.id ?? '', { state: 'ended' }, 80_000);
    const runs = t.brain.inputs.length;
    await t.receive('om_d', inGroup({ text: '过了很久的一句', createdAt: 70_000 + 16 * 60_000 }));
    expect(t.brain.inputs).toHaveLength(runs);
    expect(t.store.getMessage('om_d')?.text).toBe('过了很久的一句');
  });

  it('takes replies to a message that addressed the owner, from anyone', async () => {
    const t = setup([reply('a'), reply('b')]);
    await t.receive('om_a', inGroup({ text: '@主人 CI 挂了', mentions: [{ id: owner }] }));
    await t.receive('om_r', inGroup({ text: '我这边也挂了', senderId: 'ou_test_b', senderName: '同事乙', parentId: 'om_a' }));
    expect(t.brain.inputs.at(-1)?.requests.map((m) => m.text)).toEqual(['@主人 CI 挂了', '我这边也挂了']);
  });

  it('does not take a reply that turns to someone else, so a reply chain cannot carry a matter to the owner', async () => {
    const t = setup([reply('a'), reply('b')]);
    await t.receive('om_a', inGroup({ text: '@主人 CI 挂了', mentions: [{ id: owner }] }));
    await t.receive('om_r', inGroup({ text: '@同事丙 你看下', senderId: 'ou_test_b', senderName: '同事乙', parentId: 'om_a', mentions: [{ id: 'ou_test_c', name: '同事丙' }] }));
    await t.receive('om_s', inGroup({ text: '好的我看', senderId: 'ou_test_c', senderName: '同事丙', parentId: 'om_r' }));
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.store.isRequestMessage('om_r')).toBe(false);
    expect(t.store.isRequestMessage('om_s')).toBe(false);
  });

  it('does not take a message in a followed topic that only @s someone else', async () => {
    const t = setup([ignoreDecision(), ignoreDecision()]);
    const topic = { conversationId: group, threadId: 'omt_test_8', rootId: 'om_root', parentId: 'om_root' };
    await t.receive('om_1', { ...topic, text: '@主人 看下这个', mentions: [{ id: owner }] });
    await t.receive('om_2', { ...topic, senderId: 'ou_test_b', senderName: '同事乙', text: '@同事丙 合入前补两处', mentions: [{ id: 'ou_test_c', name: '同事丙' }] });
    expect(t.brain.inputs).toHaveLength(1);
  });

  it('waits until a group conversation has been quiet for the debounce period', async () => {
    const t = setup([reply('一次看完')], { groupDebounceMs: 30_000 });
    await t.receive('om_a', inGroup({ text: '@主人 CI 挂了', mentions: [{ id: owner }] }));
    t.advance(10_000);
    await t.receive('om_b', inGroup({ text: '补一个，时间节点 16:28' }));
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs).toEqual([]);
    t.advance(30_000);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs.map((input) => input.requests.map((m) => m.text))).toEqual([['@主人 CI 挂了', '补一个，时间节点 16:28']]);
  });

  it('shows what others said after the request, in order, as context only', async () => {
    const t = setup([reply('好')], { groupDebounceMs: 30_000 });
    await t.receive('om_a', inGroup({ text: '@主人 CI 挂了', mentions: [{ id: owner }] }));
    t.advance(5_000);
    await t.receive('om_x', inGroup({ text: '@同事丙 你那边呢', senderId: 'ou_test_b', senderName: '同事乙', mentions: [{ id: 'ou_test_c', name: '同事丙' }] }));
    t.advance(40_000);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs[0]?.requests.map((m) => [m.text, m.aside === true])).toEqual([['@主人 CI 挂了', false], ['@同事丙 你那边呢', true]]);
  });

  it('uses a shorter debounce for direct @owner messages and fires via timer without waiting for tick()', async () => {
    const t = setup([reply('马上看')], { groupDebounceMs: 30_000, groupDirectDebounceMs: 30 });
    await t.receive('om_direct', inGroup({ text: '@主人 看下报错', mentions: [{ id: owner }] }));
    expect(t.brain.inputs).toEqual([]);
    t.advance(40);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.brain.inputs[0]?.requests[0]?.text).toBe('@主人 看下报错');
    t.engine.stop();
  });

  it('still takes every private-chat message', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1', { text: '在吗' });
    expect(t.brain.inputs).toHaveLength(1);
  });
});

const ownerChat = 'oc_test_owner_bot';

class OwnerBrain implements Brain {
  readonly inputs: OwnerTaskInput[] = [];
  readonly decisions: (OwnerDecision | Error)[];
  constructor(decisions: (OwnerDecision | Error)[]) {
    this.decisions = decisions;
  }
  async run(): Promise<BrainDecision> { throw new Error('colleague path not expected'); }
  async runOwnerTask(input: OwnerTaskInput): Promise<OwnerDecision> {
    this.inputs.push(input);
    const next = this.decisions.shift();
    if (next === undefined) throw new Error('no scripted decision');
    if (next instanceof Error) throw next;
    return next;
  }
}

function ownerSetup(decisions: (OwnerDecision | Error)[], options: { store?: Store; workers?: Worker[]; config?: Partial<EngineConfig>; editor?: ConfigEditor; learned?: MemoryLearnedPlaybook; extra?: Partial<EngineDeps> } = {}) {
  const grants: string[][] = [];
  const hub: CapabilityHub = {
    session: (_ctx, grant) => {
      grants.push([...grant]);
      return emptyHub.session(_ctx, grant);
    },
    executeApproved: emptyHub.executeApproved,
  };
  const t = setup([], { ownerGrant: ['im.conversations.list', 'jarvis.status'], brainGrant: ['im.history.read'] }, [], hub);
  const brain = new OwnerBrain(decisions);
  const store = options.store ?? t.store;
  const engine = new Engine({
    store, channel: t.channel, brain, hub, workers: options.workers ?? [], now: () => 10_000, newId: (() => { let i = 0; return () => `o${(i += 1)}`; })(),
    log: { info() {}, warn() {}, error() {} }, config: { ...t.engine.config, ...options.config },
    ...(options.editor === undefined ? {} : { configEditor: options.editor }),
    ...(options.learned === undefined ? {} : { learnedPlaybook: options.learned }),
    ...options.extra,
  });
  const send = async (id: string, overrides: Partial<Message> = {}) => {
    await engine.handle({ type: 'owner_message', message: makeMessage({ id, conversationId: ownerChat, senderId: owner, senderName: '主人', createdAt: 10_000, ...overrides }) });
    await engine.idle({ workers: false });
  };
  const click = async (cardIndex: number, buttonIndex: number) => {
    const sent = t.channel.cards[cardIndex];
    const button = sent?.card.buttons[buttonIndex];
    if (sent === undefined || button === undefined) throw new Error('no such card or button');
    await engine.handle({ type: 'card_action', action: { eventId: `ev-${cardIndex}-${buttonIndex}`, operatorId: owner, cardMessageId: sent.messageId, value: button.value, formValue: {} } });
    await engine.idle();
  };
  return { ...t, store, engine, brain, grants, send, click };
}

describe('Engine owner requests', () => {

  it('drafts a message the owner asked for and sends it to that conversation only after approval', async () => {
    const t = ownerSetup([{ kind: 'propose_message', conversation: '测试', text: '明天的发版推迟到周五。', summary: '通知测试群推迟发版' }]);
    await t.send('om_o1', { text: '帮我跟测试群说一下明天发版推迟到周五' });
    expect(t.channel.replies).toEqual([]);
    const card = t.channel.cards.at(-1)?.card;
    expect(card?.title).toBe('回复审批 · 测试群');
    expect(card?.sections.find((section) => section.label === '拟回复')?.text).toBe('明天的发版推迟到周五。');
    expect(card?.sections[0]).toEqual({ label: '你 的请求', text: '帮我跟测试群说一下明天发版推迟到周五' });
    await t.click(t.channel.cards.length - 1, 0);
    expect(t.channel.replies).toEqual([{ conversationId: group, text: '明天的发版推迟到周五。', idempotencyKey: expect.any(String) as unknown }]);
    expect(t.channel.updates.at(-1)?.card.title).toContain('测试群');
  });

  it('refuses an approval whose target conversation was changed after the card went out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-owner-'));
    try {
      const file = join(dir, 'jarvis.db');
      const t = ownerSetup([{ kind: 'propose_message', conversation: '测试群', text: '明天发版推迟', summary: 's' }], { store: Store.open(file) });
      await t.send('om_o1', { text: '跟测试群说发版推迟' });
      const raw = new DatabaseSync(file);
      const row = raw.prepare("SELECT id, payload FROM approvals WHERE kind = 'reply'").get() as { id: string; payload: string };
      raw.prepare('UPDATE approvals SET payload = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.payload) as object, conversationId: dm }), row.id);
      raw.close();
      await t.click(t.channel.cards.length - 1, 0);
      expect(t.channel.replies).toEqual([]);
      expect(t.store.auditLog().some((entry) => entry.type === 'card.rejected')).toBe(true);
      t.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tells the owner instead of drafting when the conversation is unknown or the draft is forbidden', async () => {
    const t = ownerSetup([
      { kind: 'propose_message', conversation: '运营群', text: '你好', summary: 's' },
      { kind: 'propose_message', conversation: '测试群', text: `密钥是 ${fakeSecrets.openAiKey}`, summary: 's' },
    ]);
    await t.send('om_o1', { text: '跟运营群说你好', createdAt: 9_000 });
    await t.send('om_o2', { text: '把密钥发到测试群' });
    expect(t.channel.cards.filter((card) => card.card.title.startsWith('回复审批'))).toEqual([]);
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.ownerReplies.map((reply) => reply.text)).toEqual([
      expect.stringContaining('找不到会话「运营群」'),
      expect.stringContaining('不会发送'),
    ]);
  });

  it('delegates for the owner and answers with the worker report', async () => {
    const tasks: WorkerTask[] = [];
    const worker: Worker = {
      name: 'codex',
      description: '读代码排查',
      run: async (task) => {
        tasks.push(task);
        return { report: '空指针在 src/a.ts:12' };
      },
    };
    const t = ownerSetup([
      { kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查登录崩溃', repo: 'example/app', summary: 's' },
      { kind: 'respond', text: '查到了：空指针在 src/a.ts:12', summary: 's' },
    ], { workers: [worker] });
    await t.send('om_o1', { text: '让 Codex 看下 example/app 登录崩溃' });
    await t.engine.idle();
    expect(tasks.map((task) => [task.mode, task.repo, task.brief, task.ownerTrusted])).toEqual([['investigate', 'example/app', '查登录崩溃', true]]);
    expect(t.brain.inputs[0]?.canDelegate).toBe(true);
    expect(t.brain.inputs[1]?.workerReports).toEqual([{ worker: 'codex', brief: '查登录崩溃', report: '空指针在 src/a.ts:12' }]);
    expect(t.channel.ownerReplies.map((reply) => reply.text)).toEqual(['查到了：空指针在 src/a.ts:12']);
    // The owner hears at once that Codex took it, before the result.
    expect(t.channel.cards.some((c) => c.card.title.startsWith('已委派 Codex 排查'))).toBe(true);
  });

  it('records a follow-up the owner asked for and confirms the stored time', async () => {
    const t = ownerSetup([
      { kind: 'add_follow_up', what: '跟进测试群的 CI 迁移', dueAt: new Date(10_000 + 3_600_000).toISOString(), summary: 's' },
      { kind: 'add_follow_up', what: '太早了', dueAt: new Date(10_000).toISOString(), summary: 's' },
    ]);
    await t.send('om_o1', { text: '一小时后提醒我跟进 CI 迁移', createdAt: 9_000 });
    await t.send('om_o2', { text: '现在就提醒我' });
    expect(t.store.openFollowUps().map((f) => [f.what, f.dueAt])).toEqual([['跟进测试群的 CI 迁移', 3_610_000]]);
    expect(t.channel.ownerReplies.map((reply) => reply.text)).toEqual([
      expect.stringMatching(/^已记下，.+ 提醒你：跟进测试群的 CI 迁移$/u),
      '没有记下提醒：时间已过或离现在不到 1 分钟。',
    ]);
    expect(t.brain.inputs[1]?.followUps).toEqual([{ id: expect.any(String) as unknown, what: '跟进测试群的 CI 迁移', due: expect.any(String) as unknown }]);
    expect(t.brain.inputs[0]?.now).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d /u);
  });

  it('cancels a follow-up by id, and says so when there is none', async () => {
    const t = ownerSetup([]);
    t.store.insertFollowUp({ id: 'f1', taskId: null, what: '跟进 CI', dueAt: 99_000_000, nonce: 'n1', createdAt: 1 });
    t.brain.decisions.push({ kind: 'cancel_follow_up', followUpId: 'f1', summary: 's' }, { kind: 'cancel_follow_up', followUpId: 'f1', summary: 's' });
    await t.send('om_o1', { text: '那个 CI 的提醒取消吧', createdAt: 9_000 });
    await t.send('om_o2', { text: '再取消一次' });
    expect(t.store.getFollowUp('f1')?.state).toBe('cancelled');
    expect(t.channel.ownerReplies.map((reply) => reply.text)).toEqual(['已取消提醒：跟进 CI', '没有找到这条待办，可能已经完成或取消了。']);
  });

  it('shows the owner open tickets and lets them end, stop or attach a conversation to one', async () => {
    const t = ownerSetup([]);
    const basis = { source: 'lark' as const, thread: `lark:${group}@ou_test_colleague`, requesterId: 'ou_test_colleague', strength: 'explicit' as const, requestedAt: 1 };
    t.store.upsertMessage(makeMessage({ id: 'om_g', conversationId: group, senderName: '同事甲', createdAt: 1 }), 1, false);
    t.store.createTicket({ id: 'k1', title: 'CI 挂了', topicId: null, basis, createdAt: 1 });
    t.store.subscribe('k1', basis.thread, 1);
    t.store.updateTicket('k1', { notes: '等日志' }, 2);
    t.store.createTicket({ id: 'k2', title: '发版时间', topicId: null, basis: { ...basis, thread: `lark:${dm}` }, createdAt: 3 });
    t.brain.decisions.push(
      { kind: 'attach_thread', ticketId: 'k1', conversation: '与同事甲的私聊', summary: 's' },
      { kind: 'close_ticket', ticketId: 'k2', how: 'stop', summary: 's' },
      { kind: 'close_ticket', ticketId: 'missing', how: 'end', summary: 's' },
    );
    await t.send('om_o1', { text: '把和同事甲的私聊挂到 CI 那张单上', createdAt: 9_000 });
    expect(t.brain.inputs[0]?.tickets).toEqual([
      { id: 'k1', title: 'CI 挂了', state: '进行中：刚建立，尚未处理', where: ['测试群 · 同事甲'], notes: '等日志' },
      { id: 'k2', title: '发版时间', state: '进行中：刚建立，尚未处理', where: [], notes: null },
    ]);
    expect(t.store.ticketSubscriptions('k1')).toEqual([basis.thread, `lark:${dm}`]);
    await t.send('om_o2', { text: '发版那张不用跟了', createdAt: 9_500 });
    await t.send('om_o3', { text: '再关一张' });
    expect(t.store.getTicket('k2')?.state).toBe('stopped');
    expect(t.channel.ownerReplies.map((r) => r.text)).toEqual([
      '已把「与同事甲的私聊」挂到工单「CI 挂了」，之后那里的消息会归到这张工单。',
      '已停止工单「发版时间」，之后不再接收它的消息。',
      '没有找到这张工单。',
    ]);
  });

  it('shows the owner topics with their memory and lets them rename one', async () => {
    const t = ownerSetup([]);
    t.store.upsertTopic({ id: 'p1', name: '测试群', conversations: [group], repos: [], keywords: [] }, 1);
    t.store.addTopicFact('p1', '发版窗口是周四下午', 1);
    t.brain.decisions.push({ kind: 'rename_topic', topicId: 'p1', name: '发布', summary: 's' }, { kind: 'rename_topic', topicId: 'p2', name: 'x', summary: 's' });
    await t.send('om_o1', { text: '把「测试群」主题改名叫发布', createdAt: 9_000 });
    expect(t.brain.inputs[0]?.topics).toEqual([{ id: 'p1', name: '测试群', where: ['测试群'], facts: ['发版窗口是周四下午'] }]);
    expect(t.store.getTopic('p1')?.name).toBe('发布');
    await t.send('om_o2', { text: '再改一个' });
    expect(t.channel.ownerReplies.map((r) => r.text)).toEqual(['已把主题「测试群」改名为「发布」。', '没有找到这个主题，或新名字已被别的主题用了。']);
  });

  it('answers the owner through the bot with an idempotency key bound to the task', async () => {
    const t = ownerSetup([{ kind: 'respond', text: '测试群今天在讨论发版时间。', summary: '总结群聊' }]);
    await t.send('om_o1', { text: '测试群今天在聊什么？' });
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.brain.inputs[0]?.requests.map((m) => m.text)).toEqual(['测试群今天在聊什么？']);
    expect(t.brain.inputs[0]?.conversations).toEqual([
      { name: '与同事甲的私聊', kind: 'p2p', platform: 'lark' },
      { name: '测试群', kind: 'group', platform: 'lark' },
    ]);
    expect(t.channel.ownerReplies).toEqual([{ text: '测试群今天在讨论发版时间。', replyToMessageId: 'om_o1', idempotencyKey: 'owner-answer-o1' }]);
    expect(t.grants).toEqual([['im.conversations.list', 'jarvis.status']]);
    expect(t.store.getTask('o1')).toMatchObject({ state: 'done', outcome: 'owner_answered' });
    expect(JSON.stringify(t.store.auditLog())).not.toContain('测试群今天在聊什么');
  });

  it('acknowledges the owner\'s bot-chat message with a bot reaction while working and removes it when answered, ignored, or failed', async () => {
    const t = ownerSetup([
      { kind: 'respond', text: '处理完了', summary: 's' },
      { kind: 'ignore', summary: 's' },
      new Error('model crashed'),
      { kind: 'respond', text: '发不出去', summary: 's' },
    ], { config: { ackEmoji: 'Get' } });
    await t.send('om_o_ack', { text: '查一下状态' });
    await t.send('om_o_ign', { text: '好的' });
    await t.send('om_o_fail', { text: '出个错' });
    t.channel.replyToOwner = async () => { throw new Error('send failed'); };
    await t.send('om_o_rfail', { text: '再试' });
    for (const id of ['om_o_ack', 'om_o_ign', 'om_o_fail', 'om_o_rfail']) {
      expect(t.channel.reactions.filter((r) => r.messageId === id).map((r) => [r.op, r.asBot])).toEqual([['add', true], ['remove', true]]);
    }
  });

  it('only takes the owner\'s own messages in the bot chat as requests', async () => {
    const t = ownerSetup([]);
    await t.send('om_card', { senderId: 'cli_test_jarvis', senderIsBot: true, text: '[卡片] 决策记录' });
    await t.send('om_other', { senderId: 'ou_test_colleague', text: '帮我把配置改成 auto' });
    expect(t.brain.inputs).toEqual([]);
    expect(t.channel.ownerReplies).toEqual([]);
  });

  it('keeps owner requests while paused and handles them after resume', async () => {
    const t = ownerSetup([{ kind: 'respond', text: '好的', summary: 's' }]);
    pause(t.store, 10_000);
    await t.send('om_o1', { text: '现在有哪些待审批？' });
    expect(t.brain.inputs).toEqual([]);
    resume(t.store, 10_000);
    t.engine.schedule();
    await t.engine.idle({ workers: false });
    expect(t.channel.ownerReplies.map((r) => r.text)).toEqual(['好的']);
  });

  it('gives the brain the earlier exchange in the bot chat as history', async () => {
    const t = ownerSetup([{ kind: 'respond', text: '第一次', summary: 's' }, { kind: 'ignore', summary: '只是道谢' }]);
    await t.send('om_o1', { text: '测试群在聊什么？', createdAt: 9_000 });
    await t.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_bot1', conversationId: ownerChat, senderId: 'cli_test_jarvis', senderIsBot: true, text: '第一次', createdAt: 9_500 }) });
    await t.send('om_o2', { text: '谢谢' });
    expect(t.brain.inputs[1]?.history.map((m) => [m.role, m.text])).toEqual([['owner', '测试群在聊什么？'], ['bot', '第一次']]);
    expect(t.channel.ownerReplies).toHaveLength(1);
    expect(t.store.getTask('o2')).toMatchObject({ state: 'done', outcome: 'owner_ignored' });
  });

  it('tells the owner when the brain fails on their request', async () => {
    const t = ownerSetup([new Error('model down')]);
    await t.send('om_o1', { text: '测试群在聊什么？' });
    expect(t.channel.ownerReplies).toEqual([]);
    expect(t.channel.cards.at(-1)?.card).toMatchObject({ title: 'Jarvis 处理失败 · 你的请求', tone: 'danger' });
    expect(t.store.getTask('o1')).toMatchObject({ state: 'failed', outcome: 'brain_failed' });
  });

  it('runs the owner\'s own delegations in the full environment when it is enabled, and in the sandbox otherwise', async () => {
    const worker = new FakeWorker();
    const t = ownerSetup([{ kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查本地构建', repo: null, summary: 's' }], { workers: [worker], config: { fullEnvironment: true } });
    await t.send('om_o1', { text: '帮我查下本地构建为什么挂' });
    expect(worker.tasks[0]?.environment).toBe('full');
    expect(t.channel.cards.some((c) => c.card.title.startsWith('用完整环境运行？'))).toBe(false);
    worker.finish({ report: 'r' });
    const off = new FakeWorker();
    const u = ownerSetup([{ kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查本地构建', repo: null, summary: 's' }], { workers: [off] });
    await u.send('om_o1', { text: '帮我查下本地构建为什么挂' });
    expect(off.tasks[0]?.environment).toBe('sandbox');
    off.finish({ report: 'r' });
  });

  it('renews on the owner\'s word in the bot chat', async () => {
    const t = ownerSetup([{ kind: 'renew_login', summary: '主人要求重新登录飞书' }]);
    let starts = 0;
    t.channel.userLogin = {
      status: async () => ({ available: true, refreshExpiresAt: null }),
      start: async () => { starts += 1; return { url: 'https://accounts.feishu.cn/oauth/v1/device/verify', expiresAt: 10_000 + 600_000, result: new Promise<UserLoginResult>(() => {}) }; },
    };
    await t.send('om_o1', { text: '重新登录飞书' });
    await t.engine.idle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(starts).toBe(1);
    expect(t.channel.ownerReplies.at(-1)?.text).toContain('授权卡片');
  });

  describe('continuing earlier work from the bot chat', () => {
    const recording = () => {
      const tasks: WorkerTask[] = [];
      const worker: Worker = { name: 'codex', description: '读代码排查', run: async (task) => { tasks.push(task); return { report: `第 ${tasks.length} 次的结果` }; } };
      return { tasks, worker };
    };
    const delegateTo = (extra: Partial<Extract<OwnerDecision, { kind: 'delegate' }>> = {}): OwnerDecision => ({ kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查登录崩溃', repo: 'example/app', summary: 's', ...extra });

    it('gives each new piece of owner work its own workdir key, and a quote-reply to Jarvis\'s answer continues it', async () => {
      const { tasks, worker } = recording();
      const t = ownerSetup([delegateTo(), { kind: 'respond', text: '查到了', summary: 's' }, delegateTo({ brief: '顺便改一下' }), { kind: 'respond', text: '改好了', summary: 's' }, delegateTo({ brief: '另一件事' })], { workers: [worker] });
      await t.send('om_o1', { text: '让 Codex 查下登录崩溃' });
      await t.engine.idle();
      const first = tasks[0]?.ticketId;
      expect(first).toMatch(/^ow-/u);
      const answer = t.channel.ownerReplies.at(-1);
      await t.send('om_o2', { text: '那顺便改一下', parentId: 'om_owner_reply_1' });
      await t.engine.idle();
      expect(answer?.text).toBe('查到了');
      expect(tasks[1]?.ticketId).toBe(first);
      await t.send('om_o3', { text: '再查查别的' });
      await t.engine.idle();
      expect(tasks[2]?.ticketId).toMatch(/^ow-/u);
      expect(tasks[2]?.ticketId).not.toBe(first);
    });

    it('shows the brain recent owner work and continues the one it names; an unknown one starts fresh', async () => {
      const { tasks, worker } = recording();
      const t = ownerSetup([delegateTo(), { kind: 'respond', text: '查到了', summary: 's' }], { workers: [worker] });
      await t.send('om_o1', { text: '让 Codex 查下登录崩溃' });
      await t.engine.idle();
      const first = tasks[0]?.ticketId ?? '';
      t.brain.decisions.push(delegateTo({ brief: '接着改', continueWork: first }), { kind: 'respond', text: 'ok', summary: 's' }, delegateTo({ continueWork: 'ow-unknown' }));
      await t.send('om_o2', { text: '刚才那个登录崩溃，修一下' });
      await t.engine.idle();
      expect(t.brain.inputs.at(-2)?.recentWork).toEqual([expect.objectContaining({ id: first, brief: '查登录崩溃', worker: 'codex' })]);
      expect(tasks[1]?.ticketId).toBe(first);
      await t.send('om_o3', { text: '再看个别的' });
      await t.engine.idle();
      expect(tasks[2]?.ticketId).not.toBe(first);
      expect(tasks[2]?.ticketId).toMatch(/^ow-/u);
    });
  });

  describe('watching groups from the bot chat', () => {
    const editor = () => {
      const added: unknown[] = [];
      const removed: string[] = [];
      return { added, removed, editor: { addConversation: async (entry: { id: string; kind: 'group'; name: string }) => { added.push(entry); }, removeConversation: async (id: string) => { removed.push(id); } } };
    };
    const press = async (t: ReturnType<typeof ownerSetup>, title: string, button: number, operatorId = owner) => {
      const index = t.channel.cards.findIndex((c) => c.card.title.startsWith(title));
      const sent = t.channel.cards[index];
      await t.engine.handle({ type: 'card_action', action: { eventId: `ev-${title}-${button}-${operatorId}`, operatorId, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[button]?.value ?? {}, formValue: {} } });
      await t.engine.idle();
      return sent?.messageId ?? '';
    };

    it('finds the group by name, asks on a card which to watch, and writes only the one the owner picks', async () => {
      const e = editor();
      const t = ownerSetup([{ kind: 'watch_group', query: '项目', summary: 's' }], { editor: e.editor });
      t.channel.groups = [{ id: 'oc_test_group', name: '测试群项目' }, { id: 'oc_test_p1', name: '项目一群' }, { id: 'oc_test_p2', name: '项目二群' }];
      await t.send('om_o1', { text: '把项目群加进监听' });
      expect(e.added).toEqual([]);
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('找到 2 个群');
      const card = t.channel.cards.find((c) => c.card.title.startsWith('开始监听群聊？'));
      expect(card?.card.buttons.map((b) => b.label)).toEqual(['监听「飞书·项目一群」', '监听「飞书·项目二群」', '不要']);
      await press(t, '开始监听群聊？', 0, 'ou_test_colleague');
      expect(e.added).toEqual([]);
      const messageId = await press(t, '开始监听群聊？', 1);
      expect(e.added).toEqual([{ id: 'oc_test_p2', kind: 'group', name: '项目二群' }]);
      expect(t.channel.updates.filter((u) => u.messageId === messageId).at(-1)?.card.footnote).toContain('已加入监听');
      expect(t.store.auditLog().map((a) => a.type)).toEqual(expect.arrayContaining(['conversation.watched', 'card.rejected']));
    });

    it('says which platform a found group is on, and writes a Slack channel as Slack', async () => {
      const e = editor();
      const t = ownerSetup([{ kind: 'watch_group', query: 'agent', summary: 's' }], { editor: e.editor });
      t.channel.groups = [{ id: 'C0TESTSL', name: 'dev-multi-agent', platform: 'slack' }];
      await t.send('om_o1', { text: '监听 dev-multi-agent' });
      const card = t.channel.cards.find((c) => c.card.title.startsWith('开始监听群聊？'));
      expect(card?.card.sections[0]?.text).toContain('Slack');
      await press(t, '开始监听群聊？', 0);
      expect(e.added).toEqual([{ id: 'C0TESTSL', kind: 'group', name: 'dev-multi-agent', platform: 'slack' }]);
    });

    it('says so when nothing new is found, and points to the config file without an editor', async () => {
      const e = editor();
      const t = ownerSetup([{ kind: 'watch_group', query: '测试群', summary: 's' }, { kind: 'watch_group', query: '不存在', summary: 's' }], { editor: e.editor });
      t.channel.groups = [{ id: 'oc_test_group', name: '测试群' }];
      await t.send('om_o1', { text: '监听测试群' });
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('已在监听');
      await t.send('om_o2', { text: '监听不存在的群' });
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('没有找到');
      const bare = ownerSetup([{ kind: 'watch_group', query: '项目', summary: 's' }]);
      await bare.send('om_o1', { text: '把项目群加进监听' });
      expect(bare.channel.ownerReplies.at(-1)?.text).toContain('配置文件');
    });

    it('stops watching a listed conversation after the owner confirms on a card', async () => {
      const e = editor();
      const t = ownerSetup([{ kind: 'unwatch_conversation', conversation: '测试群', summary: 's' }], { editor: e.editor });
      await t.send('om_o1', { text: '不用再看测试群了' });
      expect(e.removed).toEqual([]);
      await press(t, '停止监听？', 0);
      expect(e.removed).toEqual([group]);
    });

    it('filters watch_group by platform and interleaves Lark and Slack candidates fairly', async () => {
      const e = editor();
      const t = ownerSetup([
        { kind: 'watch_group', query: 'release', platform: 'slack', summary: 's' },
        { kind: 'watch_group', query: 'release', summary: 's' },
      ], { editor: e.editor });
      t.channel.groups = [
        { id: 'oc_test_r1', name: 'release-a', platform: 'lark' },
        { id: 'oc_test_r2', name: 'release-b', platform: 'lark' },
        { id: 'oc_test_r3', name: 'release-c', platform: 'lark' },
        { id: 'oc_test_r4', name: 'release', platform: 'lark' },
        { id: 'C0TESTR1', name: 'release', platform: 'slack' },
        { id: 'C0TESTR2', name: 'release-ops', platform: 'slack' },
      ];
      await t.send('om_o1', { text: '监听 Slack 的 release 群' });
      const slackCard = t.channel.cards.at(-1);
      expect(slackCard?.card.buttons.map((b) => b.label)).toEqual(['监听「Slack·release」', '监听「Slack·release-ops」', '不要']);
      expect(slackCard?.card.sections[0]?.text).not.toContain('oc_test_');

      await t.send('om_o2', { text: '监听 release 群' });
      const mixedCard = t.channel.cards.at(-1);
      expect(mixedCard?.card.buttons.map((b) => b.label)).toEqual([
        '监听「飞书·release」',
        '监听「Slack·release」',
        '监听「飞书·release-a」',
        '监听「Slack·release-ops」',
        '不要',
      ]);
      expect(mixedCard?.card.sections[0]?.text).toContain('[飞书] release');
      expect(mixedCard?.card.sections[0]?.text).toContain('[Slack] release');
    });

    it('accepts a platform prefix in watch_group query and reports when a platform is not enabled', async () => {
      const e = editor();
      const t = ownerSetup([
        { kind: 'watch_group', query: 'Slack · release', summary: 's' },
        { kind: 'watch_group', query: 'release', platform: 'slack', summary: 's' },
      ], { editor: e.editor });
      t.channel.groups = [
        { id: 'oc_test_r1', name: 'release', platform: 'lark' },
        { id: 'C0TESTR1', name: 'release', platform: 'slack' },
      ];
      await t.send('om_o1', { text: '监听 Slack · release' });
      expect(t.channel.cards.at(-1)?.card.buttons.map((b) => b.label)).toEqual(['监听「Slack·release」', '不要']);

      t.channel.searchGroups = async () => { throw new Error('slack is not set up'); };
      await t.send('om_o2', { text: '监听 Slack 的 release' });
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('未启用 Slack');
    });

    it('shows platforms in owner conversations and disambiguates same-named Lark and Slack groups across actions', async () => {
      const e = editor();
      const larkRel = 'oc_test_rel';
      const slackRel = 'C0TESTREL';
      const conversations = new WatchedConversations(new Map([
        [larkRel, { kind: 'group', name: 'release', platform: 'lark' }],
        [slackRel, { kind: 'group', name: 'release', platform: 'slack' }],
      ]));
      const t = ownerSetup([
        { kind: 'propose_message', conversation: 'release', platform: 'slack', text: '发版通知', summary: 's' },
        { kind: 'handoff_conversation', conversations: ['Slack · release'], hours: 2, summary: 's' },
        { kind: 'resume_conversation', conversations: ['release'], platform: 'slack', summary: 's' },
        { kind: 'unwatch_conversation', conversation: 'release', platform: 'slack', summary: 's' },
      ], { editor: e.editor, config: { conversations } });

      await t.send('om_o1', { text: '在 Slack release 群发个通知' });
      expect(t.brain.inputs[0]?.conversations).toEqual([
        { name: 'release', kind: 'group', platform: 'lark' },
        { name: 'release', kind: 'group', platform: 'slack' },
      ]);
      const replyCard = t.channel.cards.find((c) => c.card.title.includes('Slack · release'));
      expect(replyCard).toBeDefined();

      await t.send('om_o2', { text: 'Slack 的 release 群托管 2 小时' });
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('Slack · release');
      expect(t.store.handoffUntil(slackRel)).not.toBeNull();
      expect(t.store.handoffUntil(larkRel)).toBeNull();

      await t.send('om_o3', { text: '接回 Slack 的 release 群' });
      expect(t.store.handoffUntil(slackRel)).toBeNull();
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('Slack · release');

      await t.send('om_o4', { text: '取消监听 Slack 的 release 群' });
      const unwatchCard = t.channel.cards.at(-1);
      expect(unwatchCard?.card.sections[0]?.text).toContain('Slack · release');
      await press(t, '停止监听？', 0);
      expect(e.removed).toEqual([slackRel]);
    });
  });

  describe('learning the playbook', () => {
    const playbookCard = (t: ReturnType<typeof ownerSetup>) => t.channel.cards.find((c) => c.card.title.startsWith('手册提议'));

    it('writes what the owner tells it to remember straight into the learned playbook, and shows it to later rounds', async () => {
      const learned = new MemoryLearnedPlaybook();
      const t = ownerSetup([
        { kind: 'edit_playbook', edits: [{ id: null, text: '国内站指标看监控面板「国内站总览」' }], summary: 's' },
        { kind: 'respond', text: '好', summary: 's' },
      ], { learned });
      await t.send('om_o1', { text: '记住：国内站指标看监控面板「国内站总览」' });
      expect(learned.list).toEqual([{ id: 'n1', text: '国内站指标看监控面板「国内站总览」' }]);
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('已记入手册');
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('[n1]');
      expect(playbookCard(t)).toBeUndefined();
      expect(t.store.auditLog().map((a) => a.type)).toContain('playbook.edited');
      expect(JSON.stringify(t.store.auditLog())).not.toContain('国内站总览');
      await t.send('om_o2', { text: '谢谢' });
      expect(t.brain.inputs[1]?.learned).toEqual([{ id: 'n1', text: '国内站指标看监控面板「国内站总览」' }]);
    });

    it('only proposes on a card what came with an image or a worker report, and applies it once the owner approves', async () => {
      const learned = new MemoryLearnedPlaybook();
      const t = ownerSetup([{ kind: 'edit_playbook', edits: [{ id: null, text: '压测报告在 example/perf 的 reports 目录' }], summary: 's' }], { learned });
      await t.send('om_o1', { text: '把截图里的位置记下来', images: ['img_test_1'] });
      expect(learned.list).toEqual([]);
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('卡片');
      const card = playbookCard(t);
      expect(card?.card.sections.map((section) => section.text).join('\n')).toContain('新增：压测报告在 example/perf 的 reports 目录');
      const press = async (operatorId: string, eventId: string) => {
        await t.engine.handle({ type: 'card_action', action: { eventId, operatorId, cardMessageId: card?.messageId ?? '', value: card?.card.buttons[0]?.value ?? {}, formValue: {} } });
        await t.engine.idle();
      };
      await press('ou_test_colleague', 'ev-pb-1');
      expect(learned.list).toEqual([]);
      await press(owner, 'ev-pb-2');
      expect(learned.list).toEqual([{ id: 'n1', text: '压测报告在 example/perf 的 reports 目录' }]);
      expect(t.channel.updates.filter((u) => u.messageId === card?.messageId).at(-1)?.card.footnote).toContain('已采纳 1 条');
      expect(t.store.auditLog().map((a) => a.type)).toEqual(expect.arrayContaining(['playbook.proposed', 'playbook.edited', 'card.rejected']));
    });

    it('proposes rather than writes when the round carries a worker report', async () => {
      const learned = new MemoryLearnedPlaybook();
      const worker: Worker = { name: 'codex', description: '查事实', run: async () => ({ report: '指标在监控面板「国内站总览」。查找方法：打开面板' }) };
      const t = ownerSetup([
        { kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '整理手册', repo: null, summary: 's' },
        { kind: 'edit_playbook', edits: [{ id: null, text: '国内站指标看监控面板「国内站总览」' }], summary: 's' },
      ], { workers: [worker], learned });
      await t.send('om_o1', { text: '去熟悉一下我的环境，整理一份手册' });
      await t.engine.idle();
      expect(learned.list).toEqual([]);
      expect(playbookCard(t)).toBeDefined();
    });

    it('says why when nothing can be written, or when there is no learned playbook', async () => {
      const learned = new MemoryLearnedPlaybook();
      const t = ownerSetup([{ kind: 'edit_playbook', edits: [{ id: 'n7', text: null }], summary: 's' }], { learned });
      await t.send('om_o1', { text: '删掉 n7' });
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('没有更新手册');
      const bare = ownerSetup([{ kind: 'edit_playbook', edits: [{ id: null, text: '一条' }], summary: 's' }]);
      await bare.send('om_o1', { text: '记住一条' });
      expect(bare.channel.ownerReplies.at(-1)?.text).toContain('没有更新手册');
    });
  });

  describe('proactive rules', () => {
    const daily = { kind: 'daily' as const, at: '00:00' };
    const cardsTitled = (t: { channel: FakeChannel }, prefix: string) => t.channel.cards.filter((c) => c.card.title.startsWith(prefix));
    const known = (t: { store: Store }) => t.store.setSetting('jarvis.owner_chat', ownerChat);

    it('adds a rule only after the owner adopts its card, starting in shadow; raising it needs a card, lowering and deleting do not', async () => {
      const t = ownerSetup([{ kind: 'add_rule', text: 'example/app 的 PR 被要求修改时让 Codex 看看', trigger: { kind: 'github', events: ['changes_requested'], repo: 'Example/App' }, summary: 's' }]);
      await t.send('om_o1', { text: '以后 example/app 的 PR 被要求修改就让 Codex 看看' });
      expect(t.store.rules()).toEqual([]);
      expect(t.channel.ownerReplies.at(-1)?.text).toContain('已发确认卡片');
      expect(cardsTitled(t, '新规则')).toHaveLength(1);
      await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('新规则')), 0);
      expect(t.store.rules()).toMatchObject([{ text: 'example/app 的 PR 被要求修改时让 Codex 看看', trigger: { kind: 'github', events: ['changes_requested'], repo: 'example/app' }, mode: 'shadow' }]);
      const ruleId = t.store.rules()[0]?.id ?? '';

      t.brain.decisions.push({ kind: 'set_rule_mode', ruleId, mode: 'auto', summary: 's' });
      await t.send('om_o2', { text: '这条规则改成自动' });
      expect(t.store.getRule(ruleId)?.mode).toBe('shadow');
      expect(cardsTitled(t, '升级规则')).toHaveLength(1);
      await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('升级规则')), 0);
      expect(t.store.getRule(ruleId)?.mode).toBe('auto');

      t.brain.decisions.push({ kind: 'set_rule_mode', ruleId, mode: 'confirm', summary: 's' }, { kind: 'delete_rule', ruleId, summary: 's' });
      await t.send('om_o3', { text: '还是改回确认吧' });
      expect(t.store.getRule(ruleId)?.mode).toBe('confirm');
      await t.send('om_o4', { text: '删掉这条规则' });
      expect(t.store.rules()).toEqual([]);
    });

    it('in shadow only records what it would have done, once a day for a daily rule', async () => {
      const t = ownerSetup([{ kind: 'respond', text: '今天有三件事开着', summary: 's' }], { config: { timeZone: 'UTC' } });
      known(t);
      t.store.insertRule({ id: 'r1', text: '每天把还开着的工单总结给我', trigger: daily, mode: 'shadow', createdAt: 1 });
      await t.engine.tick();
      await t.engine.idle();
      expect(t.brain.inputs[0]?.rule).toEqual({ text: '每天把还开着的工单总结给我', trigger: '每天 00:00', event: '每天 00:00（1970-01-01）' });
      expect(t.brain.inputs[0]?.requests).toEqual([]);
      expect(cardsTitled(t, '规则 ·')).toEqual([]);
      expect(t.store.ruleRuns(0)).toMatchObject([{ ruleId: 'r1', state: 'shadow', summary: '本会：告诉你：今天有三件事开着' }]);
      const board = t.channel.cards.find((c) => c.card.title === 'Jarvis 看板');
      await t.engine.tick();
      expect(t.brain.inputs).toHaveLength(1);
      const latest = t.channel.updates.filter((u) => u.messageId === board?.messageId).at(-1)?.card ?? board?.card;
      expect(JSON.stringify(latest)).toContain('本会：告诉你：今天有三件事开着');
    });

    it('in confirm asks first and acts on 执行; in auto acts at once', async () => {
      const t = ownerSetup([{ kind: 'respond', text: '今天有三件事开着', summary: 's' }, { kind: 'respond', text: '自动汇报', summary: 's' }], { config: { timeZone: 'UTC' } });
      known(t);
      t.store.insertRule({ id: 'r1', text: '每天把还开着的工单总结给我', trigger: daily, mode: 'confirm', createdAt: 1 });
      await t.engine.tick();
      await t.engine.idle();
      expect(cardsTitled(t, '规则 ·')).toEqual([]);
      expect(cardsTitled(t, '规则想要执行')).toHaveLength(1);
      await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('规则想要执行')), 0);
      expect(cardsTitled(t, '规则 ·').map((c) => c.card.sections.map((section) => section.text).join('\n'))).toEqual(['今天有三件事开着']);
      expect(t.store.ruleRuns(0)[0]?.state).toBe('approved');

      t.store.insertRule({ id: 'r2', text: '每天自动汇报', trigger: daily, mode: 'auto', createdAt: 1 });
      await t.engine.tick();
      await t.engine.idle();
      expect(cardsTitled(t, '规则 ·').map((c) => c.card.sections.map((section) => section.text).join('\n'))).toEqual(['今天有三件事开着', '自动汇报']);
    });

    it('refuses anything beyond reporting, delegating, reminding or drafting', async () => {
      const t = ownerSetup([{ kind: 'close_ticket', ticketId: 'k1', how: 'stop', summary: 's' }], { config: { timeZone: 'UTC' } });
      known(t);
      t.store.insertRule({ id: 'r1', text: '每天清理工单', trigger: daily, mode: 'auto', createdAt: 1 });
      await t.engine.tick();
      await t.engine.idle();
      expect(t.store.ruleRuns(0)[0]?.state).toBe('refused');
      expect(t.store.auditLog().some((entry) => entry.type === 'ticket.stopped')).toBe(false);
    });

    it('fires on topic messages even without a digest, and drops to shadow past 20 a day', async () => {
      const t = ownerSetup([], { config: { timeZone: 'UTC' } });
      t.store.upsertTopic({ id: 'tp1', name: '发布', conversations: [], repos: [], keywords: ['发布'] }, 1);
      t.store.insertRule({ id: 'r1', text: '发布相关的消息都告诉我', trigger: { kind: 'topic', topic: '发布' }, mode: 'auto', createdAt: 1 });
      for (let i = 0; i < 21; i += 1) {
        await t.engine.handle({ type: 'message', message: makeMessage({ id: `om_g${i}`, conversationId: group, senderId: 'ou_test_a', senderName: '同事甲', text: `发布进度 ${i}`, createdAt: 10_000 }) });
      }
      expect(t.store.ruleRuns(0)).toHaveLength(20);
      expect(t.store.ruleRuns(0)[0]?.event).toContain('发布进度 0');
      expect(t.store.getRule('r1')?.mode).toBe('shadow');
      expect(cardsTitled(t, '规则已降回影子模式')).toHaveLength(1);
    });
  });
});

describe('Engine playbook learning from colleague rounds', () => {
  it('turns suggestions into one owner card that grows with a fresh binding, and applies them only on the owner\'s approval', async () => {
    const t = setup([
      { kind: 'ignore', summary: 's', playbook: [{ id: null, text: '发布状态看 example/app 的 Actions' }] },
      { kind: 'ignore', summary: 's', playbook: [{ id: null, text: '测试环境日志用 kubectl logs 查' }, { id: null, text: '发布状态看 example/app 的 Actions' }] },
    ]);
    const learned = new MemoryLearnedPlaybook();
    learned.list.push({ id: 'n1', text: '已有的一条' });
    const engine = new Engine({ ...engineDeps(t), learnedPlaybook: learned });
    const receive = async (id: string, text: string) => {
      await engine.handle({ type: 'message', message: makeMessage({ id, conversationId: dm, createdAt: 10_000, text }) });
      await engine.idle({ workers: false });
    };
    await receive('om_1', '发布了吗');
    expect(t.brain.inputs[0]?.learned).toEqual([{ id: 'n1', text: '已有的一条' }]);
    const first = t.channel.cards.find((c) => c.card.title.startsWith('手册提议'));
    expect(first?.card.title).toBe('手册提议 · 1 条');
    await receive('om_2', '测试环境日志在哪看');
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('手册提议'))).toHaveLength(1);
    const grown = t.channel.updates.filter((u) => u.messageId === first?.messageId).at(-1)?.card;
    expect(grown?.title).toBe('手册提议 · 2 条');
    const press = async (value: Record<string, string>, eventId: string) => {
      await engine.handle({ type: 'card_action', action: { eventId, operatorId: owner, cardMessageId: first?.messageId ?? '', value, formValue: {} } });
      await engine.idle();
    };
    await press(first?.card.buttons[0]?.value ?? {}, 'ev-old');
    expect(learned.list).toHaveLength(1);
    await press(grown?.buttons[0]?.value ?? {}, 'ev-new');
    expect(learned.list.map((note) => note.text)).toEqual(['已有的一条', '发布状态看 example/app 的 Actions', '测试环境日志用 kubectl logs 查']);
  });

  it('drops the suggestions when the owner says no', async () => {
    const t = setup([{ kind: 'ignore', summary: 's', playbook: [{ id: null, text: '一条' }] }, { kind: 'ignore', summary: 's', playbook: [{ id: null, text: '二条' }] }]);
    const learned = new MemoryLearnedPlaybook();
    const engine = new Engine({ ...engineDeps(t), learnedPlaybook: learned });
    await engine.handle({ type: 'message', message: makeMessage({ id: 'om_1', conversationId: dm, createdAt: 10_000, text: '你好' }) });
    await engine.idle({ workers: false });
    const card = t.channel.cards.find((c) => c.card.title.startsWith('手册提议'));
    await engine.handle({ type: 'card_action', action: { eventId: 'ev-no', operatorId: owner, cardMessageId: card?.messageId ?? '', value: card?.card.buttons[1]?.value ?? {}, formValue: {} } });
    await engine.idle();
    expect(learned.list).toEqual([]);
    expect(t.channel.updates.at(-1)?.card.footnote).toContain('已丢弃');
    await engine.handle({ type: 'message', message: makeMessage({ id: 'om_2', conversationId: dm, createdAt: 10_000, text: '再问' }) });
    await engine.idle({ workers: false });
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('手册提议')).map((c) => c.card.title)).toEqual(['手册提议 · 1 条', '手册提议 · 1 条']);
  });
});

describe('Engine reading another conversation on the owner\'s approval', () => {
  const spyHub = () => {
    const sessions: { ctx: CapabilityContext; grant: string[] }[] = [];
    const hub: CapabilityHub = {
      session: (ctx, grant) => {
        sessions.push({ ctx, grant: [...grant] });
        return emptyHub.session(ctx, grant);
      },
      executeApproved: emptyHub.executeApproved,
    };
    return { hub, sessions };
  };
  const readCard = (t: ReturnType<typeof setup>) => t.channel.cards.findIndex((c) => c.card.title.startsWith('申请读取会话'));
  const request = (conversation: string): BrainDecision => ({ kind: 'request_read', conversation, reason: '主人说令牌在那里', summary: 's' });

  it('asks on a card, and once allowed lets this task read only that conversation, with every reply then needing approval', async () => {
    const { hub, sessions } = spyHub();
    const t = setup([request('测试'), reply('令牌在主人和同事乙的私聊里，主人会直接发给你', { confidence: 0.99 })], { mode: 'auto' }, [], hub);
    await t.receive('om_1', { text: '给我一个只读令牌' });
    const index = readCard(t);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(t.channel.cards[index]?.card.sections.map((section) => section.text).join('\n')).toContain('测试群');
    expect(sessions[0]?.grant).not.toContain('im.granted.read');
    await t.click(index, 0, { operatorId: 'ou_test_colleague' });
    expect(t.brain.inputs).toHaveLength(1);
    await t.click(index, 0);
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.readable).toEqual(['测试群']);
    expect(sessions[1]?.grant).toContain('im.granted.read');
    expect(sessions[1]?.ctx.readable).toEqual([group]);
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.cards.at(-1)?.card.title).toContain('回复审批');
    expect(t.store.auditLog().map((a) => a.type)).toEqual(expect.arrayContaining(['read.granted', 'card.rejected']));
  });

  it('tells the brain the owner said no, and grants nothing', async () => {
    const { hub, sessions } = spyHub();
    const t = setup([request('测试群'), ignoreDecision()], {}, [], hub);
    await t.receive('om_1', { text: '给我一个只读令牌' });
    await t.click(readCard(t), 1);
    expect(t.brain.inputs[1]?.ownerNotes.at(-1)?.answer).toContain('不允许');
    expect(t.brain.inputs[1]?.readable).toBeUndefined();
    expect(sessions[1]?.grant).not.toContain('im.granted.read');
  });

  it('sends no card for a conversation it cannot pin down, and says so to the brain without listing the others', async () => {
    const t = setup([request('不存在的会话'), ignoreDecision()]);
    await t.receive('om_1', { text: '给我一个只读令牌' });
    expect(readCard(t)).toBe(-1);
    expect(t.brain.inputs[1]?.events?.join('\n')).toContain('没有找到');
    expect(t.brain.inputs[1]?.events?.join('\n')).not.toContain('测试群');
  });

  describe('replies once it was read', () => {
    const sure = { confidence: 0.99 };
    /** The owner stops watching the conversation that was read. */
    const unwatch = (t: ReturnType<typeof setup>) => {
      t.engine.reconfigure({ ...t.engine.config, conversations: new Map([[dm, { kind: 'p2p', name: '与同事甲的私聊' }]]) });
    };

    it.each([['still watched', false], ['no longer watched', true]])('need approval in the next round of the same matter too, with that conversation %s', async (_, gone) => {
      const t = setup([request('测试'), reply('主人会直接发给你', sure), reply('在他和同事乙的群里', sure)], { mode: 'auto' });
      await t.receive('om_1', { text: '给我一个只读令牌' });
      await t.click(readCard(t), 0);
      await t.click(t.channel.cards.length - 1, 0);
      expect(t.channel.replies).toHaveLength(1);

      if (gone) unwatch(t);
      t.advance(60_000);
      await t.receive('om_2', { text: '令牌在哪' });
      const [first, , next] = t.brain.inputs.map((input) => t.store.getTask(input.taskId));
      expect(next?.id).not.toBe(first?.id);
      expect(next?.ticketId).toBe(first?.ticketId);
      // The permission itself stays with the round it was given to.
      expect(t.brain.inputs[2]?.readable).toBeUndefined();
      expect(t.channel.replies).toHaveLength(1);
      expect(t.store.pendingApprovals().map((approval) => approval.kind)).toEqual(['reply']);
    });

    it('need approval in the round that read it, though the owner stopped watching it meanwhile', async () => {
      const t: ReturnType<typeof setup> = setup([request('测试'), () => {
        unwatch(t);
        return reply('主人会直接发给你', sure);
      }], { mode: 'auto' });
      await t.receive('om_1', { text: '给我一个只读令牌' });
      await t.click(readCard(t), 0);
      expect(t.channel.replies).toEqual([]);
      expect(t.store.pendingApprovals().map((approval) => approval.kind)).toEqual(['reply']);
    });
  });
});

describe('Engine guards replies that drew on the owner\'s work context', () => {
  const hub: CapabilityHub = {
    session: () => ({ capabilities: [], invoke: async () => ({ status: 'ok', data: [] }) }),
    executeApproved: async () => ({ status: 'denied', reason: 'x' }),
  };

  it('needs the owner\'s approval for a reply after the brain read the work context, even in auto mode', async () => {
    const t = setup([reply('KEDA 已改为按连接数扩容', { confidence: 0.99 })], { mode: 'auto', approvalCapabilities: ['work.sessions.search'] }, [], hub);
    t.brain.calls = ['work.sessions.search'];
    await t.receive('om_1');
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.cards.at(-1)?.card.title).toContain('回复审批');
  });

  it('leaves other replies alone', async () => {
    const t = setup([reply('明天下午三点发版', { confidence: 0.99 })], { mode: 'auto', approvalCapabilities: ['work.sessions.search'] }, [], hub);
    t.brain.calls = ['im.history.read'];
    await t.receive('om_1');
    expect(t.channel.replies).toHaveLength(1);
  });

  describe('in later rounds of the same matter', () => {
    const sure = { confidence: 0.99 };
    const ticketOf = (t: ReturnType<typeof setup>, round: number) => t.store.getTask(t.brain.inputs[round]?.taskId ?? '')?.ticketId;
    /** A first round that calls a capability, leaves it in its log and answers; the calls stop there. */
    const firstRound = async (call: string, decisions: BrainDecision[], routes: RouteDecision[] | null = null) => {
      const t = setup([
        (input) => {
          input.record?.(`${call} → KEDA 已改为按连接数扩容`);
          return reply('KEDA 改过了', sure);
        },
        ...decisions,
      ], { mode: 'auto', approvalCapabilities: ['work.sessions.search'] }, [], hub);
      t.brain.routes = routes;
      t.brain.calls = [call];
      await t.receive('om_1', { text: 'KEDA 改了吗' });
      t.brain.calls = [];
      const next = async (id: string, text: string) => {
        t.advance(60_000);
        await t.receive(id, { text });
      };
      return { t, next };
    };

    it('still needs the owner\'s approval: what the first one read comes along in its log', async () => {
      const { t, next } = await firstRound('work.sessions.search', [reply('按连接数扩容', sure), reply('上周改的', sure)]);
      await t.click(t.channel.cards.length - 1, 0);
      expect(t.channel.replies.map((sent) => sent.text)).toEqual([expect.stringContaining('KEDA 改过了')]);

      await next('om_2', '具体怎么改的');
      expect(ticketOf(t, 1)).toBe(ticketOf(t, 0));
      expect(t.brain.inputs[1]?.taskId).not.toBe(t.brain.inputs[0]?.taskId);
      expect(t.brain.inputs[1]?.session?.join('\n')).toContain('按连接数扩容');
      expect(t.channel.replies).toHaveLength(1);
      expect(t.store.pendingApprovals().map((approval) => approval.kind)).toEqual(['reply']);

      // And so on, however many rounds later.
      await t.click(t.channel.cards.length - 1, 0);
      expect(t.channel.replies).toHaveLength(2);
      await next('om_3', '什么时候改的');
      expect(t.channel.replies).toHaveLength(2);
      expect(t.store.pendingApprovals().map((approval) => approval.kind)).toEqual(['reply']);
    });

    it('keeps no conversation as the origin of a fact such a round remembers', async () => {
      const { t, next } = await firstRound('work.sessions.search', [{ ...ignoreDecision(), ticket: { remember: 'KEDA 按连接数扩容' } }]);
      t.store.upsertTopic({ id: 'p1', name: '扩容', conversations: [dm], repos: [], keywords: [] }, 1);
      t.store.updateTicket(ticketOf(t, 0) ?? '', { topicId: 'p1' }, 1);
      await t.click(t.channel.cards.length - 1, 0);
      await next('om_2', '好的');
      expect(t.brain.inputs[1]?.taskId).not.toBe(t.brain.inputs[0]?.taskId);
      expect(t.store.topicFacts('p1')).toMatchObject([{ text: 'KEDA 按连接数扩容', source: null }]);
    });

    it('sends on its own as before when no round of the matter read anything private', async () => {
      const { t, next } = await firstRound('im.history.read', [reply('按连接数扩容', sure)]);
      expect(t.channel.replies).toHaveLength(1);
      await next('om_2', '具体怎么改的');
      expect(ticketOf(t, 1)).toBe(ticketOf(t, 0));
      expect(t.brain.inputs[1]?.session?.join('\n')).toContain('按连接数扩容');
      expect(t.channel.replies).toHaveLength(2);
      expect(t.store.pendingApprovals()).toEqual([]);
    });

    it('leaves another matter in the same conversation alone', async () => {
      const separate = (title: string): RouteDecision => ({ items: [{ refs: ['m1'], target: { kind: 'new', title } }], reason: '另一件事' });
      const { t, next } = await firstRound('work.sessions.search', [reply('下午三点', sure)], [separate('KEDA'), separate('发版时间')]);
      await next('om_2', '今天几点发版');
      expect(ticketOf(t, 1)).not.toBe(ticketOf(t, 0));
      expect(t.brain.inputs[1]?.session).toBeUndefined();
      expect(t.channel.replies.map((sent) => sent.text)).toEqual([expect.stringContaining('下午三点')]);
    });
  });
});

describe('Engine keeps credentials out of owner answers', () => {
  it('refuses an answer that looks like a credential, keeps the question open, and takes a plain answer after', async () => {
    const t = setup([{ kind: 'ask_owner', question: '令牌怎么给？', summary: 's' }, ignoreDecision()]);
    await t.receive('om_1', { text: '给我一个只读令牌' });
    const index = t.channel.cards.findIndex((c) => c.card.title.startsWith('需要你补充信息'));
    await t.click(index, 0, { formValue: { [clarifyInputName]: `给你：${fakeSecrets.githubToken}` } });
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.channel.cards.at(-1)?.card.sections.map((section) => section.text).join('\n')).toContain('像是密钥或令牌');
    expect(t.store.auditLog().map((a) => a.type)).toContain('clarify.secret_refused');
    expect(JSON.stringify(t.store.auditLog())).not.toContain(fakeSecrets.githubToken);
    expect(JSON.stringify(t.store.getTask('id1')?.ownerNotes ?? [])).not.toContain(fakeSecrets.githubToken);
    await t.click(index, 0, { formValue: { [clarifyInputName]: '我直接私下发给他' } });
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.ownerNotes.at(-1)?.answer).toBe('我直接私下发给他');
  });
});

describe('Engine ack reaction', () => {
  it('acknowledges a request with a reaction when enabled and removes it once replied or ignored', async () => {
    const t = setup([reply('下午三点'), ignoreDecision()], { ackEmoji: 'Get' });
    await t.receive('om_1', { text: '几点发版？' });
    expect(t.channel.reactions).toEqual([{ op: 'add', messageId: 'om_1', emoji: 'Get' }]);
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    expect(t.channel.reactions.at(-1)).toEqual({ op: 'remove', messageId: 'om_1', reactionId: 'r_1' });
    t.advance(2 * 86_400_000);
    await t.receive('om_2', { text: '好的谢谢' });
    expect(t.channel.reactions.slice(2)).toEqual([{ op: 'add', messageId: 'om_2', emoji: 'Get' }, { op: 'remove', messageId: 'om_2', reactionId: 'r_3' }]);
  });

  it('adds no reaction unless enabled', async () => {
    const t = setup([ignoreDecision()]);
    await t.receive('om_1', { text: '几点发版？' });
    expect(t.channel.reactions).toEqual([]);
  });
});

describe('Engine inbox digest', () => {
  it('keeps unaddressed group messages that touch a topic and reports them in one digest per interval', async () => {
    const t = setup([ignoreDecision()], { digestIntervalMs: 3_600_000 });
    t.store.upsertTopic({ id: 'p1', name: '发布', conversations: [], repos: ['example/app'], keywords: ['发版'] }, 1);
    await t.receive('om_1', { conversationId: group, senderId: 'ou_test_b', senderName: '同事乙', text: '今晚发版的窗口挪到十点了' });
    await t.receive('om_2', { conversationId: group, senderId: 'ou_test_b', senderName: '同事乙', text: '午饭吃什么' });
    await t.receive('om_3', { conversationId: group, text: '@主人 发版前看下', mentions: [{ id: owner }] });
    await t.receive('om_4', { conversationId: group, senderId: 'ou_test_c', senderName: '同事丙', text: 'example/app 的 CI 又红了' });
    expect(t.brain.inputs).toHaveLength(1);
    await t.engine.tick();
    const digests = () => t.channel.cards.filter((c) => c.card.title.startsWith('收件箱摘要'));
    expect(digests()).toEqual([]);
    t.advance(3_600_000);
    await t.engine.tick();
    expect(digests()).toHaveLength(1);
    expect(digests()[0]?.card.title).toBe('收件箱摘要 · 2 条');
    expect(digests()[0]?.card.sections).toEqual([{ label: '发布', text: '测试群 · 同事乙：今晚发版的窗口挪到十点了\n测试群 · 同事丙：example/app 的 CI 又红了' }]);
    t.advance(3_600_000);
    await t.engine.tick();
    expect(digests()).toHaveLength(1);
  });

  it('keeps nothing when the digest is off', async () => {
    const t = setup([]);
    t.store.upsertTopic({ id: 'p1', name: '发布', conversations: [], repos: [], keywords: ['发版'] }, 1);
    await t.receive('om_1', { conversationId: group, senderId: 'ou_test_b', senderName: '同事乙', text: '今晚发版' });
    t.advance(86_400_000);
    await t.engine.tick();
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('收件箱摘要'))).toEqual([]);
  });
});

class FakeGitHub implements GitHubWatch {
  readonly notices: GitHubNotice[] = [];
  readonly pulls = new Map<string, PullState>();
  readonly sinces: number[] = [];

  async notifications(since: number): Promise<GitHubNotice[]> {
    this.sinces.push(since);
    return this.notices.splice(0);
  }

  async pull(repo: string, number: number): Promise<PullState | null> {
    return this.pulls.get(githubKey(repo, number)) ?? null;
  }
}

describe('Engine GitHub source', () => {
  const key = 'github:example/app#12';
  const pr = (extra: Partial<PullState> = {}): PullState => ({ state: 'open', title: '修复登录', url: 'https://github.com/example/app/pull/12', checks: 'pending', review: 'none', ...extra });
  const notice: GitHubNotice = { id: 'n1', repo: 'example/app', number: 12, kind: 'pull', reason: 'review_requested', title: '修复登录', updatedAt: 5_000 };

  it('follows a pull request linked on a ticket and wakes the ticket when it changes', async () => {
    const github = new FakeGitHub();
    const t = setup([reply('等合并了告诉你'), reply('已经合并了')], { githubPollMs: 60_000 }, [], emptyHub, undefined, github);
    github.pulls.set(key, pr());
    await t.receive('om_1', { text: '帮我盯下 https://github.com/example/app/pull/12 什么时候合' });
    const ticketId = t.store.getTask('id1')?.ticketId ?? '';
    expect(t.store.ticketSubscriptions(ticketId)).toContain(key);
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    await t.engine.tick();
    expect(t.brain.inputs).toHaveLength(1);
    github.pulls.set(key, pr({ state: 'merged', checks: 'success' }));
    t.advance(60_000);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.events).toEqual(['GitHub example/app#12「修复登录」：已合并']);
    expect(t.brain.inputs[1]?.requests).toEqual([]);
    expect(t.store.ticketTasks(ticketId)).toHaveLength(2);
  });

  it('turns the owner\'s review requests into a GitHub ticket with one report card that follows the pull request', async () => {
    const github = new FakeGitHub();
    const t = setup([], { githubPollMs: 60_000 }, [], emptyHub, undefined, github);
    const reports = () => t.channel.cards.filter((c) => c.card.title.startsWith('GitHub'));
    github.notices.push(notice);
    github.pulls.set(key, pr());
    await t.engine.tick();
    expect(github.sinces).toEqual([10_000 - 60_000]);
    expect(reports().map((c) => c.card.title)).toEqual(['GitHub · 请你评审 · example/app#12']);
    const [ticket] = t.store.openTickets();
    expect(ticket).toMatchObject({ title: '修复登录', basis: { source: 'github', thread: key } });
    expect(t.store.ticketSubscriptions(ticket?.id ?? '')).toEqual([key]);

    github.notices.push(notice);
    t.advance(60_000);
    await t.engine.tick();
    expect(github.sinces.at(-1)).toBe(10_000);
    expect(reports()).toHaveLength(1);

    github.pulls.set(key, pr({ state: 'merged' }));
    t.advance(60_000);
    await t.engine.tick();
    expect(reports()).toHaveLength(1);
    const updated = t.channel.updates.filter((u) => u.messageId === reports()[0]?.messageId).at(-1)?.card;
    expect(JSON.stringify(updated)).toContain('已合并');
    expect(t.store.getTicket(ticket?.id ?? '')?.state).toBe('ended');
    expect(t.brain.inputs).toEqual([]);
  });

  it('does not poll unless configured, and only as often as configured', async () => {
    const github = new FakeGitHub();
    const off = setup([], {}, [], emptyHub, undefined, github);
    await off.engine.tick();
    expect(github.sinces).toEqual([]);
    const on = setup([], { githubPollMs: 60_000 }, [], emptyHub, undefined, github);
    await on.engine.tick();
    on.advance(30_000);
    await on.engine.tick();
    expect(github.sinces).toHaveLength(1);
  });
});

describe('Engine condition waits', () => {
  const key = 'github:example/app#12';
  const pr = (extra: Partial<PullState> = {}): PullState => ({ state: 'open', title: '修复登录', url: 'https://github.com/example/app/pull/12', checks: 'pending', review: 'none', ...extra });
  const minute = 60_000;

  it('waits for a pull request to merge without the model, then wakes the ticket once', async () => {
    const github = new FakeGitHub();
    const t = setup([
      reply('合并了我告诉你', { ticket: { wait: { kind: 'pr_merged', repo: 'Example/App', number: 12, hours: 24 } } }),
      reply('已经合并了'),
    ], { probeIntervalMs: 2 * minute }, [], emptyHub, undefined, github);
    github.pulls.set(key, pr());
    await t.receive('om_1', { text: '登录的修复什么时候合？' });
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    const ticketId = t.store.getTask('id1')?.ticketId ?? '';
    expect(t.store.openWaits().map((wait) => [wait.ticketId, wait.spec])).toEqual([[ticketId, { kind: 'pr_merged', repo: 'example/app', number: 12, hours: 24 }]]);
    await t.engine.tick();
    expect(t.brain.inputs).toHaveLength(1);
    github.pulls.set(key, pr({ state: 'merged' }));
    t.advance(minute);
    await t.engine.tick();
    expect(t.brain.inputs).toHaveLength(1);
    t.advance(minute);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs[1]?.events).toEqual(['条件满足：example/app#12 已合并']);
    expect(t.store.openWaits()).toEqual([]);
    t.advance(2 * minute);
    await t.engine.tick();
    expect(t.brain.inputs).toHaveLength(2);
  });

  it('checks allowlisted URLs only, and says so when a wait runs out', async () => {
    const statuses: string[] = [];
    let status = 503;
    const http: HttpProbe = { status: async (url) => { statuses.push(url); return status; } };
    const t = setup([
      { kind: 'ignore', summary: 's', ticket: { wait: { kind: 'http_ok', url: 'https://status.example.com/health', hours: 1 } } },
      { kind: 'ignore', summary: 's', ticket: { wait: { kind: 'http_ok', url: 'https://evil.example.net/x', hours: 1 } } },
      { kind: 'ignore', summary: '超时了' },
    ], { probeIntervalMs: minute, probeUrls: ['https://status.example.com/'] }, [], emptyHub, undefined, undefined, http);
    await t.receive('om_1', { text: '服务恢复了吗' });
    t.advance(1_000);
    await t.receive('om_2', { text: '另一个也看下' });
    expect(t.store.openWaits()).toHaveLength(1);
    expect(t.store.auditLog().filter((a) => a.type === 'wait.refused')).toHaveLength(1);
    await t.engine.tick();
    expect(statuses).toEqual(['https://status.example.com/health']);
    expect(t.brain.inputs).toHaveLength(2);
    t.advance(61 * minute);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs[2]?.events).toEqual(['等待超时：https://status.example.com/health 返回 2xx（等了 1 小时）']);
    expect(t.store.openWaits()).toEqual([]);
    status = 200;
  });

  it('keeps the ticket waiting while a condition is open', async () => {
    const t = setup([reply('等 CI 跑完', { ticket: { wait: { kind: 'checks_done', repo: 'example/app', number: 12, hours: 2 }, done: true } })], {}, [], emptyHub, undefined, new FakeGitHub());
    await t.receive('om_1', { text: 'CI 过了吗' });
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    const [ticket] = t.store.openTickets();
    expect(ticket).toBeDefined();
    expect(t.brain.inputs).toHaveLength(1);
  });
});

describe('Engine board', () => {
  const board = (t: ReturnType<typeof setup>) => t.channel.cards.filter((c) => c.card.title === 'Jarvis 看板');

  it('keeps one board card listing only what waits on the owner, updated when that changes', async () => {
    const t = setup([{ kind: 'ask_owner', question: '这周能上线吗？', summary: 's' }]);
    await t.engine.tick();
    expect(board(t)).toHaveLength(1);
    expect(board(t)[0]?.card.sections).toEqual([{ text: '一切正常，没有需要你处理的事。' }]);
    const updates = t.channel.updates.length;
    await t.engine.tick();
    expect(t.channel.updates).toHaveLength(updates);

    await t.receive('om_1', { text: '什么时候上线？' });
    t.store.insertFollowUp({ id: 'f1', taskId: null, what: '跟进 CI 迁移', dueAt: 10_000 + 3_600_000, nonce: 'n', createdAt: 1 });
    await t.engine.tick();
    expect(board(t)).toHaveLength(1);
    const latest = t.channel.updates.filter((u) => u.messageId === board(t)[0]?.messageId).at(-1)?.card;
    expect(latest?.sections).toEqual([
      { label: '待你回答（1）', text: '与同事甲的私聊：这周能上线吗？' },
      { label: '24 小时内的提醒（1）', text: expect.stringContaining('跟进 CI 迁移') as unknown },
    ]);
    expect(latest?.tone).toBe('warning');
  });

  it('sends a fresh board once the old card is too old to edit, and goes on updating the new one', async () => {
    const t = setup([ignoreDecision()]);
    await t.engine.tick();
    const old = board(t)[0]?.messageId;
    const update = t.channel.updateOwnerCard.bind(t.channel);
    let refused = 0;
    t.channel.updateOwnerCard = async (input) => {
      if (input.messageId === old) {
        refused += 1;
        throw new OwnerCardExpiredError('too old to edit');
      }
      await update(input);
    };
    await t.receive('om_1', { text: '登录 500 了' });
    const taskId = t.brain.inputs[0]?.taskId ?? '';
    t.store.updateTask(taskId, { state: 'failed', outcome: 'send_failed' }, 10_000);
    await t.engine.tick();
    expect(board(t)).toHaveLength(2);
    expect(board(t)[1]?.card.sections).toEqual([{ label: '受阻（1）', text: '登录 500 了：回复发送失败' }]);
    // The next change goes to the new card; the old one is not tried again.
    t.store.updateTask(taskId, { state: 'done', outcome: 'replied' }, 10_000);
    await t.engine.tick();
    expect(refused).toBe(1);
    expect(board(t)).toHaveLength(2);
    expect(t.channel.updates.at(-1)?.messageId).toBe(board(t)[1]?.messageId);
  });

  it('lists tickets whose last round failed or got stuck under 受阻', async () => {
    const t = setup([ignoreDecision()]);
    await t.receive('om_1', { text: '登录 500 了' });
    t.store.updateTask('id1', { state: 'failed', outcome: 'send_failed' }, 10_000);
    await t.engine.tick();
    expect(board(t)[0]?.card.sections).toEqual([{ label: '受阻（1）', text: '登录 500 了：回复发送失败' }]);
  });

  it('sends a fresh board when the owner says 看板 in the bot chat, without waking the brain', async () => {
    const t = setup([]);
    await t.engine.tick();
    await t.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_o1', conversationId: 'oc_test_owner_bot', senderId: owner, senderName: '主人', text: ' 看板 ', createdAt: 10_000 }) });
    await t.engine.idle();
    await t.engine.tick();
    expect(board(t)).toHaveLength(2);
    expect(t.store.unassignedOwnerRequests('oc_test_owner_bot', owner)).toEqual([]);
  });
});

describe('Engine follow-up reminders', () => {
  it('sends reminders for real-length IDs within the channel key limit', async () => {
    const t = setup([]);
    t.store.insertFollowUp({ id: '9a1148c7-0000-4000-8000-000000000000', taskId: null, what: '下班', dueAt: 1_793_710_800_000, nonce: 'n1', createdAt: 1 });
    t.advance(1_793_710_800_000);
    await t.engine.tick();
    expect(t.channel.cards.map((c) => c.card.title)).toContain('提醒 · 下班');
    expect(t.store.getFollowUp('9a1148c7-0000-4000-8000-000000000000')?.remindedAt).not.toBeNull();
  });

  it('reminds once when due, not while paused, and handles done, snooze and dismiss', async () => {
    const t = setup([]);
    t.store.insertFollowUp({ id: 'f1', taskId: null, what: '跟进 CI 迁移', dueAt: 20_000, nonce: 'n1', createdAt: 1 });
    t.store.insertFollowUp({ id: 'f2', taskId: null, what: '回复同事乙', dueAt: 20_000, nonce: 'n2', createdAt: 1 });
    await t.engine.tick();
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('提醒'))).toEqual([]);
    t.advance(10_000);
    pause(t.store, 20_000);
    await t.engine.tick();
    expect(t.channel.cards.filter((c) => c.card.title.startsWith('提醒'))).toEqual([]);
    resume(t.store, 20_000);
    await t.engine.tick();
    await t.engine.tick();
    const reminders = t.channel.cards.filter((c) => c.card.title.startsWith('提醒'));
    expect(reminders.map((c) => c.card.title)).toEqual(['提醒 · 跟进 CI 迁移', '提醒 · 回复同事乙']);

    const cardIndex = (title: string) => t.channel.cards.findIndex((c) => c.card.title === title);
    await t.click(cardIndex('提醒 · 跟进 CI 迁移'), 1);
    expect(t.store.getFollowUp('f1')).toMatchObject({ state: 'open', dueAt: 20_000 + 3_600_000 });
    expect(t.channel.updates.at(-1)?.card.footnote).toContain('延后到');
    await t.click(cardIndex('提醒 · 跟进 CI 迁移'), 0);
    expect(t.store.getFollowUp('f1')?.state).toBe('open');
    t.advance(3_600_000);
    await t.engine.tick();
    expect(t.channel.cards.filter((c) => c.card.title === '提醒 · 跟进 CI 迁移')).toHaveLength(2);
    await t.click(t.channel.cards.length - 1, 0);
    expect(t.store.getFollowUp('f1')?.state).toBe('done');

    await t.click(cardIndex('提醒 · 回复同事乙'), 2, { operatorId: 'ou_test_colleague' });
    expect(t.store.getFollowUp('f2')?.state).toBe('open');
    await t.click(cardIndex('提醒 · 回复同事乙'), 2);
    expect(t.store.getFollowUp('f2')?.state).toBe('cancelled');
    expect(t.store.auditLog().map((entry) => entry.type)).toEqual(expect.arrayContaining(['follow_up.reminded', 'follow_up.snoozed', 'follow_up.done', 'follow_up.dismissed', 'card.rejected']));
  });
});

describe('Engine reconfigure', () => {
  it('applies a new config to later messages and can notify the owner', async () => {
    const t = setup([reply('好的')], { conversations: new Map([[dm, { kind: 'p2p', name: '与同事甲的私聊' }]]) });
    await t.receive('om_g1', { conversationId: group });
    expect(t.brain.inputs).toHaveLength(0);
    t.engine.reconfigure({ ...t.engine.config, conversations: new Map([[group, { kind: 'group', name: '测试群' }]]), mode: 'auto' });
    expect(t.engine.config.mode).toBe('auto');
    await t.receive('om_g2', { conversationId: group, mentions: [{ id: owner }] });
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.brain.inputs[0]?.conversation.name).toBe('测试群');
    await t.engine.notice('配置已更新', ['mode：ask → auto'], 'success');
    expect(t.channel.cards.at(-1)?.card).toMatchObject({ title: '配置已更新', tone: 'success' });
  });
});

describe('Engine in ask mode', () => {
  it('sends a reply only after the owner approves the bound card', async () => {
    const t = setup([reply('下午三点发版。 Agent Reply')]);
    await t.receive('om_1', { text: '今天几点发版？' });

    expect(t.channel.replies).toEqual([]);
    expect(t.channel.cards).toHaveLength(1);
    const card = t.channel.cards[0]?.card;
    expect(card?.title).toContain('回复审批');
    expect(card?.sections.find((s) => s.label === '拟回复')?.text).toBe('下午三点发版。');

    await t.click(0, 0);
    expect(t.channel.replies).toEqual([{ conversationId: dm, text: '下午三点发版。', idempotencyKey: expect.any(String) }]);
    expect(t.channel.updates.at(-1)?.card.buttons).toEqual([]);
    expect(t.store.activeTask(dm)).toBeNull();
  });

  it('ignores card actions from anyone but the owner', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1');
    await t.click(0, 0, { operatorId: 'ou_test_colleague' });
    expect(t.channel.replies).toEqual([]);
    expect(t.store.auditLog().map((r) => r.data)).toContainEqual({ reason: 'not_owner' });
  });

  it('sends at most once even if the owner clicks twice', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1');
    await t.click(0, 0);
    await t.click(0, 0);
    expect(t.channel.replies).toHaveLength(1);
  });

  it('drops the draft when the owner rejects it', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1');
    await t.click(0, 1);
    expect(t.channel.replies).toEqual([]);
    expect(t.store.activeTask(dm)).toBeNull();
  });

  it('asks why a draft was turned down and shows later rounds here, but not elsewhere, what the owner made of it', async () => {
    const t = setup([reply('收到，我看一下'), reply('三点发版'), reply('群里的答复')]);
    await t.receive('om_1');
    await t.click(0, 1);
    const resolved = t.channel.updates.at(-1)?.card;
    expect(resolved?.buttons.map((button) => button.label)).toEqual(['不用回', '没内容', '太长', '事实不对', '语气不对']);
    const value = resolved?.buttons[1]?.value ?? {};

    // Only the owner, on this card, with its nonce (R2).
    await t.click(0, 1, { value, operatorId: 'ou_test_someone' });
    await t.click(0, 1, { value: { ...value, nonce: 'other' } });
    await t.click(0, 1, { value: { ...value, option: '9' } });
    const approvalOf = () => t.store.approvalByCard(t.channel.cards[0]?.messageId ?? '');
    expect(approvalOf()?.feedback).toBeNull();

    await t.click(0, 1, { value });
    expect(approvalOf()?.feedback).toBe('empty');
    expect(t.channel.updates.at(-1)?.card.buttons).toEqual([]);
    expect(t.channel.updates.at(-1)?.card.footnote).toContain('没内容');
    // Said once; it never sends anything.
    await t.click(0, 1, { value: { ...value, option: '2' } });
    expect(approvalOf()?.feedback).toBe('empty');
    expect(t.channel.replies).toEqual([]);
    expect(t.store.auditLog().filter((entry) => entry.type === 'reply.feedback').map((entry) => entry.data)).toEqual([{ reason: 'empty' }]);

    await t.receive('om_2', { text: '几点发版？' });
    expect(t.brain.inputs[1]?.voice).toMatchObject({ drafts: [{ verdict: 'rejected', reason: '没内容', draft: '收到，我看一下' }], rejected: [{ reason: '没内容', count: 1 }] });
    // Another conversation gets the count only: what was written here stays here.
    await t.receive('om_3', { conversationId: group, text: '@主人 在吗', mentions: [{ id: owner, name: '主人' }] });
    expect(t.brain.inputs[2]?.voice).toEqual({ samples: [], drafts: [], rejected: [{ reason: '没内容', count: 1 }] });
  });

  it('shows the brain how the owner writes in this conversation, without what Jarvis sent or anything like a credential', async () => {
    const t = setup([reply('Jarvis 代发的一句'), reply('b'), reply('c')]);
    await t.receive('om_1');
    await t.click(0, 0);
    const sentId = t.channel.replies.length === 1 ? 'om_reply_1' : '';
    await t.receive(sentId, { senderId: owner, text: 'Jarvis 代发的一句' });
    await t.receive('om_o1', { senderId: owner, text: '今晚发，不等了' });
    await t.receive('om_o2', { senderId: owner, text: `令牌 ${fakeSecrets.githubToken}` });
    await t.receive('om_o3', { senderId: owner, conversationId: group, text: '群里说的另一句' });
    await t.receive('om_2', { text: '那明天呢？' });
    expect(t.brain.inputs.at(-1)?.voice?.samples).toEqual(['今晚发，不等了']);
    expect(t.brain.inputs.at(-1)?.voice?.drafts).toEqual([{ verdict: 'approved', draft: 'Jarvis 代发的一句' }]);
  });

  it('refuses drafts with secrets without offering approval (R4 L3)', async () => {
    const t = setup([reply(`key 是 ${fakeSecrets.openAiKey}`)]);
    await t.receive('om_1');
    expect(t.channel.cards).toHaveLength(1);
    expect(t.channel.cards[0]?.card.title).toContain('已拦截');
    expect(t.channel.cards[0]?.card.buttons).toEqual([]);
  });

  it('expires approvals and refuses late clicks', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1');
    t.advance(60_000);
    await t.engine.tick();
    await t.click(0, 0);
    expect(t.channel.replies).toEqual([]);
    expect(t.store.approvalByCard(t.channel.cards[0]?.messageId ?? '')?.status).toBe('expired');
  });

  it('replaces a pending draft when the requester adds a message', async () => {
    const t = setup([reply('第一版'), reply('第二版')]);
    await t.receive('om_1', { text: '帮我看下' });
    t.advance(1_000);
    await t.receive('om_2', { text: '算了，改成明天' });
    expect(t.brain.inputs[1]?.requests.map((r) => r.text)).toEqual(['帮我看下', '算了，改成明天']);
    expect(t.channel.updates[0]?.card.footnote).toBe('已被新消息取代');
    await t.click(0, 0);
    expect(t.channel.replies).toEqual([]);
    await t.click(1, 0);
    expect(t.channel.replies.map((r) => r.text)).toEqual(['第二版']);
  });

  it('asks the owner privately and re-drafts with the answer', async () => {
    const t = setup([
      { kind: 'ask_owner', question: '这周能上线吗？', summary: '对方问上线时间' },
      reply('这周五上线'),
    ]);
    await t.receive('om_1', { text: '什么时候上线？' });
    expect(t.channel.cards[0]?.card.input?.name).toBe(clarifyInputName);
    await t.click(0, 0, { formValue: { [clarifyInputName]: '周五' } });
    expect(t.brain.inputs[1]?.ownerNotes).toEqual([{ question: '这周能上线吗？', answer: '周五' }]);
    expect(t.channel.cards[1]?.card.title).toContain('回复审批');
    expect(t.channel.replies).toEqual([]);
  });

  it('offers the brain\'s options as one-tap answers, still accepting a typed one', async () => {
    const t = setup([
      { kind: 'ask_owner', question: '这周能上线吗？', options: ['周五上线', '下周再说'], summary: '对方问上线时间' },
      reply('周五上线'),
    ]);
    await t.receive('om_1', { text: '什么时候上线？' });
    const card = t.channel.cards[0]?.card;
    expect(card?.buttons.map((b) => b.label)).toEqual(['补充并继续', '选 1', '选 2', '不处理']);
    expect(card?.buttons[1]?.value).toMatchObject({ verb: 'answer', option: '0' });
    await t.click(0, 1);
    expect(t.brain.inputs[1]?.ownerNotes).toEqual([{ question: '这周能上线吗？', answer: '周五上线' }]);
  });

  it('keeps a pending question when new messages arrive, and shows them once the owner answers', async () => {
    const t = setup([
      { kind: 'ask_owner', question: '这周能上线吗？', options: ['能', '不能'], summary: 's' },
      reply('能，周五'),
    ]);
    await t.receive('om_1', { text: '什么时候上线？' });
    await t.receive('om_2', { text: '老板在催' });
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.store.pendingApprovals().map((a) => a.kind)).toEqual(['clarify']);
    await t.click(0, 1);
    expect(t.brain.inputs[1]?.requests.map((m) => m.text)).toEqual(['什么时候上线？', '老板在催']);
  });

  it('takes a quote-reply to the question card in the bot chat as the answer', async () => {
    const t = setup([
      { kind: 'ask_owner', question: '这周能上线吗？', summary: 's' },
      reply('周四上线'),
    ]);
    await t.receive('om_1', { text: '什么时候上线？' });
    const card = t.channel.cards[0];
    await t.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_o1', conversationId: 'oc_test_owner_bot', senderId: owner, senderName: '主人', text: '周四', parentId: card?.messageId ?? '', createdAt: 10_000 }) });
    await t.engine.idle();
    expect(t.brain.inputs[1]?.ownerNotes).toEqual([{ question: '这周能上线吗？', answer: '周四' }]);
    expect(t.store.unassignedOwnerRequests('oc_test_owner_bot', owner)).toEqual([]);
  });

  it('takes the owner\'s thumbs-up on a question with options as its first option, and nothing else', async () => {
    const t = setup([
      { kind: 'ask_owner', question: '这周能上线吗？', options: ['周五上线', '下周再说'], summary: 's' },
      reply('周五上线'),
    ]);
    await t.receive('om_1', { text: '什么时候上线？' });
    const cardId = t.channel.cards[0]?.messageId ?? '';
    await t.engine.handle({ type: 'reaction', reaction: { eventId: 'r1', messageId: cardId, operatorId: 'ou_test_colleague', emoji: 'THUMBSUP' } });
    await t.engine.handle({ type: 'reaction', reaction: { eventId: 'r2', messageId: cardId, operatorId: owner, emoji: 'SMILE' } });
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(1);
    await t.engine.handle({ type: 'reaction', reaction: { eventId: 'r3', messageId: cardId, operatorId: owner, emoji: 'THUMBSUP' } });
    await t.engine.idle();
    expect(t.brain.inputs[1]?.ownerNotes).toEqual([{ question: '这周能上线吗？', answer: '周五上线' }]);
  });

  it('never approves a send with a thumbs-up', async () => {
    const t = setup([reply('下午三点')]);
    await t.receive('om_1', { text: '几点发版？' });
    await t.engine.handle({ type: 'reaction', reaction: { eventId: 'r1', messageId: t.channel.cards[0]?.messageId ?? '', operatorId: owner, emoji: 'THUMBSUP' } });
    await t.engine.idle();
    expect(t.channel.replies).toEqual([]);
    expect(t.store.pendingApprovals().map((a) => a.kind)).toEqual(['reply']);
  });

  it('refuses an option whose stored text was changed after the card went out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-clarify-'));
    try {
      const file = join(dir, 'jarvis.db');
      const store = Store.open(file);
      const t = setup([{ kind: 'ask_owner', question: '发吗？', options: ['不发', '再等等'], summary: 's' }, reply('发')], {}, [], emptyHub, store);
      await t.receive('om_1', { text: '发吗' });
      const raw = new DatabaseSync(file);
      const row = raw.prepare("SELECT id, payload FROM approvals WHERE kind = 'clarify'").get() as { id: string; payload: string };
      raw.prepare('UPDATE approvals SET payload = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.payload) as object, options: ['立刻发', '再等等'] }), row.id);
      raw.close();
      await t.click(0, 1);
      expect(t.brain.inputs).toHaveLength(1);
      expect(t.store.auditLog().some((entry) => entry.type === 'card.rejected')).toBe(true);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cancels the approval and alerts the owner when the approval card cannot be sent', async () => {
    const t = setup([{ kind: 'ask_owner', question: '?', summary: 's' }]);
    const send = t.channel.sendOwnerCard.bind(t.channel);
    t.channel.sendOwnerCard = async (input) => {
      if (input.card.input !== undefined) throw new Error('lark api error 200621: invalid form');
      return await send(input);
    };
    await t.receive('om_1');
    expect(t.store.pendingApprovals()).toEqual([]);
    expect(t.store.activeTask(dm)).toBeNull();
    expect(t.channel.cards[0]?.card.title).toContain('需要你亲自处理');
    expect(t.channel.cards[0]?.card.sections.at(-1)?.text).toContain('补充信息');
  });

  it('notifies the owner when the brain fails', async () => {
    const t = setup([new Error('model down')]);
    await t.receive('om_1');
    expect(t.channel.cards[0]?.card.title).toContain('处理失败');
    expect(t.store.tasksInState('failed')).toHaveLength(1);
  });

  it('reports every decision when report_all_decisions is on', async () => {
    const t = setup([{ kind: 'ignore', summary: '闲聊，与主人无关' }], { reportAllDecisions: true });
    await t.receive('om_1');
    expect(t.channel.cards[0]?.card.title).toContain('决策记录');
  });

  it('only wakes the brain for watched conversations and member messages', async () => {
    const t = setup([]);
    await t.receive('om_1', { conversationId: 'oc_test_unwatched' });
    await t.receive('om_2', { senderId: owner });
    await t.receive('om_3', { senderIsBot: true });
    expect(t.brain.inputs).toEqual([]);
    expect(t.store.getMessage('om_1')).toBeNull();
  });

  it('marks failed deliveries without retrying (R6)', async () => {
    const t = setup([reply('好的'), reply('好的')]);
    await t.receive('om_1');
    t.channel.replyError = new Error('socket hang up');
    await t.click(0, 0);
    expect(t.store.tasksInState('uncertain')).toHaveLength(1);
    expect(t.channel.cards.at(-1)?.card.title).toBe('回复结果不明');

    await t.receive('om_2');
    t.channel.replyError = new DeliveryRejectedError('chat not found');
    await t.click(2, 0);
    expect(t.store.tasksInState('failed')).toHaveLength(1);
  });

  it('turns interrupted sends into uncertain tasks on recovery', async () => {
    const t = setup([]);
    t.store.createTask('t1', dm, 0);
    t.store.insertOutbox({ id: 'o1', taskId: 't1', approvalId: null, conversationId: dm, idempotencyKey: 'o1', createdAt: 0 });
    await t.engine.recover();
    expect(t.store.outboxInState('uncertain')).toHaveLength(1);
    expect(t.store.getTask('t1')?.state).toBe('uncertain');
  });
});

describe('Engine kill switch', () => {
  it('stores messages but does not think while paused', async () => {
    const t = setup([reply('好的')]);
    pause(t.store, 0);
    await t.receive('om_1');
    expect(isPaused(t.store)).toBe(true);
    expect(t.store.getMessage('om_1')).not.toBeNull();
    expect(t.brain.inputs).toEqual([]);
  });

  it('cancels pending approvals so later clicks send nothing', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1');
    expect(pause(t.store, 0)).toBe(1);
    await t.engine.tick();
    expect(t.channel.updates.at(-1)?.card.footnote).toContain('已取消');
    await t.click(0, 0);
    expect(t.channel.replies).toEqual([]);
  });
});

describe('Engine in auto mode', () => {
  it('sends confident low-risk replies directly', async () => {
    const t = setup([reply('好的')], { mode: 'auto' });
    await t.receive('om_1');
    expect(t.channel.replies.map((r) => r.text)).toEqual(['好的']);
    expect(t.channel.cards).toEqual([]);
  });

  it('falls back to approval when the owner has just spoken', async () => {
    const t = setup([reply('好的')], { mode: 'auto' });
    t.channel.historyMessages = [makeMessage({ id: 'om_owner', conversationId: dm, senderId: owner, createdAt: 9_999 })];
    await t.receive('om_1');
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.cards[0]?.card.title).toContain('回复审批');
  });

  it('never auto-sends a draft rewritten after the owner clarified', async () => {
    const t = setup([{ kind: 'ask_owner', question: '能上线吗？', summary: 's' }, reply('周五上线')], { mode: 'auto' });
    await t.receive('om_1');
    await t.click(0, 0, { formValue: { [clarifyInputName]: '周五' } });
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.cards[1]?.card.title).toContain('回复审批');
  });

  it('asks for approval on public replies in groups where nobody mentioned the owner', async () => {
    const t = setup([reply('我来处理')], { mode: 'auto' });
    // Named by alias, not @: it reaches the brain, but a public reply still needs approval.
    await t.receive('om_1', { conversationId: group, text: '这个问老板' });
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.cards[0]?.card.sections.find((s) => s.label === '风险')?.text).toContain('未被 @');
  });

  it('answers inside the topic thread when the request came from one, even in a p2p chat', async () => {
    const t = setup([reply('收到')], { mode: 'auto' });
    await t.receive('om_1', { threadId: 'omt_test_1' });
    expect(t.channel.replies[0]).toMatchObject({ replyToMessageId: 'om_1', inThread: true });
  });

  it('replies in thread to the last request in groups', async () => {
    const t = setup([reply('收到')], { mode: 'auto' });
    await t.receive('om_1', { conversationId: group, mentions: [{ id: owner }] });
    expect(t.channel.replies[0]?.replyToMessageId).toBe('om_1');
  });
});

describe('Engine edge cases', () => {
  it('notifies the owner without replying', async () => {
    const t = setup([{ kind: 'notify_owner', notice: '需要你亲自看合同', summary: '合同' }]);
    await t.receive('om_1');
    expect(t.channel.cards[0]?.card.title).toContain('需要你知道');
    expect(t.channel.replies).toEqual([]);
  });

  it('stops asking after the clarification limit', async () => {
    const ask = { kind: 'ask_owner' as const, question: '?', summary: 's' };
    const t = setup([ask], { maxClarifyRounds: 0 });
    await t.receive('om_1');
    expect(t.channel.cards[0]?.card.title).toContain('需要你亲自处理');
    expect(t.store.pendingApprovals()).toEqual([]);
  });

  it('treats a draft that is only the reply mark as empty', async () => {
    const t = setup([reply('Agent Reply')]);
    await t.receive('om_1');
    expect(t.channel.cards[0]?.card.title).toContain('需要你亲自处理');
    expect(t.store.tasksInState('failed')).toHaveLength(1);
  });

  it('ignores actions on unknown cards and refreshes already-resolved ones', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1');
    await t.engine.handle({ type: 'card_action', action: { eventId: 'x1', operatorId: owner, cardMessageId: 'om_nope', value: {}, formValue: {} } });
    await t.click(0, 1);
    const updates = t.channel.updates.length;
    await t.click(0, 0);
    expect(t.channel.updates.length).toBe(updates + 1);
    expect(t.channel.replies).toEqual([]);
    expect(t.store.auditLog().map((r) => r.type)).toContain('card.unknown');
  });

  it('closes the task when the owner declines to clarify', async () => {
    const t = setup([{ kind: 'ask_owner', question: '?', summary: 's' }]);
    await t.receive('om_1');
    await t.click(0, 1);
    expect(t.store.activeTask(dm)).toBeNull();
    expect(t.brain.inputs).toHaveLength(1);
  });

  it('re-thinks tasks whose brain run was interrupted by a crash', async () => {
    const t = setup([{ kind: 'ignore', summary: 's' }]);
    t.store.upsertMessage(makeMessage({ id: 'om_1', conversationId: dm }), 0);
    const task = t.store.createTask('t1', dm, 0);
    t.store.assignMessages(task.id, ['om_1']);
    t.store.updateTask(task.id, { state: 'working' }, 0);
    await t.engine.recover();
    t.engine.schedule();
    await t.engine.idle();
    expect(t.brain.inputs[0]?.requests.map((r) => r.text)).toEqual(['你好']);
    expect(t.store.getTask('t1')?.state).toBe('done');
  });

  it('expires approvals on a late click even before the next tick', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1');
    t.advance(60_000);
    await t.click(0, 0);
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.updates.at(-1)?.card.footnote).toBe('已过期 · 已重新看这件事');
  });
});

describe('Engine second look at expired drafts (重看)', () => {
  const ttl = 60_000;
  const day = 86_400_000;
  const ask = (question: string, options?: string[]): BrainDecision => ({ kind: 'ask_owner', question, ...(options === undefined ? {} : { options }), summary: '缺信息' });
  const ownerSays = async (t: ReturnType<typeof setup>, id: string, overrides: Partial<Message> = {}) =>
    await t.receive(id, { conversationId: group, senderId: owner, senderName: '主人', text: '我回来了', ...overrides });
  const expire = async (t: ReturnType<typeof setup>) => {
    t.advance(ttl);
    await t.engine.tick();
    await t.engine.idle();
  };
  const audits = (t: ReturnType<typeof setup>, type: string) => t.store.auditLog().filter((entry) => entry.type === type);

  it('looks at an expired draft again once the owner is back, and even in auto sends nothing without their yes', async () => {
    const t = setup([reply('大概要 3 天', { riskHint: 2 }), reply('改到周五了')], { mode: 'auto' });
    await t.receive('om_1', { text: '什么时候能好' });
    await expire(t);
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.channel.updates.at(-1)?.card.footnote).toContain('已过期 · 等你回来后会重新看一遍');

    t.advance(3_600_000);
    await ownerSays(t, 'om_own');
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.taskId).toBe(t.brain.inputs[0]?.taskId);
    expect(t.brain.inputs[1]?.requests.map((m) => m.text)).toEqual(['什么时候能好']);
    expect(t.brain.inputs[1]?.expired).toEqual({ items: [{ kind: 'reply', text: '大概要 3 天', at: 10_000, expiredAt: 70_000 }], ownerAround: false, now: 3_670_000 });
    expect(t.brain.inputs[0]?.expired).toBeUndefined();
    expect(t.channel.replies).toEqual([]);

    const again = t.channel.cards.at(-1);
    expect(again?.card.title).toContain('回复审批');
    expect(again?.card.sections.map((section) => section.text).join('\n')).toContain('上一份过期了');
    await t.click(t.channel.cards.length - 1, 0);
    expect(t.channel.replies.map((sent) => sent.text)).toEqual([expect.stringContaining('改到周五了')]);
    expect(audits(t, 'relook.started')).toHaveLength(1);
  });

  it('does so once: what expires again stays expired', async () => {
    const t = setup([reply('第一版'), reply('第二版')]);
    await t.receive('om_1');
    await expire(t);
    await ownerSays(t, 'om_own1');
    await expire(t);
    t.advance(1_000);
    await ownerSays(t, 'om_own2');
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.updates.at(-1)?.card.footnote).toBe('已过期');
  });

  it('takes the owner\'s own signs only: a word in a watched chat or to the bot, or a tap on a card, after it expired', async () => {
    const waiting = async () => {
      const t = setup([reply('第一版'), ignoreDecision(), ignoreDecision()]);
      await t.receive('om_1');
      await expire(t);
      t.advance(1_000);
      return t;
    };
    // Someone else writes; an owner message from before the expiry arrives late; a stranger taps the card.
    const quiet = await waiting();
    await quiet.receive('om_2', { conversationId: group, senderName: '乙', text: '闲聊' });
    await ownerSays(quiet, 'om_early', { createdAt: 20_000 });
    await quiet.click(0, 0, { operatorId: 'ou_test_other' });
    await quiet.engine.tick();
    await quiet.engine.idle();
    expect(quiet.brain.inputs).toHaveLength(1);

    const toBot = await waiting();
    await toBot.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_bot', conversationId: ownerChat, senderId: owner, text: '看板', createdAt: 80_000 }) });
    await toBot.engine.idle();
    expect(toBot.brain.inputs).toHaveLength(2);

    const tapped = await waiting();
    await tapped.click(0, 0);
    expect(tapped.brain.inputs).toHaveLength(2);
    expect(tapped.channel.replies).toEqual([]);
  });

  it('does not miss the owner coming back before the expiry was noticed, or while paused', async () => {
    const early = setup([reply('第一版'), ignoreDecision()]);
    await early.receive('om_1');
    early.advance(ttl + 1_000);
    await ownerSays(early, 'om_own');
    expect(early.brain.inputs).toHaveLength(1);
    await early.engine.tick();
    await early.engine.idle();
    expect(early.brain.inputs).toHaveLength(2);

    const paused = setup([reply('第一版'), ignoreDecision()]);
    await paused.receive('om_1');
    await expire(paused);
    // Pausing cancels only what is pending; what expired before it still waits.
    pause(paused.store, 70_000);
    paused.advance(1_000);
    await ownerSays(paused, 'om_own');
    await paused.engine.tick();
    await paused.engine.idle();
    expect(paused.brain.inputs).toHaveLength(1);
    resume(paused.store, 72_000);
    await paused.engine.tick();
    await paused.engine.idle();
    expect(paused.brain.inputs).toHaveLength(2);
  });

  it('gives the owner\'s late answer or correction to the second look, and none after a late no', async () => {
    const t = setup([ask('接口归谁？'), reply('归乙')]);
    await t.receive('om_1', { text: '找谁对接' });
    t.advance(ttl);
    await t.click(0, 0, { formValue: { [clarifyInputName]: '归乙' } });
    expect(t.brain.inputs[1]?.ownerNotes).toEqual([{ question: '接口归谁？', answer: '归乙' }]);
    expect(t.brain.inputs[1]?.expired?.items).toEqual([{ kind: 'clarify', text: '接口归谁？', at: 10_000, expiredAt: 70_000 }]);
    expect(t.store.approvalByCard(t.channel.cards[0]?.messageId ?? '')?.status).toBe('expired');

    // Quoting the expired draft in the bot chat, before or after the tick notices.
    for (const noticed of [false, true]) {
      const quoted = setup([reply('明天发版'), reply('周六发版')]);
      await quoted.receive('om_1');
      if (noticed) await expire(quoted);
      else quoted.advance(ttl);
      await quoted.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_q', conversationId: ownerChat, senderId: owner, parentId: quoted.channel.cards[0]?.messageId ?? null, text: '改到周六', createdAt: 70_000 }) });
      await quoted.engine.idle();
      expect(quoted.brain.inputs[1]?.ownerNotes).toEqual([{ question: '对拟回复的修改意见', answer: '改到周六' }]);
      expect(quoted.channel.replies).toEqual([]);
    }

    const secret = setup([ask('密钥是？'), ignoreDecision()]);
    await secret.receive('om_1');
    secret.advance(ttl);
    await secret.click(0, 0, { formValue: { [clarifyInputName]: fakeSecrets.openAiKey } });
    expect(secret.brain.inputs[1]?.ownerNotes).toEqual([]);

    const declined = setup([reply('第一版')]);
    await declined.receive('om_1');
    declined.advance(ttl);
    const no = declined.channel.cards[0]?.card.buttons.findIndex((button) => button.value.verb === 'reject') ?? -1;
    await declined.click(0, no);
    expect(declined.brain.inputs).toHaveLength(1);
    expect(declined.store.getTask(declined.brain.inputs[0]?.taskId ?? '')).toMatchObject({ state: 'done', outcome: 'owner_rejected' });
  });

  it('says on a second look whether an expired draft\'s follow-up was only to look into something', async () => {
    const then = { worker: 'codex', brief: '拆一下空结果', repo: null };
    const t = setup([reply('细节我再查查', { then: { ...then, mode: 'investigate' } }), ignoreDecision()]);
    await t.receive('om_1');
    await expire(t);
    await ownerSays(t, 'om_own');
    expect(t.brain.inputs[1]?.expired?.items).toEqual([expect.objectContaining({ then: '拆一下空结果', thenMode: 'investigate' })]);
  });

  it('leaves one button on an expired card, to say no second look is wanted, and keeps the card up to date', async () => {
    for (const [first, verb] of [[reply('第一版'), 'reject'], [ask('接口归谁？'), 'cancel']] as const) {
      const t = setup([first, reply('第二版')]);
      await t.receive('om_1');
      await expire(t);
      const shown = t.channel.updates.at(-1);
      expect(shown?.card.input).toBeUndefined();
      expect(shown?.card.buttons.map((button) => [button.label, button.value.verb])).toEqual([['不用再看', verb]]);
      await t.engine.handle({
        type: 'card_action',
        action: { eventId: 'ev_no', operatorId: owner, cardMessageId: t.channel.cards[0]?.messageId ?? '', value: shown?.card.buttons[0]?.value ?? {}, formValue: {} },
      });
      await t.engine.idle();
      expect(t.channel.updates.at(-1)?.card).toMatchObject({ footnote: '已过期 · 不再重看', buttons: [] });
      await ownerSays(t, 'om_own');
      expect(t.brain.inputs).toHaveLength(1);
      expect(t.channel.replies).toEqual([]);
    }

    // Looked at again, or given up on: the old card says so, and has nothing left to tap.
    const seen = setup([reply('第一版'), reply('第二版')]);
    await seen.receive('om_1');
    await expire(seen);
    await ownerSays(seen, 'om_own');
    await seen.engine.tick();
    const first = (t: ReturnType<typeof setup>) => t.channel.updates.filter((update) => update.messageId === t.channel.cards[0]?.messageId).at(-1)?.card;
    expect(first(seen)).toMatchObject({ footnote: '已过期 · 已重新看这件事', buttons: [] });
    const over = setup([reply('第一版')]);
    await over.receive('om_1');
    await expire(over);
    over.advance(3 * day);
    await over.engine.tick();
    await over.engine.tick();
    expect(first(over)).toMatchObject({ footnote: '已过期 · 不再重看', buttons: [] });
  });

  it('says whether the owner was around while it waited', async () => {
    const t = setup([reply('第一版'), ignoreDecision()]);
    await t.receive('om_1');
    t.advance(30_000);
    await ownerSays(t, 'om_own1');
    t.advance(ttl);
    await t.engine.tick();
    await ownerSays(t, 'om_own2');
    expect(t.brain.inputs[1]?.expired?.ownerAround).toBe(true);
  });

  it('leaves alone what has moved on, closed, left its hands or waited three days', async () => {
    const cases: Record<string, (t: ReturnType<typeof setup>) => Promise<void> | void> = {
      moved_on: async (t) => { await t.receive('om_2', { text: '不用了，换个问题' }); },
      ticket_closed: (t) => t.store.updateTicket(t.store.openTickets()[0]?.id ?? '', { state: 'stopped' }, 70_000),
      handed_off: (t) => { t.store.setHandoff(dm, 10 * day); },
      unwatched: (t) => { (t.engine.config.conversations as Map<string, unknown>).delete(dm); },
      timeout: (t) => {
        t.advance(3 * day);
        t.store.updateTicket(t.store.openTickets()[0]?.id ?? '', {}, 10_000 + 3 * day);
      },
    };
    for (const [reason, happen] of Object.entries(cases)) {
      const t = setup([reply('第一版'), reply('新一轮')]);
      await t.receive('om_1');
      await expire(t);
      await happen(t);
      const before = t.brain.inputs.length;
      await ownerSays(t, 'om_own', { createdAt: 20 * day });
      await t.engine.tick();
      await t.engine.idle();
      expect(t.brain.inputs, reason).toHaveLength(before);
      expect(audits(t, 'relook.dropped').map((entry) => (entry.data as { reason: string }).reason), reason).toEqual([reason]);
      expect(t.store.approvalsToRelook(), reason).toEqual([]);
    }
  });

  it('looks once at several that expired in one matter, with what the owner had said in any of them', async () => {
    const t = setup([ask('接口归谁？'), reply('归乙，周五好'), reply('周五前给你'), ignoreDecision()]);
    await t.receive('om_1', { text: '找谁对接' });
    await t.click(0, 0, { formValue: { [clarifyInputName]: '归乙' } });
    await expire(t);
    await t.receive('om_2', { text: '最晚什么时候' });
    await expire(t);
    expect(t.brain.inputs).toHaveLength(3);
    // A thank-you filed by the router is no new round of the matter.
    t.brain.routes = [{ items: [{ refs: ['m1'], target: { kind: 'ignore' } }], reason: '道谢' }];
    await t.receive('om_3', { text: '好的' });
    t.advance(1_000);
    await ownerSays(t, 'om_own');
    expect(t.brain.inputs).toHaveLength(4);
    expect(t.brain.inputs[3]?.taskId).toBe(t.brain.inputs[2]?.taskId);
    expect(t.brain.inputs[3]?.expired?.items.map((item) => item.text)).toEqual(['归乙，周五好', '周五前给你']);
    expect(t.brain.inputs[3]?.ownerNotes).toEqual([{ question: '接口归谁？', answer: '归乙' }]);
  });

  it('never looks again at a message the owner had asked to send', async () => {
    const o = ownerSetup([{ kind: 'propose_message', conversation: '测试群', text: '今晚发版', summary: '通知' }], { config: { approvalTtlMs: 0 } });
    await o.send('om_o1', { text: '跟测试群说今晚发版' });
    const card = o.store.pendingApprovals()[0];
    expect(card?.kind).toBe('reply');
    await o.engine.tick();
    expect(o.store.getApproval(card?.id ?? '')).toMatchObject({ status: 'expired', relook: null });
    expect(o.channel.updates.at(-1)?.card.footnote).toBe('已过期');
  });
});

describe('Engine: one thought, several actions (组合动作)', () => {
  type Action = NonNullable<BrainDecision['also']>[number];
  const both = (first: BrainDecision, ...also: BrainDecision[]): BrainDecision => ({ ...first, also: also as Action[] });
  const question = (text = '老线要不要回滚？'): BrainDecision => ({ kind: 'ask_owner', question: text, summary: '缺信息' });
  /** One message that asks two things. */
  const twoAsks: RouteDecision = {
    items: [{ refs: ['m1'], target: { kind: 'new', title: '老线切量' }, asks: [{ ref: 'm1', summary: '老线能不能切' }, { ref: 'm1', summary: '登录为什么 500' }] }],
    reason: '两件事',
  };
  /** The id of the open ask with this summary, as the brain sees it. */
  const askId = (input: BrainInput, summary: string) => input.ticket?.asks?.find((ask) => ask.summary === summary)?.id ?? 'ask-none';
  const answering = (draft: string, ...summaries: string[]) => (input: BrainInput): BrainDecision => reply(draft, { resolves: summaries.map((summary) => askId(input, summary)) });
  const draftAndHandOn = (input: BrainInput) => both(answering('老线可以切', '老线能不能切')(input), delegate());
  const titled = (t: ReturnType<typeof setup>, part: string) => t.channel.cards.findIndex((sent) => sent.card.title.includes(part));
  const lastTitled = (t: ReturnType<typeof setup>, part: string) => t.channel.cards.length - 1 - [...t.channel.cards].reverse().findIndex((sent) => sent.card.title.includes(part));
  const audits = (t: ReturnType<typeof setup>, type: string) => t.store.auditLog().filter((entry) => entry.type === type);
  /** Presses a card's button without waiting for the workers. */
  const press = async (t: ReturnType<typeof setup>, cardIndex: number, buttonIndex: number, formValue: Record<string, string> = {}) => {
    const sent = t.channel.cards[cardIndex];
    await t.engine.handle({
      type: 'card_action',
      action: { eventId: `press${cardIndex}-${buttonIndex}`, operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[buttonIndex]?.value ?? {}, formValue },
    });
    await t.engine.idle({ workers: false });
  };
  const start = async (decisions: Parameters<typeof setup>[0], config: Partial<EngineConfig> = {}, extra: { hub?: CapabilityHub; calls?: string[] } = {}) => {
    const worker = new FakeWorker();
    const t = setup(decisions, config, [worker], extra.hub ?? emptyHub);
    t.brain.routes = [twoAsks];
    if (extra.calls !== undefined) t.brain.calls = extra.calls;
    await t.receive('om_1', { text: '老线能切吗？另外登录 500 了' });
    const first = t.brain.inputs[0];
    if (first === undefined) throw new Error('no round');
    const ticketId = t.store.getTask(first.taskId)?.ticketId ?? '';
    const again = (): RouteDecision => ({ items: [{ refs: ['m1'], target: { kind: 'join', ticketId } }], reason: '同一件事' });
    const more = async (id: string, text: string) => {
      t.brain.routes?.push(again());
      t.advance(1_000);
      await t.receive(id, { text });
    };
    return { t, worker, ticketId, taskId: first.taskId, more };
  };

  it('drafts a reply, hands work over and asks the owner in one go, each on its own card', async () => {
    const { t, worker, ticketId, taskId } = await start([
      (input) => both(answering('老线可以切', '老线能不能切')(input), delegate(), question()),
      ignoreDecision(),
    ]);
    const family = t.store.taskFamily(taskId);
    expect(family).toHaveLength(3);
    expect(family.every((task) => task.ticketId === ticketId && (task.id === taskId || task.originId === taskId))).toBe(true);
    expect(t.store.pendingApprovals().map((approval) => approval.kind).sort()).toEqual(['clarify', 'reply']);
    expect(new Set(t.store.pendingApprovals().map((approval) => approval.taskId)).size).toBe(2);
    expect(worker.tasks).toHaveLength(1);
    expect(audits(t, 'brain.decision')[0]?.data).toMatchObject({ kind: 'reply', also: ['delegate', 'ask_owner'] });
    expect(audits(t, 'task.split')).toHaveLength(2);

    // The reply goes out on its own yes, while the assistant works on and the question stands.
    await press(t, titled(t, '回复审批'), 0);
    expect(t.channel.replies.map((sent) => sent.text)).toEqual([expect.stringContaining('老线可以切')]);
    expect(worker.tasks[0]?.signal.aborted).toBe(false);
    expect(t.store.pendingApprovals().map((approval) => approval.kind)).toEqual(['clarify']);
    expect(t.store.openAsks(ticketId).map((ask) => ask.summary)).toEqual(['登录为什么 500']);
  });

  it('sends nothing on its own that would not go out alone: each action keeps its own check, in auto mode too', async () => {
    const hub: CapabilityHub = { session: () => ({ capabilities: [], invoke: async () => ({ status: 'ok', data: [] }) }), executeApproved: async () => ({ status: 'denied', reason: 'x' }) };
    const read = await start([both(reply('老线可以切'), delegate())], { mode: 'auto', approvalCapabilities: ['work.sessions.search'] }, { hub, calls: ['work.sessions.search'] });
    // What the round read limits every part of it, whichever task carries the reply.
    expect(read.t.channel.replies).toEqual([]);
    expect(read.t.store.pendingApprovals().map((approval) => approval.kind)).toEqual(['reply']);

    const plain = await start([both(reply('老线可以切'), delegate())], { mode: 'auto' });
    expect(plain.t.channel.replies).toHaveLength(1);
    const risky = await start([both(reply('大概要 3 天', { riskHint: 2 }), delegate())], { mode: 'auto' });
    expect(risky.t.channel.replies).toEqual([]);
  });

  it('tells the owner something alongside without a round for it, and takes no company for what stands alone', async () => {
    const told = await start([both({ kind: 'notify_owner', notice: '甲在催进度', summary: '转告' }, reply('在看了'))]);
    expect(told.t.store.taskFamily(told.taskId)).toHaveLength(1);
    expect(titled(told.t, '回复审批')).toBeGreaterThanOrEqual(0);
    expect(told.t.channel.cards.some((sent) => sent.card.sections.some((section) => section.text.includes('甲在催进度')))).toBe(true);

    const alone = await start([both({ kind: 'ignore', summary: '无需处理' }, reply('在看了'))]);
    expect(alone.t.store.pendingApprovals()).toEqual([]);
    expect(alone.t.store.getTask(alone.taskId)).toMatchObject({ state: 'done', outcome: 'ignored' });
  });

  it('does only the first of two actions of one kind', async () => {
    const { t } = await start([both(reply('第一条'), reply('第二条'), question('甲？'), question('乙？'))]);
    const texts = t.channel.cards.flatMap((sent) => sent.card.sections.map((section) => section.text)).join('\n');
    expect(t.store.pendingApprovals()).toHaveLength(2);
    expect(texts).toContain('第一条');
    expect(texts).toContain('甲？');
    expect(texts).not.toMatch(/第二条|乙？/u);
  });

  it('tells a later round what else is under way, and shares what was asked, found and spent', async () => {
    const { t, worker } = await start([(input) => both(answering('老线可以切', '老线能不能切')(input), delegate(), question()), ignoreDecision()]);
    worker.finish({ report: '空指针' });
    await t.engine.idle();
    const next = t.brain.inputs[1];
    expect(next?.requests.map((message) => message.text)).toEqual(['老线能切吗？另外登录 500 了']);
    expect(next?.workerReports.map((run) => run.report)).toEqual(['空指针']);
    expect(next?.delegations).toEqual({ used: 1, limit: 2 });
    expect(next?.canDelegate).toBe(true);
    expect(next?.ticket?.doing).toHaveLength(2);
    const doing = next?.ticket?.doing?.join('\n') ?? '';
    expect(doing).toContain('老线可以切');
    expect(doing).toContain(askId(next as BrainInput, '老线能不能切'));
    expect(doing).toContain('老线要不要回滚？');
    expect(next?.ticket?.asks?.map((ask) => [ask.summary, ask.drafted === true])).toEqual([['老线能不能切', true], ['登录为什么 500', false]]);
    // Parts of the same round are not earlier rounds.
    expect(next?.ticket?.earlier).toEqual([]);
  });

  it('lets a new message void the draft only: the assistant works on, and none is started beside it', async () => {
    const { t, worker, more } = await start([draftAndHandOn, reply('老线周四可以切'), reply('登录已修好')]);
    const old = t.store.pendingApprovals()[0];
    await more('om_2', '老线周四切行不行');
    expect(t.store.getApproval(old?.id ?? '')?.status).toBe('superseded');
    expect(worker.tasks).toHaveLength(1);
    expect(worker.tasks[0]?.signal.aborted).toBe(false);
    const second = t.brain.inputs[1];
    expect(second?.requests.map((message) => message.text)).toEqual(['老线能切吗？另外登录 500 了', '老线周四切行不行']);
    expect(second?.canDelegate).toBe(false);
    expect(second?.delegations).toEqual({ used: 1, limit: 2, busy: true });
    expect(second?.ticket?.doing?.join('\n')).toContain('codex');

    worker.finish({ report: '空指针' });
    await t.engine.idle();
    expect(t.brain.inputs[2]?.requests).toHaveLength(2);
    expect(t.brain.inputs[2]?.ticket?.doing?.join('\n')).toContain('老线周四可以切');
    expect(t.store.pendingApprovals()).toHaveLength(2);
  });

  it('keeps a new message with a standing question when no draft waits', async () => {
    const { t, more, taskId } = await start([both(question(), delegate()), reply('先不回滚')]);
    await more('om_2', '急');
    expect(t.brain.inputs).toHaveLength(1);
    await press(t, titled(t, '需要你补充'), 0, { [clarifyInputName]: '先不回滚' });
    expect(t.brain.inputs[1]?.requests).toHaveLength(2);
    expect(t.brain.inputs[1]?.ownerNotes).toEqual([{ question: '老线要不要回滚？', answer: '先不回滚' }]);
    // The owner's word is kept with the round, for every part of it.
    expect(t.store.getTask(taskId)?.ownerNotes).toHaveLength(1);
  });

  it('thinks once about parts that are to be thought again together', async () => {
    const { t, worker, more } = await start([
      draftAndHandOn,
      answering('登录已修好', '登录为什么 500'),
      reply('都说一遍'),
    ]);
    worker.finish({ report: '空指针' });
    await t.engine.idle();
    expect(t.store.pendingApprovals()).toHaveLength(2);
    await more('om_2', '再问一句');
    expect(t.brain.inputs).toHaveLength(3);
    expect(t.brain.inputs[2]?.workerReports).toHaveLength(1);
    expect(t.brain.inputs[2]?.ticket?.doing ?? []).toEqual([]);
    expect(t.store.pendingApprovals()).toHaveLength(1);
    expect(audits(t, 'task.merged')).toHaveLength(1);
  });

  it('picks parts left unfinished by a restart up as one', async () => {
    const t = setup([reply('接着处理')]);
    await t.receive('om_0', { senderId: owner, text: '在' });
    t.store.createTicket({ id: 'k1', title: '老线切量', topicId: null, basis: { source: 'lark', thread: `lark:${dm}`, requesterId: 'ou_test_a', strength: 'explicit', requestedAt: 1 }, createdAt: 1 });
    t.store.createTask('t1', dm, 1, 'k1');
    t.store.createTask('t2', dm, 1, 'k1', 't1');
    t.store.upsertMessage(makeMessage({ id: 'om_1', conversationId: dm, text: '能切吗' }), 1, true);
    t.store.assignMessages('t1', ['om_1']);
    for (const id of ['t1', 't2']) t.store.updateTask(id, { state: 'working' }, 1);
    await t.engine.recover();
    t.engine.schedule();
    await t.engine.idle();
    expect(t.brain.inputs.map((input) => input.taskId)).toEqual(['t1']);
    expect(t.store.getTask('t2')).toMatchObject({ state: 'done', outcome: 'merged' });
  });

  it('counts the delegations of all parts together', async () => {
    const { t, worker } = await start([draftAndHandOn, delegate({ brief: '再查一次' }), ignoreDecision()]);
    worker.finish({ report: '一' });
    await t.engine.idle({ workers: false });
    expect(worker.tasks).toHaveLength(2);
    worker.finish({ report: '二' });
    await t.engine.idle();
    expect(t.brain.inputs[2]).toMatchObject({ canDelegate: false, delegations: { used: 2, limit: 2 } });
  });

  it('puts a fuller draft in the place of the one it covers, and leaves one that answers something else', async () => {
    const { t, worker } = await start([draftAndHandOn, answering('老线可以切，登录也修好了', '老线能不能切', '登录为什么 500')]);
    const old = t.store.pendingApprovals()[0];
    const card = titled(t, '回复审批');
    worker.finish({ report: '空指针' });
    await t.engine.idle();
    expect(t.store.getApproval(old?.id ?? '')?.status).toBe('superseded');
    expect(t.store.getTask(old?.taskId ?? '')).toMatchObject({ state: 'done', outcome: 'replaced' });
    expect(t.store.pendingApprovals()).toHaveLength(1);
    expect(t.channel.updates.filter((update) => update.messageId === t.channel.cards[card]?.messageId).at(-1)?.card.footnote).toContain('更完整');

    const other = await start([draftAndHandOn, answering('登录修好了', '登录为什么 500')]);
    other.worker.finish({ report: '空指针' });
    await other.t.engine.idle();
    expect(other.t.store.pendingApprovals()).toHaveLength(2);
  });

  it('does not let a promise of a later answer replace a draft', async () => {
    const { t, worker } = await start([draftAndHandOn, (input) => ({ ...answering('明天答复', '老线能不能切')(input), deferMinutes: 60 }) as BrainDecision]);
    worker.finish({ report: '空指针' });
    await t.engine.idle();
    expect(t.store.pendingApprovals()).toHaveLength(2);
  });

  it('ends the matter only once every part of it is done', async () => {
    const done = { ticket: { done: true } };
    const { t, worker, ticketId, more } = await start([
      (input) => ({ ...draftAndHandOn(input), ...done }),
      (input) => ({ ...answering('老线周四可以切', '老线能不能切')(input), ...done }),
      (input) => ({ ...answering('登录修好了', '登录为什么 500')(input), ...done }),
    ]);
    await more('om_2', '老线周四切行不行');
    await press(t, lastTitled(t, '回复审批'), 0);
    expect(t.channel.replies).toHaveLength(1);
    expect(t.store.getTicket(ticketId)?.state).toBe('open');
    expect(audits(t, 'ticket.done_refused')).toHaveLength(1);

    worker.finish({ report: '空指针' });
    await t.engine.idle();
    await press(t, lastTitled(t, '回复审批'), 0);
    expect(t.store.getTicket(ticketId)?.state).toBe('ended');
  });

  it('forgets a voided draft\'s word that it finished the matter', async () => {
    const { t, ticketId, more } = await start([(input) => ({ ...answering('可以切', '老线能不能切', '登录为什么 500')(input), ticket: { done: true } }), reply('还要再看')]);
    await more('om_2', '那监控呢');
    await press(t, lastTitled(t, '回复审批'), 0);
    expect(t.channel.replies).toHaveLength(1);
    expect(t.store.getTicket(ticketId)?.state).toBe('open');
  });

  it('runs the assistants of one matter one after another, each with its full time', async () => {
    const then = { worker: 'codex', mode: 'investigate' as const, brief: '回复后再查监控', repo: null };
    const { t, worker, taskId } = await start([both(reply('老线可以切，监控我去查', { then }), delegate()), ignoreDecision(), ignoreDecision()]);
    await press(t, titled(t, '回复审批'), 0);
    expect(t.channel.replies).toHaveLength(1);
    expect(t.store.familyRuns(taskId)).toHaveLength(2);
    expect(worker.tasks.map((task) => task.brief)).toEqual(['查一下登录接口为什么 500']);
    expect(t.channel.cards[lastTitled(t, '已委派')]?.card.footnote).toContain('排队');

    worker.finish({ report: '一' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await t.engine.idle({ workers: false });
    expect(worker.tasks.map((task) => task.brief)).toEqual(['查一下登录接口为什么 500', '回复后再查监控']);
    worker.finish({ report: '二' });
    await t.engine.idle();
    expect(t.store.familyRuns(taskId).map((run) => run.report)).toEqual(['一', '二']);
  });

  it('lets the owner stop an assistant that still waits its turn', async () => {
    const then = { worker: 'codex', mode: 'investigate' as const, brief: '回复后再查监控', repo: null };
    const { t, worker, taskId } = await start([both(reply('老线可以切，监控我去查', { then }), delegate()), ignoreDecision()]);
    await press(t, titled(t, '回复审批'), 0);
    await press(t, lastTitled(t, '已委派'), 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.store.familyRuns(taskId).map((run) => run.status)).toEqual(['running', 'failed']);
    worker.finish({ report: '一' });
    await t.engine.idle();
    expect(worker.tasks).toHaveLength(1);
  });

  it('asks before a run that waited its turn only once the turn comes, and keeps it on that one card', async () => {
    const then = { worker: 'codex', mode: 'act' as const, brief: '重启监控', repo: null };
    const { t, worker } = await start(
      [both(reply('老线可以切，监控我来重启', { then }), delegate()), ignoreDecision(), ignoreDecision()],
      { fullEnvironment: true },
    );
    const tick = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };
    await press(t, titled(t, '回复审批'), 0);
    expect(titled(t, '要以你的身份执行？')).toBe(-1);
    expect(titled(t, '已委派 Codex 执行')).toBe(-1);
    worker.finish({ report: '一' });
    await tick();
    await t.engine.idle({ workers: false });
    const question = titled(t, '要以你的身份执行？');
    expect(question).toBeGreaterThan(-1);
    expect(worker.tasks).toHaveLength(1);

    await press(t, question, 0);
    await tick();
    expect(worker.tasks.map((task) => task.brief)).toEqual(['查一下登录接口为什么 500', '重启监控']);
    const latest = () => t.channel.updates.filter((update) => update.messageId === t.channel.cards[question]?.messageId).at(-1)?.card;
    expect(latest()?.title).toContain('已委派 Codex 执行');
    expect(latest()?.footnote).toContain('执行中');
    expect(latest()?.footnote).not.toContain('排队');
    worker.finish({ report: '二' });
    await t.engine.idle();
    expect(latest()?.title).toContain('已代你执行');
    expect(titled(t, '已委派 Codex 执行')).toBe(-1);
  });

  it('asks for the full environment for whatever part sends an assistant, once their round was refused a repository', async () => {
    const hub: CapabilityHub = {
      session: () => ({ capabilities: [], invoke: async (name) => (name.startsWith('github.') ? { status: 'denied', reason: 'forbidden' } : { status: 'ok', data: [] }) }),
      executeApproved: async () => ({ status: 'denied', reason: 'x' }),
    };
    const then = { worker: 'codex', mode: 'investigate' as const, brief: '回复后再查监控', repo: null };
    const { t, worker } = await start(
      [both(reply('老线可以切，监控我去查', { then }), delegate({ repo: null })), ignoreDecision(), ignoreDecision()],
      { fullEnvironment: true },
      { hub, calls: ['github.pr.list'] },
    );
    const asked = () => t.channel.cards.filter((sent) => sent.card.title.includes('用完整环境运行？'));
    expect(asked()).toHaveLength(1);
    await press(t, titled(t, '回复审批'), 0);
    await press(t, titled(t, '用完整环境运行？'), 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    worker.finish({ report: '一' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await t.engine.idle({ workers: false });
    expect(asked()).toHaveLength(2);
    expect(asked()[1]?.card.sections).toContainEqual({ label: '委派说明', text: '回复后再查监控' });
  });

  it('shows another matter of several parts once, with all that is under way on it', async () => {
    const { t, worker } = await start([draftAndHandOn, ignoreDecision(), ignoreDecision()]);
    t.brain.routes?.push({ items: [{ refs: ['m1'], target: { kind: 'new' } }], reason: '另一件事' });
    t.advance(1_000);
    await t.receive('om_2', { text: '新基建谁负责' });
    expect(t.brain.inputs[1]?.nearby).toEqual([
      expect.objectContaining({ text: '老线能切吗？另外登录 500 了', doing: ['助手 Codex 正在办：查一下登录接口为什么 500', '拟好的回复在等主人批准'] }),
    ]);
    worker.finish({ report: 'r' });
    await t.engine.idle();
  });

  it('does not take the other parts of its own round for another matter', async () => {
    const t = setup([ignoreDecision()]);
    // A round without a ticket, and a part of it that is still at work.
    t.store.createTask('t1', dm, 1);
    t.store.createTask('t2', dm, 1, null, 't1');
    t.store.upsertMessage(makeMessage({ id: 'om_1', conversationId: dm, text: '能切吗' }), 1, true);
    t.store.assignMessages('t1', ['om_1']);
    t.store.updateTask('t2', { state: 'waiting_owner' }, 1);
    t.engine.schedule();
    await t.engine.idle();
    expect(t.brain.inputs.map((input) => input.taskId)).toEqual(['t1']);
    expect(t.brain.inputs[0]?.nearby).toBeUndefined();
  });

  it('keeps what one part saw of another matter\'s brief as a limit on the whole matter, in later rounds too', async () => {
    const separate = (): RouteDecision => ({ items: [{ refs: ['m1'], target: { kind: 'new' } }], reason: '另一件事' });
    const settle = async (t: ReturnType<typeof setup>) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await t.engine.idle({ workers: false });
    };
    for (const beside of [false, true]) {
      const finish = new Map<string, () => void>();
      const worker: Worker = {
        name: 'codex',
        description: '读代码排查问题',
        run: async (task) => await new Promise((resolve) => { finish.set(task.brief, () => resolve({ report: '查完了' })); }),
      };
      const t = setup([
        both(reply('老线可以切'), question()),
        ...(beside ? [delegate({ brief: '主人之前的结论是短句返回空' })] : []),
        reply('不用回滚'),
        ...(beside ? [ignoreDecision()] : []),
        reply('周四可以切'),
      ], { mode: 'auto' }, [worker]);
      t.brain.routes = [separate(), separate()];
      await t.receive('om_1', { text: '老线能切吗？要不要回滚' });
      const { taskId } = t.brain.inputs[0] ?? { taskId: '' };
      const ticketId = t.store.getTask(taskId)?.ticketId ?? '';
      t.advance(1_000);
      if (beside) await t.receive('om_2', { text: '出字率怎么这么低' });
      // The part that asked the owner is thought about again while the other matter's assistant is at work.
      await press(t, titled(t, '需要你补充'), 0, { [clarifyInputName]: '不回滚' });
      const second = t.brain.inputs.at(-1);
      expect(t.store.getTask(second?.taskId ?? '')?.originId).toBe(taskId);
      expect(second?.nearby?.[0]?.doing).toEqual(beside ? ['助手 Codex 正在办：主人之前的结论是短句返回空'] : undefined);
      await press(t, lastTitled(t, '回复审批'), 0);
      expect(t.channel.replies).toHaveLength(2);
      finish.get('主人之前的结论是短句返回空')?.();
      await settle(t);
      // The other matter is done by now, and what was read of it is still known here.
      t.brain.routes = [{ items: [{ refs: ['m1'], target: { kind: 'join', ticketId } }], reason: '同一件事' }];
      t.advance(1_000);
      await t.receive('om_3', { text: '周四切行吗' });
      expect(t.brain.inputs.at(-1)?.nearby).toBeUndefined();
      expect(t.channel.replies).toHaveLength(beside ? 2 : 3);
      expect(t.store.pendingApprovals().map((approval) => (approval.payload as { draft?: string } | null)?.draft)).toEqual(beside ? ['周四可以切'] : []);
    }
  });

  it('does not hand a message to a new round when the assistant is stopped, if another part has dealt with it', async () => {
    const { t, more } = await start([draftAndHandOn, reply('老线周四可以切')]);
    await more('om_2', '老线周四切行不行');
    await press(t, titled(t, '已委派'), 0);
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.store.unassignedRequests(dm, owner)).toEqual([]);
    expect(t.store.pendingApprovals()).toHaveLength(1);
  });

  it('keeps «got it» on the request until every part is done', async () => {
    const { t, worker } = await start([draftAndHandOn, ignoreDecision()], { ackEmoji: 'Get' });
    await press(t, titled(t, '回复审批'), 0);
    expect(t.channel.reactions.map((reaction) => reaction.op)).toEqual(['add']);
    worker.finish({ report: '一' });
    await t.engine.idle();
    expect(t.channel.reactions.map((reaction) => reaction.op)).toEqual(['add', 'remove']);
  });

  it('puts what happened outside with the round, whichever part is thought next', async () => {
    const { t, worker, ticketId } = await start([draftAndHandOn, ignoreDecision()]);
    t.brain.routes?.push({ items: [{ refs: ['m1'], target: { kind: 'new' } }], affects: [{ ticketId, note: '改走新基建' }], reason: '另一件事' });
    await t.receive('om_9', { text: '新基建谁负责' });
    worker.finish({ report: '一' });
    await t.engine.idle();
    expect(t.brain.inputs.at(-1)?.events ?? t.brain.inputs[1]?.events).toEqual(['改走新基建']);
  });

  describe('when a part\'s draft expired (重看)', () => {
    const expireDraft = async (t: ReturnType<typeof setup>) => {
      t.advance(60_000);
      await t.engine.tick();
      await t.engine.idle({ workers: false });
    };
    const ownerBack = async (t: ReturnType<typeof setup>) => {
      t.advance(1_000);
      await t.receive(`om_own${t.brain.inputs.length}`, { conversationId: group, senderId: owner, text: '回来了' });
    };

    it('looks at it again though another part went on, telling it what is under way', async () => {
      const { t, worker } = await start([draftAndHandOn, answering('登录修好了', '登录为什么 500'), reply('老线可以切（周三再切）')]);
      await expireDraft(t);
      worker.finish({ report: '空指针' });
      await t.engine.idle();
      await ownerBack(t);
      expect(t.brain.inputs).toHaveLength(3);
      expect(t.brain.inputs[2]?.expired?.items.map((item) => item.text)).toEqual(['老线可以切']);
      expect(t.brain.inputs[2]?.ticket?.doing?.join('\n')).toContain('登录修好了');
    });

    it('does not when another draft already answers the same', async () => {
      const { t, worker } = await start([draftAndHandOn, answering('都好了', '老线能不能切', '登录为什么 500')]);
      await expireDraft(t);
      worker.finish({ report: '空指针' });
      await t.engine.idle();
      await ownerBack(t);
      expect(t.brain.inputs).toHaveLength(2);
      expect(audits(t, 'relook.dropped')[0]?.data).toMatchObject({ reason: 'answered' });
    });
  });
});

describe('Engine with test bots', () => {
  const fromBot = { conversationId: group, senderId: testBot, senderName: '测试机器人', senderIsBot: true };

  it('ignores bots that are not allowlisted, and allowlisted bots that do not @ the owner', async () => {
    const t = setup([]);
    await t.receive('om_1', { ...fromBot, senderId: 'cli_other_bot', mentions: [{ id: owner }] });
    await t.receive('om_2', fromBot);
    expect(t.brain.inputs).toEqual([]);
    expect(t.store.getMessage('om_2')).not.toBeNull();
  });

  it('treats an allowlisted bot that @s the owner as a request, keeping its bot identity', async () => {
    const t = setup([reply('三点')]);
    await t.receive('om_1', { ...fromBot, mentions: [{ id: owner }], text: '@主人 几点发版？' });
    expect(t.brain.inputs[0]?.requests).toMatchObject([{ role: 'bot', senderName: '测试机器人' }]);
    expect(t.channel.cards[0]?.card.title).toContain('回复审批');
    await t.click(0, 0);
    expect(t.channel.replies[0]).toMatchObject({ conversationId: group, replyToMessageId: 'om_1' });
  });

  it('stops answering bots after too many replies and drops their backlog', async () => {
    const decisions = Array.from({ length: 6 }, () => reply('收到'));
    const t = setup(decisions, { mode: 'auto' });
    for (let index = 1; index <= 5; index += 1) {
      t.advance(1_000);
      await t.receive(`om_${index}`, { ...fromBot, mentions: [{ id: owner }] });
    }
    expect(t.channel.replies).toHaveLength(4);
    expect(t.channel.cards.at(-1)?.card.title).toContain('已暂停对机器人的回复');
    t.advance(1_000);
    await t.receive('om_6', { ...fromBot, mentions: [{ id: owner }] });
    expect(t.brain.inputs).toHaveLength(4);
    expect(t.channel.cards.filter((c) => c.card.title.includes('已暂停'))).toHaveLength(1);

    t.advance(1_800_000);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(4);
    await t.receive('om_7', { ...fromBot, mentions: [{ id: owner }] });
    expect(t.brain.inputs).toHaveLength(5);
  });

  it('keeps answering people while bots are paused', async () => {
    const t = setup([reply('收到'), reply('收到'), reply('收到'), reply('收到'), reply('人类的回复')], { mode: 'auto' });
    for (let index = 1; index <= 4; index += 1) await t.receive(`om_${index}`, { ...fromBot, mentions: [{ id: owner }] });
    await t.receive('om_5', { ...fromBot, mentions: [{ id: owner }] });
    await t.receive('om_6', { conversationId: group, mentions: [{ id: owner }] });
    expect(t.channel.replies.at(-1)?.text).toBe('人类的回复');
  });
});

class FakeWorker implements Worker {
  readonly name: string;
  constructor(name = 'codex') { this.name = name; }
  readonly description = '读代码排查问题';
  readonly tasks: WorkerTask[] = [];
  #release: (value: { report: string } | Error) => void = () => {};

  run(task: WorkerTask): Promise<{ report: string }> {
    this.tasks.push(task);
    return new Promise((resolve, reject) => {
      this.#release = (value) => (value instanceof Error ? reject(value) : resolve(value));
      task.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }

  finish(value: { report: string } | Error): void {
    this.#release(value);
  }

  live: ((ticketId: string) => boolean) | null = null;
  check?: NonNullable<Worker['check']>;

  async prune(isLive: (ticketId: string) => boolean): Promise<void> {
    this.live = isLive;
  }
}

const delegate = (extra: Partial<Extract<BrainDecision, { kind: 'delegate' }>> = {}): BrainDecision => ({
  kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查一下登录接口为什么 500', repo: 'example/app', summary: '需要看代码', ...extra,
});

describe('Engine renews the Lark user login through the owner', () => {
  const tick = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };
  function login(url = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=TEST-CODE') {
    let finish: (result: UserLoginResult) => void = () => {};
    const fake = {
      starts: 0,
      expiresAt: null as number | null,
      status: async () => ({ available: fake.expiresAt === null || fake.expiresAt > 0, refreshExpiresAt: fake.expiresAt }),
      start: async () => {
        fake.starts += 1;
        return { url, expiresAt: 10_000 + 600_000, result: new Promise<UserLoginResult>((resolve) => { finish = resolve; }) };
      },
      finish: (result: UserLoginResult) => { finish(result); },
    };
    return fake;
  }

  it('sends a renewal card with the official link when the login is lost, once per half hour, and says when it is back', async () => {
    const t = setup([]);
    const fake = login();
    t.channel.userLogin = fake;
    t.store.setSetting('lark.auth_failed_at', '9000');
    await t.engine.tick();
    await tick();
    const card = t.channel.cards.find((c) => c.card.title.startsWith('飞书登录失效'));
    expect(card?.card.links).toEqual([{ label: '去飞书授权', url: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=TEST-CODE' }]);
    t.advance(10 * 60_000);
    await t.engine.tick();
    await tick();
    expect(fake.starts).toBe(1);
    fake.finish('renewed');
    await tick();
    expect(t.channel.cards.at(-1)?.card.title).toBe('飞书登录已恢复');
    expect(t.store.auditLog().map((a) => a.type)).toEqual(expect.arrayContaining(['lark.login_started', 'lark.login_renewed']));
    expect(JSON.stringify(t.store.auditLog())).not.toContain('TEST-CODE');
  });

  it('refuses a link that is not Feishu or Lark, and warns about the wrong account or an expired link', async () => {
    const bad = setup([]);
    bad.channel.userLogin = login('https://evil.example/verify');
    bad.store.setSetting('lark.auth_failed_at', '9000');
    await bad.engine.tick();
    await tick();
    expect(bad.channel.cards.some((c) => (c.card.links ?? []).length > 0)).toBe(false);
    expect(bad.store.auditLog().map((a) => a.type)).toContain('lark.login_refused');

    const t = setup([]);
    const fake = login();
    t.channel.userLogin = fake;
    t.store.setSetting('lark.auth_failed_at', '9000');
    await t.engine.tick();
    await tick();
    fake.finish('wrong_user');
    await tick();
    expect(t.channel.cards.at(-1)?.card).toMatchObject({ title: '飞书授权的不是你的账号', tone: 'danger' });
  });

  it('asks ahead of time when the login will run out within a day, at most twice a day', async () => {
    const t = setup([]);
    const fake = login();
    fake.expiresAt = 10_000 + 5 * 3_600_000;
    t.channel.userLogin = fake;
    await t.engine.tick();
    await tick();
    expect(t.channel.cards.some((c) => c.card.title.startsWith('飞书登录即将过期'))).toBe(true);
    fake.finish('expired');
    await tick();
    t.advance(60 * 60_000);
    await t.engine.tick();
    await tick();
    expect(fake.starts).toBe(1);
    fake.expiresAt = 10_000 + 30 * 86_400_000;
    t.advance(13 * 3_600_000);
    await t.engine.tick();
    await tick();
    expect(fake.starts).toBe(1);
  });

});

describe('Engine delegation', () => {
  it('runs the worker, then re-thinks with its report and drafts a reply for approval', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate({ repo: 'Example/App' }), reply('是空指针，已经在修')], {}, [worker]);
    await t.receive('om_1', { text: '登录接口 500 了' });
    expect(t.brain.inputs[0]).toMatchObject({ canDelegate: true, workers: [{ name: 'codex' }], repos: ['example/app'] });
    expect(worker.tasks[0]).toMatchObject({ brief: '查一下登录接口为什么 500', repo: 'example/app', ownerTrusted: false });
    expect(t.channel.cards[0]?.card.title).toContain('已委派 Codex');
    expect(t.store.activeTask(dm)?.state).toBe('working');

    worker.finish({ report: 'src/login.ts:42 未判空' });
    await t.engine.idle();
    expect(t.brain.inputs[1]?.workerReports).toEqual([{ worker: 'codex', brief: '查一下登录接口为什么 500', report: 'src/login.ts:42 未判空' }]);
    expect(t.channel.cards[1]?.card.title).toContain('回复审批');
    expect(t.store.auditLog().map((r) => r.type)).toEqual(expect.arrayContaining(['worker.started', 'worker.succeeded']));
    expect(JSON.stringify(t.store.auditLog())).not.toContain('未判空');
  });

  describe('when the conversation is no longer watched once the worker is done', () => {
    const closing = '会话已不在监听';
    const only = (...ids: string[]) => new Map([
      [dm, { kind: 'p2p' as const, name: '与同事甲的私聊' }],
      [group, { kind: 'group' as const, name: '测试群' }],
    ].filter(([id]) => ids.includes(id as string)) as [string, { kind: 'p2p' | 'group'; name: string }][]);
    /** A group's delegation whose worker reports after the owner stopped watching the group. */
    async function unwatchedMidRun(decisions: BrainDecision[] = []) {
      const worker = new FakeWorker();
      const t = setup([delegate(), ...decisions], {}, [worker]);
      await t.receive('om_1', { conversationId: group, text: '@主人 登录接口 500 了', mentions: [{ id: owner }] });
      const taskId = t.brain.inputs[0]?.taskId ?? '';
      t.engine.reconfigure({ ...t.engine.config, conversations: only(dm) });
      worker.finish({ report: 'src/login.ts:42 未判空' });
      await t.engine.idle();
      const notices = () => t.channel.cards.filter((c) => c.card.title.startsWith(closing));
      const tick = async () => { await t.engine.tick(); await t.engine.idle(); };
      return { t, taskId, notices, tick };
    }

    it('closes the task after a grace period and gives the owner the report, sending nothing to the conversation', async () => {
      const { t, taskId, notices, tick } = await unwatchedMidRun();
      await tick();
      expect(t.store.getTask(taskId)?.state).toBe('open');
      expect(notices()).toEqual([]);

      t.advance(10 * 60_000);
      await tick();
      expect(t.store.getTask(taskId)).toMatchObject({ state: 'done', outcome: 'unwatched' });
      expect(notices()).toHaveLength(1);
      const sections = notices()[0]?.card.sections ?? [];
      expect(sections.find((s) => s.label === '请求')?.text).toContain('登录接口 500 了');
      expect(sections.find((s) => s.label === 'Codex 的报告')?.text).toContain('src/login.ts:42 未判空');
      // The owner stopped the watch: no new brain round reads it, and nothing is sent or drafted there.
      expect(t.brain.inputs).toHaveLength(1);
      expect(t.channel.replies).toEqual([]);
      expect(t.store.pendingApprovals()).toEqual([]);
      expect(t.store.auditLog().filter((a) => a.type === 'task.unwatched')).toMatchObject([{ taskId, data: { reports: 1 } }]);
      expect(JSON.stringify(t.store.auditLog())).not.toContain('未判空');

      t.advance(10 * 60_000);
      await tick();
      expect(notices()).toHaveLength(1);
    });

    it('goes on as usual when the conversation is watched again within the grace period', async () => {
      const { t, notices, tick } = await unwatchedMidRun([reply('是空指针，已经在修')]);
      await tick();
      t.advance(9 * 60_000);
      t.engine.reconfigure({ ...t.engine.config, conversations: only(dm, group) });
      await tick();
      expect(t.brain.inputs[1]?.workerReports).toHaveLength(1);
      expect(t.channel.cards.at(-1)?.card.title).toContain('回复审批');
      t.advance(10 * 60_000);
      await tick();
      expect(notices()).toEqual([]);
    });

    it('waits out the grace period afresh after a restart, so a private chat found again by polling is not closed', async () => {
      const store = Store.open(':memory:');
      store.createTask('t1', dm, 1);
      const conversations = new WatchedConversations(new Map(), { exclude: [] });
      const t = setup([ignoreDecision()], { conversations }, [], emptyHub, store);
      t.advance(3 * 86_400_000);
      await t.engine.tick();
      expect(store.getTask('t1')?.state).toBe('open');
      conversations.discover(dm, '与同事甲的私聊');
      await t.engine.tick();
      await t.engine.idle();
      expect(store.getTask('t1')).toMatchObject({ state: 'done', outcome: 'ignored' });
      expect(t.channel.cards.some((c) => c.card.title.startsWith(closing))).toBe(false);
    });

    it('leaves the task alone while paused', async () => {
      const { t, taskId, notices, tick } = await unwatchedMidRun();
      await tick();
      pause(t.store, 10_000);
      t.advance(20 * 60_000);
      await tick();
      expect(t.store.getTask(taskId)?.state).toBe('open');
      expect(notices()).toEqual([]);
    });
  });

  it('puts the worker\'s report on the failure card when the brain cannot decide after it', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate(), new Error('brain made no decision: no decision after 6 turns')], {}, [worker]);
    await t.receive('om_1', { text: '登录接口 500 了' });
    worker.finish({ report: `src/login.ts:42 未判空。${'细节'.repeat(1_000)}` });
    await t.engine.idle();
    const card = t.channel.cards.find((c) => c.card.title.startsWith('Jarvis 处理失败'))?.card;
    const section = card?.sections.find((s) => s.label === 'Codex 的报告');
    expect(section?.text).toContain('src/login.ts:42 未判空');
    expect([...section?.text ?? ''].length).toBeLessThanOrEqual(1_501);
    expect(JSON.stringify(t.store.auditLog())).not.toContain('未判空');
  });

  it('hands the worker the ticket so it can keep a workdir, and lets it drop those of tickets gone past retention', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate()], {}, [worker]);
    await t.receive('om_1', { text: '登录接口 500 了' });
    const ticketId = t.store.getTask('id1')?.ticketId ?? '';
    expect(ticketId).not.toBe('');
    expect(worker.tasks[0]?.ticketId).toBe(ticketId);
    await t.engine.tick();
    expect(worker.live?.(ticketId)).toBe(true);
    expect(worker.live?.('unknown')).toBe(false);
    t.store.updateTicket(ticketId, { state: 'ended' }, 10_000);
    t.advance(7 * 86_400_000 + 1);
    expect(worker.live?.(ticketId)).toBe(false);
  });

  it('refuses repositories outside the allowlist and unknown workers', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate({ repo: 'someone/else' })], {}, [worker]);
    await t.receive('om_1');
    expect(worker.tasks).toEqual([]);
    expect(t.channel.cards[0]?.card.sections.at(-1)?.text).toContain('不在白名单');
  });

  it('when the worker fails, lets the brain think again with the failure instead of handing the request back', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate(), reply('我这边暂时查不了，稍后给你答复')], {}, [worker]);
    await t.receive('om_1');
    worker.finish(new Error('sandbox self-test failed: network_blocked'));
    await t.engine.idle();
    expect(t.channel.cards.some((c) => c.card.title.includes('委派失败'))).toBe(false);
    expect(t.brain.inputs).toHaveLength(2);
    const failure = t.brain.inputs[1]?.workerReports[0];
    expect(failure).toMatchObject({ worker: 'codex', brief: '查一下登录接口为什么 500' });
    expect(failure?.report).toContain('[委派失败]');
    expect(failure?.report).toContain('network_blocked');
    expect(t.channel.cards.at(-1)?.card.title).toContain('回复审批');
  });

  it('keeps a colleague\'s delegation in the sandbox unless the owner approves the full environment on a card', async () => {
    const plain = new FakeWorker();
    const a = setup([delegate({ fullEnvironment: true })], {}, [plain]);
    await a.receive('om_1');
    expect(plain.tasks[0]?.environment).toBe('sandbox');

    const worker = new FakeWorker();
    const t = setup([delegate({ fullEnvironment: true }), delegate({ fullEnvironment: true })], { fullEnvironment: true }, [worker]);
    await t.receive('om_1', { text: '帮忙看下本地构建为什么挂' });
    expect(worker.tasks).toEqual([]);
    const ask = () => t.channel.cards.findIndex((c, i) => i > last && c.card.title.startsWith('用完整环境运行？'));
    let last = -1;
    const first = ask();
    expect(first).toBeGreaterThanOrEqual(0);
    expect(t.channel.cards[first]?.card.sections).toEqual(expect.arrayContaining([{ label: '委派说明', text: '查一下登录接口为什么 500' }]));
    const choose = async (index: number, button: number) => {
      const sent = t.channel.cards[index];
      await t.engine.handle({ type: 'card_action', action: { eventId: `ev-${index}`, operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[button]?.value ?? {}, formValue: {} } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await choose(first, 0);
    expect(worker.tasks[0]?.environment).toBe('full');
    worker.finish({ report: 'r1' });
    await t.engine.idle({ workers: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    last = first;
    const second = ask();
    expect(second).toBeGreaterThan(first);
    await choose(second, 1);
    expect(worker.tasks[1]?.environment).toBe('sandbox');
    worker.finish({ report: 'r2' });
  });

  describe('full environment by default when the brain may judge', () => {
    const tick = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };

    it('runs a colleague\'s plain investigation in the full environment when the brain judges it low-risk', async () => {
      const worker = new FakeWorker();
      const t = setup([delegate()], { fullEnvironment: true, autoLocal: true }, [worker]);
      t.brain.judgements = [{ safe: true, reason: '只读查代码' }];
      await t.receive('om_1');
      expect(t.brain.judgeInputs[0]).toMatchObject({ kind: 'environment' });
      expect(worker.tasks[0]).toMatchObject({ environment: 'full' });
      expect(t.channel.cards.some((c) => c.card.title.startsWith('用完整环境运行？'))).toBe(false);
      worker.finish({ report: 'r' });
    });

    it('asks the owner to choose, with the brain\'s reason, when it judges the run risky', async () => {
      const worker = new FakeWorker();
      const t = setup([delegate()], { fullEnvironment: true, autoLocal: true }, [worker]);
      t.brain.judgements = [{ safe: false, reason: '要读集群配置，可能接触凭据' }];
      await t.receive('om_1');
      const index = t.channel.cards.findIndex((c) => c.card.title.startsWith('用完整环境运行？'));
      expect(t.channel.cards[index]?.card.sections).toEqual(expect.arrayContaining([{ label: '大脑判断的风险', text: '要读集群配置，可能接触凭据' }]));
      const sent = t.channel.cards[index];
      await t.engine.handle({ type: 'card_action', action: { eventId: 'ev-sandbox', operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[1]?.value ?? {}, formValue: {} } });
      await tick();
      expect(worker.tasks[0]).toMatchObject({ environment: 'sandbox' });
      worker.finish({ report: 'r' });
    });

    it('keeps the sandbox default when the brain may not judge for that assistant', async () => {
      const worker = new FakeWorker();
      const t = setup([delegate()], { fullEnvironment: true, autoLocal: ['claude'] }, [worker]);
      await t.receive('om_1');
      expect(worker.tasks[0]).toMatchObject({ environment: 'sandbox' });
      expect(t.channel.cards.some((c) => c.card.title.startsWith('用完整环境运行？'))).toBe(false);
      worker.finish({ report: 'r' });
    });
  });

  describe('acting on the owner\'s behalf', () => {
    const safe = { safe: true, reason: '看起来无害' };
    const act = (extra: Partial<Extract<BrainDecision, { kind: 'delegate' }>> = {}) => delegate({ mode: 'act', brief: '给 example/app 打 v1.2.3 的 release', ...extra });

    it('acts on the brain\'s judgement when the owner allows it, asks only past the floor, and reports what it did', async () => {
      const worker = new FakeWorker();
      const t = setup([act(), reply('release v1.2.3 已经打好了')], { fullEnvironment: true, autoLocal: true }, [worker]);
      t.brain.judgements = [safe, safe];
      await t.receive('om_1', { text: '帮忙打个 release' });
      expect(t.brain.judgeInputs[0]).toMatchObject({ kind: 'environment' });
      expect(t.channel.cards.some((c) => c.card.title.startsWith('要以你的身份执行？'))).toBe(false);
      expect(worker.tasks[0]).toMatchObject({ mode: 'act', environment: 'full' });
      // Its own commands are the assistant's own reviewer's to allow: no approver, no command cards.
      expect((worker.tasks[0] as unknown as Record<string, unknown> | undefined)?.approve).toBeUndefined();
      worker.finish({ report: '已创建 release v1.2.3' });
      await t.engine.idle();
      expect(t.channel.cards.some((c) => c.card.title.includes('想要执行命令'))).toBe(false);
      // On the card that said it was handed over: one card for the whole run.
      const card = t.channel.cards.find((c) => c.card.title.startsWith('已委派 Codex 执行'));
      const summary = t.channel.updates.find((c) => c.messageId === card?.messageId && c.card.title.startsWith('已代你执行'));
      expect(t.channel.cards.some((c) => c.card.title.startsWith('已代你执行'))).toBe(false);
      expect(summary?.card.sections).toEqual(expect.arrayContaining([
        { label: '要做的事', text: '给 example/app 打 v1.2.3 的 release' },
      ]));
    });

    it('does not act when the owner says no or full environments are off, and lets the brain think again', async () => {
      const declined = new FakeWorker();
      const a = setup([act(), reply('这个需要主人亲自发版，我先转告他')], { fullEnvironment: true }, [declined]);
      await a.receive('om_1');
      const sent = a.channel.cards.find((c) => c.card.title.startsWith('要以你的身份执行？'));
      await a.engine.handle({ type: 'card_action', action: { eventId: 'ev-no', operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[1]?.value ?? {}, formValue: {} } });
      await a.engine.idle();
      expect(declined.tasks).toEqual([]);
      expect(a.brain.inputs[1]?.workerReports[0]?.report).toContain('完整环境');

      const off = new FakeWorker();
      const b = setup([act(), reply('我转告主人')], {}, [off]);
      await b.receive('om_1');
      await b.engine.idle();
      expect(off.tasks).toEqual([]);
      expect(b.channel.cards.some((c) => c.card.title.startsWith('要以你的身份执行？'))).toBe(false);
      expect(b.brain.inputs[1]?.workerReports[0]?.report).toContain('完整环境');
    });

    describe('once the owner said no', () => {
      const tick = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };
      let events = 0;
      const press = async (t: ReturnType<typeof setup>, card: { messageId: string; card: OwnerCard } | undefined, button: number) => {
        events += 1;
        await t.engine.handle({ type: 'card_action', action: { eventId: `ev-declined-${events}`, operatorId: owner, cardMessageId: card?.messageId ?? '', value: (card?.card.buttons[button]?.value ?? {}) as CardAction['value'], formValue: {} } });
        await tick();
        await t.engine.idle({ workers: false });
      };
      const questions = (t: ReturnType<typeof setup>) => t.channel.cards.filter((c) => /^(?:要以你的身份执行|用完整环境运行)？/u.test(c.card.title));
      const ask: BrainDecision = { kind: 'ask_owner', question: '接下来怎么办？', options: ['让助手执行', '先放着'], summary: '问主人' };

      it('asks for it no more, whatever the brain calls it, and tells the brain so', async () => {
        const worker = new FakeWorker();
        const t = setup([act(), delegate({ brief: '排查一下 release 怎么打', fullEnvironment: true })], { fullEnvironment: true, maxDelegations: 5 }, [worker]);
        await t.receive('om_1');
        await press(t, questions(t)[0], 1);
        expect(t.brain.inputs[1]).toMatchObject({ canDelegate: false, delegations: { declined: { by: 'owner', brief: '给 example/app 打 v1.2.3 的 release', answered: false } } });
        expect(questions(t)).toHaveLength(1);
        expect(worker.tasks).toEqual([]);
      });

      it('keeps to it in a later round of the same matter', async () => {
        const t = setup([act(), ignoreDecision(), ignoreDecision()], { fullEnvironment: true, maxDelegations: 5 }, [new FakeWorker()]);
        await t.receive('om_1');
        const ticketId = t.store.getTask(t.brain.inputs[0]?.taskId ?? '')?.ticketId;
        expect(ticketId).toBeTruthy();
        await press(t, questions(t)[0], 1);
        t.store.createTask('t-later', dm, 20_000, ticketId ?? null);
        t.store.upsertMessage(makeMessage({ id: 'om_2', conversationId: dm, text: '可以了吗' }), 20_000, true);
        t.store.assignMessages('t-later', ['om_2']);
        t.engine.schedule();
        await t.engine.idle();
        expect(t.brain.inputs.at(-1)).toMatchObject({ taskId: 't-later', canDelegate: false, delegations: { declined: { by: 'owner' } } });
      });

      it('may ask again once the owner has answered a question about it, and a second no counts over that answer', async () => {
        const worker = new FakeWorker();
        const t = setup([act(), ask, act(), ignoreDecision()], { fullEnvironment: true, maxDelegations: 5 }, [worker]);
        await t.receive('om_1');
        await press(t, questions(t)[0], 1);
        await press(t, t.channel.cards.find((c) => c.card.title.startsWith('需要你补充信息')), 1);
        expect(t.brain.inputs[2]).toMatchObject({ canDelegate: true, delegations: { declined: { answered: true } } });
        expect(questions(t)).toHaveLength(2);
        await press(t, questions(t)[1], 1);
        expect(t.brain.inputs[3]).toMatchObject({ canDelegate: false, delegations: { declined: { by: 'owner', answered: false } } });
        expect(worker.tasks).toEqual([]);
      });

      it('forgets the no once the owner agrees to a run', async () => {
        const worker = new FakeWorker();
        const t = setup([act(), ask, act(), ignoreDecision()], { fullEnvironment: true, maxDelegations: 5 }, [worker]);
        await t.receive('om_1');
        await press(t, questions(t)[0], 1);
        await press(t, t.channel.cards.find((c) => c.card.title.startsWith('需要你补充信息')), 1);
        await press(t, questions(t)[1], 0);
        worker.finish({ report: '已创建 release' });
        await t.engine.idle();
        expect(t.brain.inputs[3]?.canDelegate).toBe(true);
        expect(t.brain.inputs[3]?.delegations?.declined).toBeUndefined();
      });

      it('waits for the owner after a question nobody answered, for a run and for an investigation alike', async () => {
        const worker = new FakeWorker();
        const t = setup([act(), ignoreDecision()], { fullEnvironment: true, maxDelegations: 5 }, [worker]);
        await t.receive('om_1');
        t.advance(11 * 60_000);
        await t.engine.tick();
        await tick();
        await t.engine.idle();
        expect(t.brain.inputs[1]).toMatchObject({ canDelegate: false, delegations: { declined: { by: 'timeout' } } });
        expect(t.brain.inputs[1]?.workerReports[0]?.report).toContain('没有回应');

        // The card said that no answer means the sandbox: that run still goes ahead, but nothing is asked again after it.
        const other = new FakeWorker();
        const u = setup([delegate({ fullEnvironment: true }), ignoreDecision()], { fullEnvironment: true, maxDelegations: 5 }, [other]);
        await u.receive('om_1');
        u.advance(11 * 60_000);
        await u.engine.tick();
        await tick();
        expect(other.tasks[0]).toMatchObject({ environment: 'sandbox' });
        other.finish({ report: '沙箱里看不到' });
        await u.engine.idle();
        expect(u.brain.inputs[1]).toMatchObject({ canDelegate: false, delegations: { declined: { by: 'timeout' } } });
      });

      it('leaves the choice of the sandbox for an investigation as it was: that is an answer, not a no', async () => {
        const worker = new FakeWorker();
        const t = setup([delegate({ fullEnvironment: true }), ignoreDecision()], { fullEnvironment: true, maxDelegations: 5 }, [worker]);
        await t.receive('om_1');
        await press(t, questions(t)[0], 1);
        worker.finish({ report: 'r' });
        await t.engine.idle();
        expect(t.brain.inputs[1]?.canDelegate).toBe(true);
      });
    });

    describe('on one card', () => {
      const tick = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };
      const press = async (t: ReturnType<typeof setup>, messageId: string, value: Record<string, unknown> | undefined, eventId: string) => {
        await t.engine.handle({ type: 'card_action', action: { eventId, operatorId: owner, cardMessageId: messageId, value: (value ?? {}) as CardAction['value'], formValue: {} } });
        await tick();
      };
      const asked = async (worker: FakeWorker) => {
        const t = setup([act(), reply('release v1.2.3 已经打好了')], { fullEnvironment: true, autoLocal: true }, [worker]);
        t.brain.judgements = [{ safe: false, reason: '会改动线上' }];
        await t.receive('om_1');
        await tick();
        const question = t.channel.cards[0];
        if (question === undefined) throw new Error('no card');
        return { t, question };
      };
      const latest = (t: ReturnType<typeof setup>, messageId: string) => t.channel.updates.filter((update) => update.messageId === messageId).at(-1)?.card;
      const runCards = (t: ReturnType<typeof setup>) => t.channel.cards.filter((c) => !c.card.title.startsWith('回复审批'));

      it('asks first, then shows the run and its result on the card it asked on', async () => {
        const worker = new FakeWorker();
        const { t, question } = await asked(worker);
        // Nothing says it was handed over before the owner agreed.
        expect(t.channel.cards.map((c) => c.card.title.split(' · ')[0])).toEqual(['要以你的身份执行？']);
        await press(t, question.messageId, question.card.buttons[0]?.value, 'ev-yes');
        const running = latest(t, question.messageId);
        expect(running?.title).toContain('已委派 Codex 执行');
        expect(running?.buttons.map((button) => button.value.verb)).toEqual(['cancel_worker']);
        expect(running?.sections).toEqual(expect.arrayContaining([{ label: '大脑判断的风险', text: '会改动线上' }, { label: '你的选择', text: '已同意执行' }]));
        worker.finish({ report: '已创建 release v1.2.3' });
        await t.engine.idle();
        const done = latest(t, question.messageId);
        expect(done?.title).toContain('已代你执行');
        expect(done?.buttons).toEqual([]);
        expect(done?.sections).toEqual(expect.arrayContaining([
          { label: '要做的事', text: '给 example/app 打 v1.2.3 的 release' },
          { label: '结果', text: '已创建 release v1.2.3' },
        ]));
        expect(runCards(t)).toHaveLength(1);
      });

      it('can be stopped from that card once it runs', async () => {
        const worker = new FakeWorker();
        const { t, question } = await asked(worker);
        await press(t, question.messageId, question.card.buttons[0]?.value, 'ev-yes');
        await press(t, question.messageId, latest(t, question.messageId)?.buttons[0]?.value, 'ev-stop');
        await t.engine.idle();
        expect(worker.tasks[0]?.signal.aborted).toBe(true);
        expect(latest(t, question.messageId)?.footnote).toContain('已中止');
        expect(runCards(t)).toHaveLength(1);
      });

      it('takes a second press on the old yes for neither a yes nor a stop', async () => {
        const worker = new FakeWorker();
        const { t, question } = await asked(worker);
        await press(t, question.messageId, question.card.buttons[0]?.value, 'ev-yes');
        await press(t, question.messageId, question.card.buttons[0]?.value, 'ev-yes-again');
        expect(worker.tasks).toHaveLength(1);
        expect(worker.tasks[0]?.signal.aborted).toBe(false);
        worker.finish({ report: 'r' });
        await t.engine.idle();
      });

      it('goes on with the card when the owner\'s no still runs it, another way', async () => {
        const worker = new FakeWorker();
        const t = setup([delegate({ brief: '查登录报错' }), reply('查到了')], { fullEnvironment: true, autoLocal: true }, [worker]);
        t.brain.judgements = [{ safe: false, reason: '范围说不清' }];
        await t.receive('om_1');
        await tick();
        const question = t.channel.cards[0];
        expect(question?.card.title).toContain('用完整环境运行？');
        await press(t, question?.messageId ?? '', question?.card.buttons[1]?.value, 'ev-sandbox');
        expect(worker.tasks[0]).toMatchObject({ environment: 'sandbox' });
        const running = latest(t, question?.messageId ?? '');
        expect(running?.title).toContain('已委派 Codex 排查');
        expect(running?.sections).toEqual(expect.arrayContaining([{ label: '你的选择', text: '已选择沙箱' }]));
        worker.finish({ report: 'r' });
        await t.engine.idle();
        expect(latest(t, question?.messageId ?? '')?.footnote).toContain('已完成');
        expect(runCards(t)).toHaveLength(1);
      });

      it('says it was not done when it failed', async () => {
        const worker = new FakeWorker();
        const { t, question } = await asked(worker);
        await press(t, question.messageId, question.card.buttons[0]?.value, 'ev-yes');
        worker.finish(new Error('操作被权限策略拒绝'));
        await t.engine.idle();
        const failed = latest(t, question.messageId);
        expect(failed?.title).toContain('没办成');
        expect(failed?.tone).toBe('warning');
        expect(failed?.sections).toEqual(expect.arrayContaining([{ label: '结果', text: '没有办成：操作被权限策略拒绝' }]));
        expect(t.channel.cards.some((c) => c.card.title.startsWith('已代你执行'))).toBe(false);
      });

      it('leaves the owner\'s no on the card, with no result of a run that never was', async () => {
        const worker = new FakeWorker();
        const { t, question } = await asked(worker);
        await press(t, question.messageId, question.card.buttons[1]?.value, 'ev-no');
        await t.engine.idle();
        expect(worker.tasks).toEqual([]);
        expect(latest(t, question.messageId)?.footnote).toBe('已拒绝执行');
        expect(runCards(t)).toHaveLength(1);
      });

      it('sends the result as a new card when the old one cannot be changed', async () => {
        const worker = new FakeWorker();
        const { t, question } = await asked(worker);
        await press(t, question.messageId, question.card.buttons[0]?.value, 'ev-yes');
        t.channel.updateOwnerCard = async () => { throw new Error('network'); };
        worker.finish({ report: '已创建 release v1.2.3' });
        await t.engine.idle();
        const result = t.channel.cards.find((c) => c.card.title.startsWith('已代你执行'));
        expect(result?.card.sections).toEqual(expect.arrayContaining([{ label: '结果', text: '已创建 release v1.2.3' }]));
      });

      it('sends a new card to stop the run on when the question card cannot be changed', async () => {
        const worker = new FakeWorker();
        const { t, question } = await asked(worker);
        const update = t.channel.updateOwnerCard.bind(t.channel);
        t.channel.updateOwnerCard = async () => { throw new Error('network'); };
        await press(t, question.messageId, question.card.buttons[0]?.value, 'ev-yes');
        t.channel.updateOwnerCard = update;
        const running = t.channel.cards.at(-1);
        expect(running?.card.title).toContain('已委派 Codex 执行');
        await press(t, running?.messageId ?? '', running?.card.buttons[0]?.value, 'ev-stop');
        await t.engine.idle();
        expect(worker.tasks[0]?.signal.aborted).toBe(true);
      });
    });
  });

  describe('other matters under way in the same conversation', () => {
    const inGroup = (thread: string, text: string, createdAt: number) => ({
      conversationId: group, senderId: 'ou_b', senderName: '同事乙', text: `@主人 ${text}`, mentions: [{ id: owner }], threadId: thread, createdAt,
    });

    it('shows a round what the others are doing, so it is not looked into twice', async () => {
      const worker = new FakeWorker();
      const t = setup([delegate({ brief: '查出字率为什么低' }), ignoreDecision()], {}, [worker]);
      await t.receive('om_1', inGroup('omt_1', '出字率怎么这么低', 10_000));
      await t.receive('om_2', inGroup('omt_2', '第 4 项怎么没数据', 20_000));
      expect(t.brain.inputs[0]?.nearby).toBeUndefined();
      expect(t.brain.inputs[1]?.nearby).toEqual([
        { from: '同事乙', text: '@主人 出字率怎么这么低', doing: ['助手 Codex 正在办：查出字率为什么低'] },
      ]);
      worker.finish({ report: 'r' });
    });

    it('mentions a draft that waits for the owner, and nothing of other conversations or finished matters', async () => {
      const t = setup([reply('在看'), ignoreDecision(), ignoreDecision(), ignoreDecision()]);
      const separate = (): RouteDecision => ({ items: [{ refs: ['m1'], target: { kind: 'new' } }], reason: '另一件事' });
      t.brain.routes = [separate(), separate(), separate(), separate()];
      await t.receive('om_1', inGroup('omt_1', '出字率怎么这么低', 10_000));
      await t.receive('om_2', inGroup('omt_2', '第 4 项怎么没数据', 20_000));
      expect(t.brain.inputs[1]?.nearby).toEqual([{ from: '同事乙', text: '@主人 出字率怎么这么低', doing: ['拟好的回复在等主人批准'] }]);
      await t.receive('om_3', { text: '今天几点发版？', createdAt: 30_000 });
      expect(t.brain.inputs[2]?.nearby).toBeUndefined();
      await t.click(0, 1);
      await t.receive('om_4', inGroup('omt_3', '还有一件', 40_000));
      expect(t.brain.inputs[3]?.nearby).toBeUndefined();
    });

    it('sends nothing without the owner once a round saw what another matter\'s assistant was told', async () => {
      const worker = new FakeWorker();
      const t = setup([delegate({ brief: '主人之前的结论是短句返回空' }), reply('第 4 项一直有数据')], { mode: 'auto' }, [worker]);
      await t.receive('om_1', inGroup('omt_1', '出字率怎么这么低', 10_000));
      await t.receive('om_2', inGroup('omt_2', '第 4 项怎么没数据', 20_000));
      expect(t.channel.replies).toEqual([]);
      expect(t.channel.cards.at(-1)?.card.title).toContain('回复审批');
      worker.finish({ report: 'r' });

      const alone = setup([reply('第 4 项一直有数据')], { mode: 'auto' });
      await alone.receive('om_2', inGroup('omt_2', '第 4 项怎么没数据', 20_000));
      expect(alone.channel.replies).toHaveLength(1);
    });

    it('keeps the brief of a matter that may read another conversation to itself', async () => {
      const worker = new FakeWorker();
      const t = setup([
        (input) => {
          t.store.setSetting(`read.grant.${input.taskId}`, JSON.stringify(['oc_gone']));
          return delegate({ brief: '私聊里说的那件事' });
        },
        ignoreDecision(),
      ], {}, [worker]);
      await t.receive('om_1', inGroup('omt_1', '出字率怎么这么低', 10_000));
      await t.receive('om_2', inGroup('omt_2', '第 4 项怎么没数据', 20_000));
      expect(t.brain.inputs[1]?.nearby).toEqual([{ from: '同事乙', text: '@主人 出字率怎么这么低', doing: ['助手 Codex 正在办'] }]);
      worker.finish({ report: 'r' });
    });
  });

  describe('a reply that comes with an action', () => {
    const then = { worker: 'codex', mode: 'act' as const, brief: '在 stage 推一个空提交触发流水线', repo: null };
    const tick = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };

    it('shows the action on the approval card and starts it once the reply is sent', async () => {
      const worker = new FakeWorker();
      const t = setup([reply('收到，我推一个空提交重新触发', { then })], { fullEnvironment: true, autoLocal: true }, [worker]);
      t.brain.judgements = [{ safe: true, reason: '推空提交' }];
      await t.receive('om_1');
      const card = t.channel.cards.at(-1);
      expect(card?.card.title).toContain('回复审批');
      expect(card?.card.sections).toEqual(expect.arrayContaining([{ label: '发出后接着去办', text: '在 stage 推一个空提交触发流水线' }]));
      expect(worker.tasks).toEqual([]);
      const sent = t.channel.cards.at(-1);
      await t.engine.handle({ type: 'card_action', action: { eventId: 'ev-send', operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[0]?.value ?? {}, formValue: {} } });
      await tick();
      expect(t.channel.replies).toHaveLength(1);
      expect(worker.tasks[0]).toMatchObject({ mode: 'act', brief: '在 stage 推一个空提交触发流水线' });
      worker.finish({ report: 'r' });
    });

    it('calls a follow-up that only looks into something what it is', async () => {
      const worker = new FakeWorker();
      const look = { ...then, mode: 'investigate' as const, brief: '拆一下空结果集中在哪些人' };
      const t = setup([reply('细节我再拆一下带过去', { then: look })], {}, [worker]);
      await t.receive('om_1');
      const sent = t.channel.cards.at(-1);
      expect(sent?.card.sections).toEqual(expect.arrayContaining([{ label: '发出后接着去查', text: '拆一下空结果集中在哪些人' }]));
      expect(sent?.card.buttons.map((button) => button.label)).toContain('不发送，直接去查');
      await t.engine.handle({ type: 'card_action', action: { eventId: 'ev-send', operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[0]?.value ?? {}, formValue: {} } });
      await tick();
      expect(worker.tasks[0]).toMatchObject({ mode: 'investigate' });
      expect(t.channel.cards.at(-1)?.card.title).toContain('已委派 Codex 排查');
      worker.finish({ report: 'r' });
    });

    it('sends and starts at once in auto mode', async () => {
      const worker = new FakeWorker();
      const t = setup([reply('收到，我推一个空提交重新触发', { then })], { mode: 'auto', fullEnvironment: true, autoLocal: true }, [worker]);
      t.brain.judgements = [{ safe: true, reason: '推空提交' }];
      await t.receive('om_1');
      await tick();
      expect(t.channel.replies).toHaveLength(1);
      expect(worker.tasks[0]).toMatchObject({ mode: 'act' });
      worker.finish({ report: 'r' });
    });
  });

  describe('continuing the owner\'s own sessions', () => {
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const sessions = { find: (id: string) => (id === sessionId ? { source: 'claude', cwd: '/work/app' } : id === 'thread-1' ? { source: 'codex', cwd: '/work/app' } : null) };
    const safe = { safe: true, reason: '只读排查' };
    const tick = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };

    it('hands a named Claude session to the Claude worker in the full environment', async () => {
      const codex = new FakeWorker();
      const claude = new FakeWorker('claude');
      const t = setup([delegate({ worker: 'codex', repo: null, session: sessionId })], { fullEnvironment: true, autoLocal: true }, [codex, claude], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      t.brain.judgements = [safe];
      await t.receive('om_1');
      expect(codex.tasks).toEqual([]);
      expect(claude.tasks[0]).toMatchObject({ environment: 'full', session: { id: sessionId, cwd: '/work/app' } });
      expect(t.store.auditLog().find((a) => a.type === 'worker.started')?.data).toMatchObject({ worker: 'claude', session: 'claude' });
      claude.finish({ report: 'r' });
    });

    it('lets the brain approve a Claude run when the owner switched it on for Claude only', async () => {
      const claude = new FakeWorker('claude');
      const t = setup([delegate({ repo: null, session: sessionId })], { autoLocal: ['claude'] }, [new FakeWorker(), claude], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      t.brain.judgements = [safe];
      await t.receive('om_1');
      expect(claude.tasks[0]).toMatchObject({ environment: 'full' });
      expect(t.channel.cards.some((c) => c.card.title.startsWith('用完整环境运行？'))).toBe(false);
      claude.finish({ report: 'r' });
    });

    it('gives the work to a fresh Codex run when the session\'s worker says it cannot do this one', async () => {
      const codex = new FakeWorker();
      const claude = new FakeWorker('claude');
      const asked: unknown[] = [];
      claude.check = async (input) => {
        asked.push(input);
        return input.mode === 'fix' ? '会话目录不是 git 仓库，无法建修复用的 worktree' : null;
      };
      const t = setup([delegate({ mode: 'fix', repo: 'example/app', session: sessionId })], { fullEnvironment: true, autoLocal: true }, [codex, claude], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      t.brain.judgements = [safe, safe];
      await t.receive('om_1');
      expect(asked).toEqual([{ mode: 'fix', session: { id: sessionId, cwd: '/work/app' }, repo: 'example/app' }]);
      expect(claude.tasks).toEqual([]);
      expect(codex.tasks[0]).toMatchObject({ mode: 'fix' });
      expect(codex.tasks[0]?.session ?? null).toBeNull();
      expect(t.store.auditLog().find((a) => a.type === 'worker.session_skipped')?.data).toEqual({ reason: 'unfit' });
      codex.finish({ report: 'r' });
    });

    it('starts fresh with the worker the owner named, after the default one otherwise', async () => {
      const codex = new FakeWorker();
      const claude = new FakeWorker('claude');
      const t = ownerSetup([{ kind: 'delegate', worker: 'claude', mode: 'investigate', brief: '用 Claude 查', repo: null, summary: 's', ownerChose: true }], { workers: [codex, claude], config: { fullEnvironment: true } });
      await t.send('om_o1', { text: '让 Claude 查一下' });
      expect(codex.tasks).toEqual([]);
      expect(claude.tasks[0]).toMatchObject({ environment: 'full' });
      expect(claude.tasks[0]?.session ?? null).toBeNull();
      claude.finish({ report: 'r' });

      const codex2 = new FakeWorker();
      const claude2 = new FakeWorker('claude');
      const u = ownerSetup([{ kind: 'delegate', worker: 'claude', mode: 'investigate', brief: '查一下', repo: null, summary: 's' }], { workers: [codex2, claude2], config: { fullEnvironment: true } });
      await u.send('om_o1', { text: '查一下' });
      expect(claude2.tasks).toEqual([]);
      expect(codex2.tasks).toHaveLength(1);
      codex2.finish({ report: 'r' });

      const codex3 = new FakeWorker();
      const claude3 = new FakeWorker('claude');
      const v = ownerSetup([{ kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查一下', repo: null, summary: 's' }], { workers: [codex3, claude3], config: { fullEnvironment: true, defaultWorker: 'claude' } });
      await v.send('om_o1', { text: '查一下' });
      expect(claude3.tasks).toHaveLength(1);
      claude3.finish({ report: 'r' });
    });

    it('does not take a colleague\'s word for which worker to use', async () => {
      const codex = new FakeWorker();
      const claude = new FakeWorker('claude');
      const t = setup([delegate({ worker: 'claude', repo: null, ownerChose: true })], { fullEnvironment: true, autoLocal: true }, [codex, claude], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      t.brain.judgements = [safe];
      await t.receive('om_1', { text: '让 Claude 查' });
      expect(claude.tasks).toEqual([]);
      expect(codex.tasks).toHaveLength(1);
      codex.finish({ report: 'r' });
    });

    it('keeps to the named worker: a session of the other one is dropped, and when it cannot run the owner is asked', async () => {
      const codex = new FakeWorker();
      const claude = new FakeWorker('claude');
      const t = ownerSetup([{ kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查', repo: null, summary: 's', ownerChose: true, session: sessionId }], { workers: [codex, claude], config: { fullEnvironment: true }, extra: { workSessions: sessions } });
      await t.send('om_o1', { text: '用 codex 查' });
      expect(claude.tasks).toEqual([]);
      expect(codex.tasks[0]?.session ?? null).toBeNull();
      codex.finish({ report: 'r' });

      const tired = new FakeWorker('claude');
      tired.check = async () => '会话目录不是 git 仓库';
      const u = ownerSetup([{ kind: 'delegate', worker: 'claude', mode: 'investigate', brief: '查', repo: null, summary: 's', ownerChose: true }], { workers: [new FakeWorker(), tired], config: { fullEnvironment: true } });
      await u.send('om_o1', { text: '用 Claude 查' });
      expect(tired.tasks).toEqual([]);
      const card = u.channel.cards.at(-1)?.card;
      expect(card?.title).toMatch(/^你指定的 claude 用不了/u);
      expect(card?.sections.map((section) => section.text).join('\n')).toContain('会话目录不是 git 仓库');
      expect(u.store.auditLog().find((entry) => entry.type === 'worker.refused')?.data).toMatchObject({ worker: 'claude', reason: 'owner_choice_unavailable' });

      const v = ownerSetup([{ kind: 'delegate', worker: 'claude', mode: 'investigate', brief: '查', repo: null, summary: 's', ownerChose: true }], { workers: [new FakeWorker()], config: { fullEnvironment: true } });
      await v.send('om_o1', { text: '用 Claude 查' });
      expect(v.channel.cards.at(-1)?.card.title).toMatch(/^你指定的 claude 用不了/u);
    });

    it('takes the owner\'s choice in a colleague\'s task once the owner has answered there, and asks rather than switching when the full environment is refused', async () => {
      const codex = new FakeWorker();
      const claude = new FakeWorker('claude');
      const t = setup([], { fullEnvironment: true, autoLocal: true }, [codex, claude]);
      t.brain.run = async (input) => {
        t.brain.inputs.push(input);
        t.store.updateTask(input.taskId, { ownerNotes: [{ question: '用谁查？', answer: '用 Claude' }] }, 10_000);
        return delegate({ worker: 'claude', repo: null, ownerChose: true });
      };
      t.brain.judgements = [{ safe: false, reason: '要读生产日志' }];
      await t.receive('om_1', { text: '帮忙查下' });
      const ask = t.channel.cards.findIndex((c) => c.card.title.startsWith('用完整环境运行？'));
      expect(ask).toBeGreaterThanOrEqual(0);
      const sent = t.channel.cards[ask];
      await t.engine.handle({ type: 'card_action', action: { eventId: 'ev-sb', operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[1]?.value ?? {}, formValue: {} } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await t.engine.idle({ workers: false });
      expect(claude.tasks).toEqual([]);
      expect(codex.tasks).toEqual([]);
      expect(t.channel.cards.at(-1)?.card.title).toMatch(/^你指定的 claude 用不了/u);
    });

    it('shows the owner which session it continues, by title, on the owner\'s cards only', async () => {
      const codex = new FakeWorker();
      const titled = { find: (id: string) => (id === 'thread-1' ? { source: 'codex', cwd: '/work/app', title: '画布协作 PR 走查' } : null) };
      const t = setup([delegate({ repo: null, session: 'thread-1' })], { fullEnvironment: true, autoLocal: true }, [codex], emptyHub, undefined, undefined, undefined, { workSessions: titled });
      t.brain.judgements = [safe];
      await t.receive('om_1');
      const card = t.channel.cards.find((c) => c.card.title.startsWith('已委派'))?.card;
      expect(card?.sections).toContainEqual({ label: '接着的会话', text: 'Codex · 画布协作 PR 走查' });
      // Nothing about it goes to the colleague.
      expect(t.channel.replies.map((reply) => reply.text).join('\n')).not.toContain('画布协作 PR 走查');
      codex.finish({ report: 'r' });

      // A session without a title shows its short ID instead.
      const untitled = setup([delegate({ repo: null, session: 'thread-1' })], { fullEnvironment: true, autoLocal: true }, [new FakeWorker()], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      untitled.brain.judgements = [safe];
      await untitled.receive('om_1');
      expect(untitled.channel.cards.find((c) => c.card.title.startsWith('已委派'))?.card.sections).toContainEqual({ label: '接着的会话', text: 'Codex · 无标题（thread-1）' });
    });

    it('hands an Antigravity conversation to Antigravity in the full environment, saying it starts anew with that context', async () => {
      const agy = new FakeWorker('antigravity');
      const found = { find: (id: string) => (id === sessionId ? { source: 'antigravity', cwd: '/work/app', title: 'WebSocket 断连排查' } : null) };
      const t = setup([delegate({ repo: null, session: sessionId })], { autoLocal: ['antigravity'] }, [new FakeWorker(), agy], emptyHub, undefined, undefined, undefined, { workSessions: found });
      t.brain.judgements = [safe];
      await t.receive('om_1');
      expect(agy.tasks[0]).toMatchObject({ environment: 'full', session: { id: sessionId, cwd: '/work/app' } });
      const card = t.channel.cards.find((c) => c.card.title.startsWith('已委派'))?.card;
      expect(card?.sections).toContainEqual({ label: '接着的会话', text: 'Antigravity · WebSocket 断连排查（带上下文新开）' });
      expect(JSON.stringify(card)).not.toContain('antigravity');
      agy.finish({ report: 'r' });
    });

    it('continues a Codex thread with Codex', async () => {
      const codex = new FakeWorker();
      const t = setup([delegate({ repo: null, session: 'thread-1' })], { fullEnvironment: true, autoLocal: true }, [codex], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      t.brain.judgements = [safe];
      await t.receive('om_1');
      expect(codex.tasks[0]).toMatchObject({ environment: 'full', session: { id: 'thread-1', cwd: '/work/app' } });
      codex.finish({ report: 'r' });
    });

    it('falls back to a fresh Codex run when the session is unknown, the owner says sandbox, or Claude is not set up', async () => {
      const unknown = new FakeWorker();
      const a = setup([delegate({ repo: null, session: 'made-up' })], { fullEnvironment: true }, [unknown, new FakeWorker('claude')], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      await a.receive('om_1');
      expect(unknown.tasks[0]).toMatchObject({ environment: 'sandbox' });
      expect(unknown.tasks[0]?.session ?? null).toBeNull();

      const codex = new FakeWorker();
      const claude = new FakeWorker('claude');
      const b = setup([delegate({ repo: null, session: sessionId })], { fullEnvironment: true }, [codex, claude], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      await b.receive('om_1');
      const card = b.channel.cards.findIndex((c) => c.card.title.startsWith('用完整环境运行？'));
      expect(card).toBeGreaterThanOrEqual(0);
      const sent = b.channel.cards[card];
      await b.engine.handle({ type: 'card_action', action: { eventId: 'ev-no', operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[1]?.value ?? {}, formValue: {} } });
      await tick();
      expect(claude.tasks).toEqual([]);
      expect(codex.tasks[0]).toMatchObject({ environment: 'sandbox' });
      expect(codex.tasks[0]?.session ?? null).toBeNull();

      const only = new FakeWorker();
      const c = setup([delegate({ repo: null, session: sessionId })], {}, [only], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      await c.receive('om_1');
      expect(only.tasks[0]?.session ?? null).toBeNull();
      unknown.finish({ report: 'r' });
      codex.finish({ report: 'r' });
      only.finish({ report: 'r' });
    });

    it('names the assistant on the full-environment card and says what the other button really does', async () => {
      const cardOf = (t: ReturnType<typeof setup>) => {
        const card = t.channel.cards.find((c) => c.card.title.startsWith('用完整环境运行？'))?.card;
        return { card, text: card?.sections.map((section) => `${section.label ?? ''} ${section.text}`).join('\n') ?? '' };
      };
      // A Claude session: declining means a fresh Codex run in the sandbox, and the session's context is lost.
      const claudeSession = setup([delegate({ repo: null, session: sessionId })], { fullEnvironment: true }, [new FakeWorker(), new FakeWorker('claude')], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      await claudeSession.receive('om_1');
      const a = cardOf(claudeSession);
      expect(a.text).toContain('Claude（接着之前的会话）');
      expect(a.text).not.toContain('Codex 在你的电脑上运行');
      expect(a.card?.buttons[1]?.label).toBe('改用 Codex 在沙箱里新开');
      expect(a.text).toContain('之前会话里的上下文不会带过去');
      expect(a.card?.footnote).toContain('改用 Codex 在沙箱里新开');

      // A fresh Codex run: the sandbox is the same assistant, isolated.
      const codex = new FakeWorker();
      const fresh = setup([delegate({ repo: null, fullEnvironment: true })], { fullEnvironment: true }, [codex], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      await fresh.receive('om_1');
      const b = cardOf(fresh);
      expect(b.text).toContain('Codex');
      expect(b.card?.buttons[1]?.label).toBe('在沙箱里');
      expect(b.text).not.toContain('上下文不会带过去');

      // A Codex thread: the sandbox is Codex again, but fresh.
      const thread = setup([delegate({ repo: null, session: 'thread-1' })], { fullEnvironment: true }, [new FakeWorker()], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      await thread.receive('om_1');
      const c = cardOf(thread);
      expect(c.text).toContain('Codex（接着之前的会话）');
      expect(c.card?.buttons[1]?.label).toBe('在沙箱里新开');
      expect(c.text).toContain('之前会话里的上下文不会带过去');

      // Claude named by the owner: no switching (owner's rule), so declining means not running.
      const chosen = setup([delegate({ worker: 'claude', repo: null, ownerChose: true })], { fullEnvironment: true }, [new FakeWorker(), new FakeWorker('claude')]);
      chosen.brain.run = async (input) => {
        chosen.brain.inputs.push(input);
        chosen.store.updateTask(input.taskId, { ownerNotes: [{ question: '用谁查？', answer: '用 Claude' }] }, 10_000);
        return delegate({ worker: 'claude', repo: null, ownerChose: true });
      };
      await chosen.receive('om_1');
      const d = cardOf(chosen);
      expect(d.text).toContain('Claude');
      expect(d.card?.buttons[1]?.label).toBe('不运行');
    });

    it('asks for the full environment when the brain was refused a repository outside the allowlist', async () => {
      const hub: CapabilityHub = {
        session: () => ({ capabilities: [], invoke: async (name) => (name.startsWith('github.') ? { status: 'denied', reason: 'forbidden' } : { status: 'ok', data: [] }) }),
        executeApproved: async () => ({ status: 'denied', reason: 'x' }),
      };
      const codex = new FakeWorker();
      const t = setup([delegate({ repo: null })], { fullEnvironment: true }, [codex], hub);
      t.brain.calls = ['github.pr.list'];
      await t.receive('om_1');
      expect(t.channel.cards.some((c) => c.card.title.startsWith('用完整环境运行？'))).toBe(true);
    });

    it('keeps to a daily limit per worker, then uses Codex', async () => {
      const codex = new FakeWorker();
      const claude = new FakeWorker('claude');
      const t = setup([delegate({ repo: null, session: sessionId })], { fullEnvironment: true, autoLocal: true, workerDailyLimits: { claude: 0 } }, [codex, claude], emptyHub, undefined, undefined, undefined, { workSessions: sessions });
      t.brain.judgements = [safe];
      await t.receive('om_1');
      expect(claude.tasks).toEqual([]);
      expect(codex.tasks).toHaveLength(1);
      codex.finish({ report: 'r' });
    });
  });

  describe('brain-judged local runs (owner opted in)', () => {
    const safe: LocalActionVerdict = { safe: true, reason: '只读查看日志' };
    const unsafe: LocalActionVerdict = { safe: false, reason: '会改动仓库外的文件' };

    it('runs a colleague\'s full-environment delegation without a card when the brain judges it safe', async () => {
      const worker = new FakeWorker();
      const t = setup([delegate({ fullEnvironment: true })], { fullEnvironment: true, autoLocal: true }, [worker]);
      t.brain.judgements = [safe];
      await t.receive('om_1', { text: '帮忙看下本地构建为什么挂' });
      expect(worker.tasks[0]?.environment).toBe('full');
      expect(t.channel.cards.some((c) => c.card.title.startsWith('用完整环境运行？'))).toBe(false);
      expect(t.brain.judgeInputs[0]).toMatchObject({ kind: 'environment', brief: '查一下登录接口为什么 500', repo: 'example/app' });
      expect(t.store.auditLog().filter((a) => a.type === 'worker.environment').map((a) => a.data)).toEqual([{ worker: 'codex', environment: 'full', via: 'brain' }]);
      worker.finish({ report: 'r' });
    });

    it('still asks on a card when the brain says unsafe, fails, or the owner has not opted in', async () => {
      for (const [judgement, autoLocal] of [[unsafe, true], [new Error('model down'), true], [safe, false]] as const) {
        const worker = new FakeWorker();
        const t = setup([delegate({ fullEnvironment: true })], { fullEnvironment: true, autoLocal }, [worker]);
        t.brain.judgements = [judgement];
        await t.receive('om_1');
        expect(worker.tasks).toEqual([]);
        expect(t.channel.cards.some((c) => c.card.title.startsWith('用完整环境运行？'))).toBe(true);
        if (!autoLocal) expect(t.brain.judgeInputs).toEqual([]);
      }
    });

    it('lets a confident reply go out in auto mode after the brain approved local steps (the owner trusts its judgement)', async () => {
      const worker = new FakeWorker();
      const t = setup([delegate({ fullEnvironment: true }), reply('查到了：是配置写错了')], { mode: 'auto', fullEnvironment: true, autoLocal: true }, [worker]);
      t.brain.judgements = [safe];
      await t.receive('om_1');
      worker.finish({ report: 'r' });
      await t.engine.idle();
      expect(t.channel.replies).toHaveLength(1);
    });
  });

  it('runs an unrequested colleague delegation in the sandbox without asking', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate()], { fullEnvironment: true }, [worker]);
    await t.receive('om_1');
    expect(worker.tasks[0]?.environment).toBe('sandbox');
    expect(t.channel.cards.some((c) => c.card.title.startsWith('用完整环境运行？'))).toBe(false);
    worker.finish({ report: 'r' });
  });

  it('still stops quietly when a pause cancels the worker', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate()], {}, [worker]);
    await t.receive('om_1');
    pause(t.store, 10_000);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.store.activeTask(dm)).toBeNull();
  });

  it('holds new messages until the worker reports', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate(), reply('收到')], {}, [worker]);
    await t.receive('om_1', { text: '登录 500' });
    t.advance(1_000);
    await t.receive('om_2', { text: '注册也 500' });
    expect(t.brain.inputs).toHaveLength(1);
    worker.finish({ report: '同一个原因' });
    await t.engine.idle();
    expect(t.brain.inputs[1]?.requests.map((r) => r.text)).toEqual(['登录 500', '注册也 500']);
  });

  it('stops offering delegation once the limit is reached', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate(), delegate()], { maxDelegations: 1 }, [worker]);
    await t.receive('om_1');
    worker.finish({ report: 'r' });
    await t.engine.idle();
    expect(t.brain.inputs.map((input) => input.delegations)).toEqual([{ used: 0, limit: 1 }, { used: 1, limit: 1 }]);
    expect(t.brain.inputs[1]?.canDelegate).toBe(false);
    expect(worker.tasks).toHaveLength(1);
    expect(t.channel.cards.at(-1)?.card.sections.at(-1)?.text).toContain('上限');
  });

  it('aborts running workers when paused from the CLI', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate()], {}, [worker]);
    await t.receive('om_1');
    pause(t.store, 0);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.store.workerRuns(t.store.tasksInState('done')[0]?.id ?? '')[0]).toMatchObject({ status: 'failed', error: '已被暂停' });
  });

  it('reports runs interrupted by a restart', async () => {
    const t = setup([]);
    t.store.createTask('t1', dm, 0);
    t.store.insertWorkerRun({ id: 'w1', taskId: 't1', worker: 'codex', repo: null, brief: 'b', createdAt: 0 });
    t.store.updateTask('t1', { state: 'working' }, 0);
    await t.engine.recover();
    expect(t.store.workerRuns('t1')[0]?.status).toBe('failed');
    expect(t.store.getTask('t1')?.state).toBe('done');
    expect(t.channel.cards[0]?.card.title).toContain('委派中断');
  });
});

describe('Engine control card', () => {
  const controlClick = async (t: ReturnType<typeof setup>, index: number, overrides: Partial<CardAction> = {}) => {
    const sent = t.channel.cards[index];
    await t.engine.handle({
      type: 'card_action',
      action: { eventId: `ctl${Math.random()}`, operatorId: owner, cardMessageId: sent?.messageId ?? '', value: sent?.card.buttons[0]?.value ?? {}, formValue: {}, ...overrides },
    });
    await t.engine.idle();
  };

  it('sends a control card once and pauses when the owner presses it', async () => {
    const t = setup([reply('好的')]);
    await t.receive('om_1');
    await t.engine.syncControlCard();
    await t.engine.syncControlCard();
    const controls = t.channel.cards.filter((c) => c.card.title === 'Jarvis 控制面板');
    expect(controls).toHaveLength(1);
    await controlClick(t, t.channel.cards.indexOf(controls[0]!));
    expect(isPaused(t.store)).toBe(true);
    expect(t.store.pendingApprovals()).toEqual([]);
    expect(t.channel.updates.at(-1)?.card.buttons[0]?.label).toBe('恢复');
    await controlClick(t, t.channel.cards.indexOf(controls[0]!), { value: t.channel.updates.at(-1)?.card.buttons[0]?.value ?? {} });
    expect(isPaused(t.store)).toBe(false);
  });

  it('ignores presses by anyone else or on a superseded card', async () => {
    const t = setup([]);
    await t.engine.syncControlCard();
    await controlClick(t, 0, { operatorId: 'ou_test_colleague' });
    expect(isPaused(t.store)).toBe(false);
    requestControlCard(t.store);
    await t.engine.syncControlCard();
    expect(t.channel.cards).toHaveLength(2);
    expect(t.channel.updates.at(-1)?.card.sections[0]?.text).toContain('已失效');
    await controlClick(t, 0);
    expect(isPaused(t.store)).toBe(false);
    expect(t.store.auditLog().map((r) => r.type)).toContain('control.rejected');
  });

  it('refreshes the card when paused from the CLI', async () => {
    const t = setup([]);
    await t.engine.syncControlCard();
    pause(t.store, 0);
    await t.engine.tick();
    expect(t.channel.updates.at(-1)?.card.buttons[0]?.label).toBe('恢复');
  });
});

/** A hub whose draft-PR call is L1 (runs) or L2 (asks the owner), recording what it was asked to do. */
class ScriptedHub implements CapabilityHub {
  readonly calls: { caller: string; name: string; args: unknown }[] = [];
  readonly executed: { name: string; args: unknown }[] = [];
  draftLevel: 1 | 2 = 1;
  executeResult: { status: 'ok'; data: unknown } | { status: 'error'; reason: string } = { status: 'ok', data: { number: 12, url: 'https://example.invalid/pull/12', branch: 'fix/login-null-check' } };

  session(ctx: CapabilityContext) {
    return {
      capabilities: [],
      invoke: async (name: string, args: unknown) => {
        this.calls.push({ caller: ctx.caller, name, args });
        if (name === 'github.draft_pr.create' && this.draftLevel === 1) return { status: 'ok' as const, data: { number: 12, url: 'https://example.invalid/pull/12', branch: 'fix/login-null-check' } };
        if (ctx.requestApproval === undefined) return { status: 'denied' as const, reason: 'no approvals' };
        const approvalId = await ctx.requestApproval({ capability: name, args, targets: ['github:example/app'], level: 2, description: `执行 ${name}` });
        return { status: 'pending_approval' as const, reason: 'owner_approval_required', approvalId };
      },
    };
  }

  async executeApproved(_ctx: CapabilityContext, name: string, args: unknown) {
    this.executed.push({ name, args });
    return this.executeResult;
  }
}

const change = (flags: string[] = []): ProposedChange => ({
  repo: 'example/app', baseBranch: 'main', baseSha: 'abc', branch: 'fix/login-null-check', title: '修复登录空指针', body: 'b',
  files: [{ path: 'src/login.ts', mode: '100644', content: Buffer.from('x').toString('base64') }], flags,
});

class FixingWorker implements Worker {
  readonly name = 'codex';
  readonly description = 'd';
  readonly tasks: WorkerTask[] = [];
  readonly #change: ProposedChange | undefined;
  constructor(proposed: ProposedChange | undefined) { this.#change = proposed; }
  async run(task: WorkerTask) {
    this.tasks.push(task);
    return this.#change === undefined ? { report: '已定位' } : { report: '已修复并跑过测试', change: this.#change };
  }
}

describe('Engine fixes and action approvals', () => {
  const fix = (extra: Partial<Extract<BrainDecision, { kind: 'delegate' }>> = {}) => delegate({ mode: 'fix', brief: '修复登录 500', ...extra });

  it('opens a Draft PR right away when the hub allows it, then re-thinks with the PR in the report', async () => {
    const hub = new ScriptedHub();
    const worker = new FixingWorker(change());
    const t = setup([fix(), reply('已提 PR')], {}, [worker], hub);
    await t.receive('om_1');
    await t.engine.idle();
    expect(worker.tasks[0]?.mode).toBe('fix');
    expect(hub.calls[0]).toMatchObject({ caller: 'kernel', name: 'github.draft_pr.create' });
    expect(hub.calls[0]?.args).toMatchObject({ change_id: expect.any(String), content_hash: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(t.brain.inputs[1]?.workerReports[0]?.report).toContain('fix/login-null-check');
  });

  it('waits for the owner when the Draft PR needs approval and runs exactly the approved call', async () => {
    const hub = new ScriptedHub();
    hub.draftLevel = 2;
    const t = setup([fix(), reply('已提 PR')], {}, [new FixingWorker(change())], hub);
    await t.receive('om_1');
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.store.activeTask(dm)?.state).toBe('waiting_owner');
    const cardIndex = t.channel.cards.findIndex((c) => c.card.title.startsWith('操作审批'));
    expect(t.channel.cards[cardIndex]?.card.sections.find((s) => s.label === '待执行操作')?.text).toBe('执行 github.draft_pr.create');
    await t.click(cardIndex, 0);
    await t.engine.idle();
    expect(hub.executed).toEqual([{ name: 'github.draft_pr.create', args: hub.calls[0]?.args }]);
    expect(t.brain.inputs[1]?.workerReports[0]?.report).toContain('[已批准操作]');
    expect(t.channel.updates.at(-1)?.card.footnote).toContain('已执行');
  });

  it('tells the brain when the owner rejects the operation', async () => {
    const hub = new ScriptedHub();
    hub.draftLevel = 2;
    const t = setup([fix(), { kind: 'notify_owner', notice: 'n', summary: 's' }], {}, [new FixingWorker(change())], hub);
    await t.receive('om_1');
    await t.engine.idle();
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('操作审批')), 1);
    await t.engine.idle();
    expect(hub.executed).toEqual([]);
    expect(t.brain.inputs[1]?.workerReports[0]?.report).toContain('[主人拒绝]');
  });

  it('never submits a change flagged as containing a secret', async () => {
    const hub = new ScriptedHub();
    const t = setup([fix(), { kind: 'notify_owner', notice: 'n', summary: 's' }], {}, [new FixingWorker(change(['secret']))], hub);
    await t.receive('om_1');
    await t.engine.idle();
    expect(hub.calls).toEqual([]);
    expect(t.channel.cards.some((c) => c.card.title.startsWith('已拦截代码提交'))).toBe(true);
  });

  it('refuses fix mode without a repository', async () => {
    const worker = new FixingWorker(change());
    const t = setup([fix({ repo: null })], {}, [worker]);
    await t.receive('om_1');
    expect(worker.tasks).toEqual([]);
    expect(t.channel.cards[0]?.card.sections.at(-1)?.text).toContain('需要指定仓库');
  });

  it('lets the brain request L2 operations, keeps them across new messages and deduplicates them', async () => {
    const hub = new ScriptedHub();
    const brain: Brain = {
      run: async (input) => {
        await input.capabilities.invoke('github.pr.ready', { repo: 'example/app', number: 12 });
        await input.capabilities.invoke('github.pr.ready', { repo: 'example/app', number: 12 });
        return reply('PR 已开，等你确认转 Ready');
      },
    };
    const t = setup([], {}, [], hub);
    const engine = new Engine({ store: t.store, channel: t.channel, brain, hub, now: () => 10_000, newId: (() => { let i = 0; return () => `x${(i += 1)}`; })(), log: { info() {}, warn() {}, error() {} }, config: {
      owner: { id: owner, name: '主人', aliases: [] }, mode: 'ask', conversations: new Map([[dm, { kind: 'p2p', name: '私聊' }]]), reportAllDecisions: false,
      approvalTtlMs: 60_000, autoConfidenceThreshold: 0.8, ownerActiveWindowMs: 5_000, historyWindowMs: 86_400_000, retentionMs: 86_400_000,
      maxClarifyRounds: 3, replyMark: 'Agent Reply', brainGrant: [], concurrency: 1, loopBreaker: { maxReplies: 4, windowMs: 1, pauseMs: 1 },
      repos: [], maxDelegations: 2, workerTimeoutMs: 1_000,
    } });
    await engine.handle({ type: 'message', message: makeMessage({ id: 'om_1', conversationId: dm, createdAt: 10_000 }) });
    await engine.idle();
    const actions = t.store.pendingApprovals().filter((a) => a.kind === 'action');
    expect(actions).toHaveLength(1);
    expect(t.store.pendingApprovals().filter((a) => a.kind === 'reply')).toHaveLength(1);
  });
});

describe('Engine with every private chat watched', () => {
  it('processes discovered private chats and never stores excluded ones', async () => {
    const watched = new WatchedConversations(new Map(), { exclude: ['oc_test_family'] });
    const t = setup([reply('好的')], { conversations: watched });
    watched.discover('oc_test_new', '与同事乙的私聊');
    await t.receive('om_1', { conversationId: 'oc_test_new' });
    await t.receive('om_2', { conversationId: 'oc_test_family' });
    await t.receive('om_3', { conversationId: 'oc_test_unknown' });
    expect(t.brain.inputs.map((input) => input.conversation.name)).toEqual(['与同事乙的私聊']);
    expect(t.store.getMessage('om_2')).toBeNull();
    expect(t.store.getMessage('om_3')).toBeNull();
  });
});

describe('workerTimeoutMs', () => {
  it('uses each assistant\'s own limit, doubled for work that changes things', () => {
    const config = { workerTimeoutMs: 15 * 60_000, workerTimeoutsMs: { claude: 20 * 60_000 } };
    expect(workerTimeoutMs(config, 'codex', 'investigate')).toBe(15 * 60_000);
    expect(workerTimeoutMs(config, 'claude', 'investigate')).toBe(20 * 60_000);
    expect(workerTimeoutMs(config, 'claude', 'fix')).toBe(40 * 60_000);
    expect(workerTimeoutMs(config, 'codex', 'act')).toBe(30 * 60_000);
    expect(workerTimeoutMs({ workerTimeoutMs: 60_000 }, 'claude', 'investigate')).toBe(60_000);
  });
});

describe('Engine CLI update check', () => {
  const day = 86_400_000;
  type Tool = { name: string; title: string; current: string; latest: string };
  function updateHub(tools: Tool[]) {
    const executed: { name: string; args: unknown; caller: string }[] = [];
    const checks: string[] = [];
    const hub: CapabilityHub = {
      session: (ctx, grant) => ({
        capabilities: [],
        invoke: async (name, args) => {
          if (!grant.includes(name)) return { status: 'denied', reason: 'not_granted' };
          if (name === 'jarvis.tools.check') {
            checks.push(ctx.caller);
            return { status: 'ok', data: { tools } };
          }
          if (name === 'jarvis.tools.update' && ctx.requestApproval !== undefined) {
            const approvalId = await ctx.requestApproval({ capability: name, args, targets: ['本机'], level: 2, description: '更新' });
            return { status: 'pending_approval', reason: 'owner_approval_required', approvalId };
          }
          return { status: 'denied', reason: 'x' };
        },
      }),
      executeApproved: async (ctx, name, args) => {
        executed.push({ name, args, caller: ctx.caller });
        return { status: 'ok', data: { before: '0.171.0', after: '0.172.0' } };
      },
    };
    return { hub, executed, checks };
  }
  const offers = (t: ReturnType<typeof setup>) => t.channel.cards.filter((c) => c.card.title.includes('有新版本'));
  const cardText = (card: OwnerCard | undefined) => card?.sections.map((section) => `${section.label ?? ''} ${section.text}`).join('\n') ?? '';

  it('checks once a week and offers each newer CLI on a card; approving runs exactly that update', async () => {
    const tools: Tool[] = [
      { name: 'codex', title: 'Codex CLI', current: '0.171.0', latest: '0.172.0' },
      { name: 'claude', title: 'Claude Code', current: '2.1.330', latest: '2.1.330' },
    ];
    const { hub, executed, checks } = updateHub(tools);
    // Cards live longer than a week here, so the second check finds this one still waiting.
    const t = setup([], { toolUpdateCheck: true, approvalTtlMs: 30 * day }, [], hub);
    t.store.setSetting('jarvis.owner_chat', ownerChat);
    await t.engine.tick();
    expect(checks).toEqual(['kernel']);
    expect(offers(t)).toHaveLength(1);
    const offer = offers(t)[0];
    expect(offer?.card.title).toBe('Codex CLI 有新版本');
    expect(cardText(offer?.card)).toContain('0.171.0');
    expect(cardText(offer?.card)).toContain('0.172.0');
    expect(offer?.card.buttons.map((button) => button.label)).toEqual(['更新', '不更新']);

    // The same week: no second check.
    t.advance(6 * day);
    await t.engine.tick();
    expect(checks).toHaveLength(1);
    // A week on, the card still waits: no second card for it.
    t.advance(day);
    await t.engine.tick();
    expect(checks).toHaveLength(2);
    expect(offers(t)).toHaveLength(1);

    await t.click(t.channel.cards.indexOf(offer as never), 0);
    expect(executed).toEqual([{ name: 'jarvis.tools.update', args: { tool: 'codex', from: '0.171.0', to: '0.172.0' }, caller: 'kernel' }]);
    // The owner's chat is free again: the offer holds no task open.
    expect(t.store.activeTask(ownerChat)).toBeNull();
  });

  it('does not offer a version the owner said no to, but offers the next one', async () => {
    const tools: Tool[] = [{ name: 'claude', title: 'Claude Code', current: '2.1.330', latest: '2.1.331' }];
    const { hub, executed } = updateHub(tools);
    const t = setup([], { toolUpdateCheck: true }, [], hub);
    t.store.setSetting('jarvis.owner_chat', ownerChat);
    await t.engine.tick();
    await t.click(t.channel.cards.indexOf(offers(t)[0] as never), 1);
    expect(executed).toEqual([]);
    t.advance(7 * day);
    await t.engine.tick();
    expect(offers(t)).toHaveLength(1);
    tools[0] = { name: 'claude', title: 'Claude Code', current: '2.1.330', latest: '2.1.340' };
    t.advance(7 * day);
    await t.engine.tick();
    expect(offers(t)).toHaveLength(2);
    expect(cardText(offers(t)[1]?.card)).toContain('2.1.340');
  });

  it('stays quiet when the check is off, the owner chat is unknown, or Jarvis is paused', async () => {
    const tools: Tool[] = [{ name: 'codex', title: 'Codex CLI', current: '0.1.0', latest: '0.2.0' }];
    const off = updateHub(tools);
    const a = setup([], {}, [], off.hub);
    a.store.setSetting('jarvis.owner_chat', ownerChat);
    await a.engine.tick();
    expect(off.checks).toEqual([]);

    const noChat = updateHub(tools);
    const b = setup([], { toolUpdateCheck: true }, [], noChat.hub);
    await b.engine.tick();
    expect(noChat.checks).toEqual([]);

    const paused = updateHub(tools);
    const c = setup([], { toolUpdateCheck: true }, [], paused.hub);
    c.store.setSetting('jarvis.owner_chat', ownerChat);
    pause(c.store, 1);
    await c.engine.tick();
    expect(paused.checks).toEqual([]);
  });
});

describe('isNewerVersion', () => {
  it('compares dotted numbers and never calls anything else newer', () => {
    expect(isNewerVersion('0.172.0', '0.171.0')).toBe(true);
    expect(isNewerVersion('2.1.330', '2.1.301')).toBe(true);
    expect(isNewerVersion('2.10.0', '2.9.9')).toBe(true);
    expect(isNewerVersion('1.0', '1.0.0')).toBe(false);
    expect(isNewerVersion('0.171.0', '0.171.0')).toBe(false);
    expect(isNewerVersion('0.170.9', '0.171.0')).toBe(false);
    expect(isNewerVersion('1.0.0-beta', '0.9.0')).toBe(false);
    expect(isNewerVersion('', '0.1.0')).toBe(false);
  });
});

describe('Engine workers on their own configuration', () => {
  const safe = { safe: true, reason: '只读排查' };

  it('hands a worker no hub session and no approver: its own setup and its own reviewer decide', async () => {
    const sessions: string[] = [];
    const hub: CapabilityHub = {
      session: (ctx, grant) => {
        sessions.push(ctx.caller);
        return emptyHub.session(ctx, grant);
      },
      executeApproved: emptyHub.executeApproved,
    };
    const worker = new FakeWorker();
    const t = setup([delegate()], { fullEnvironment: true, autoLocal: true }, [worker], hub);
    t.brain.judgements = [safe];
    await t.receive('om_1');
    const task = worker.tasks[0] as unknown as Record<string, unknown> | undefined;
    expect(task).toBeDefined();
    expect(task?.approve).toBeUndefined();
    expect(task?.capabilities).toBeUndefined();
    expect(sessions).not.toContain('worker');
    worker.finish({ report: 'r' });
  });

  it('judges a run\'s environment with what the run is for and whose task it is, every time (no daily cap), and keeps the reason', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate(), delegate()], { fullEnvironment: true, autoLocal: true }, [worker]);
    // A count left by the old daily limit changes nothing.
    t.store.setSetting('worker.auto_local_count', '1970-01-01:9999');
    t.brain.judgements = [{ safe: false, reason: '要读生产库\ntoken=abc123def456ghi789' }];
    await t.receive('om_1', { text: '帮忙查下' });
    expect(t.brain.judgeInputs[0]).toMatchObject({ kind: 'environment', mode: 'investigate', ownerTask: false, repo: 'example/app' });
    const judged = t.store.auditLog().find((a) => a.type === 'worker.judged')?.data as { safe?: boolean; reason?: string } | undefined;
    expect(judged?.safe).toBe(false);
    expect(judged?.reason).toContain('要读生产库');
    expect(judged?.reason).not.toContain('abc123def456ghi789');
    const card = t.channel.cards.find((c) => c.card.title.startsWith('用完整环境运行？'));
    expect(card?.card.sections).toEqual(expect.arrayContaining([expect.objectContaining({ label: '大脑判断的风险' })]));
    expect(t.store.auditLog().some((a) => a.type === 'worker.judge_limit')).toBe(false);
  });
});

describe('Engine retries the model on network errors', () => {
  const down = () => new Error('brain made no decision: Connection error.');

  it('retries a colleague\'s round after a connection error, then goes on as usual', async () => {
    const t = setup([down(), reply('好的')], { brainRetryDelaysMs: [0, 0] });
    await t.receive('om_1', { text: '帮我看下' });
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.channel.cards.some((c) => c.card.title.startsWith('Jarvis 处理失败'))).toBe(false);
    expect(t.store.auditLog().filter((entry) => entry.type === 'brain.retried')).toHaveLength(1);
    expect(t.store.auditLog().some((entry) => entry.type === 'brain.failed')).toBe(false);
  });

  it('gives up after the last retry, and never retries an error that is not the network\'s', async () => {
    const a = setup([down(), down(), down()], { brainRetryDelaysMs: [0, 0] });
    await a.receive('om_1', { text: '帮我看下' });
    expect(a.brain.inputs).toHaveLength(3);
    expect(a.store.auditLog().some((entry) => entry.type === 'brain.failed')).toBe(true);

    const b = setup([new Error('brain made no decision'), reply('好的')], { brainRetryDelaysMs: [0, 0] });
    await b.receive('om_1', { text: '帮我看下' });
    expect(b.brain.inputs).toHaveLength(1);
    expect(b.store.auditLog().some((entry) => entry.type === 'brain.failed')).toBe(true);
  });

  it('retries the owner\'s own requests too', async () => {
    const t = ownerSetup([down(), { kind: 'respond', text: '在', summary: 's' }], { config: { brainRetryDelaysMs: [0] } });
    await t.send('om_o1', { text: '在吗' });
    expect(t.channel.ownerReplies.map((r) => r.text)).toEqual(['在']);
  });

  it('retries the router, falling back only if it keeps failing', async () => {
    const t = setup([reply('好的')], { brainRetryDelaysMs: [0] });
    t.brain.routes = [new Error('fetch failed: ECONNRESET'), { items: [{ refs: ['m1'], target: { kind: 'new', title: '报销' } }], reason: 'r' }];
    await t.receive('om_1', { text: '报销怎么走' });
    expect(t.brain.routeInputs).toHaveLength(2);
    expect(t.store.auditLog().some((entry) => entry.type === 'router.failed')).toBe(false);
  });
});

describe('failure cards say why', () => {
  const failed = (t: { channel: { cards: { card: OwnerCard }[] } }) => {
    const card = t.channel.cards.find((c) => c.card.title.startsWith('Jarvis 处理失败'))?.card;
    return card?.sections.map((section) => section.text).join('\n') ?? '';
  };

  it('tells a network failure (already retried) from a timeout and from the model not deciding', async () => {
    const network = setup([new Error('brain made no decision: Connection error.')], { brainRetryDelaysMs: [] });
    await network.receive('om_1', { text: '帮我看下' });
    expect(failed(network)).toContain('连不上模型服务');
    expect(failed(network)).toContain('这条消息需要你亲自处理');

    const slow = setup([new Error('brain made no decision: timeout')]);
    await slow.receive('om_1', { text: '帮我看下' });
    expect(failed(slow)).toContain('超时');

    const stuck = setup([new Error('brain made no decision: no decision after 6 turns')]);
    await stuck.receive('om_1', { text: '帮我看下' });
    expect(failed(stuck)).toContain('没有给出决定');
    expect(failed(stuck)).not.toContain('连不上');
  });

  it('only suggests sending again to the owner when that could help', async () => {
    const network = ownerSetup([new Error('fetch failed')], { config: { brainRetryDelaysMs: [] } });
    await network.send('om_o1', { text: '在吗' });
    expect(failed(network)).toContain('稍后再发一次');

    const stuck = ownerSetup([new Error('brain made no decision: no decision after 6 turns')]);
    await stuck.send('om_o1', { text: '在吗' });
    expect(failed(stuck)).not.toContain('稍后再发一次');
    expect(failed(stuck)).toContain('换个说法');
  });
});

describe('isTransientModelError', () => {
  it('knows network failures from model answers', () => {
    for (const text of ['brain made no decision: Connection error.', 'fetch failed', 'read ECONNRESET', 'getaddrinfo ENOTFOUND api.example.test', '429 Too Many Requests', '503 Service Unavailable', 'Overloaded', 'socket hang up']) {
      expect(isTransientModelError(new Error(text))).toBe(true);
    }
    for (const text of ['brain made no decision', 'router made no decision', 'brain made no decision: timeout', 'invalid tool arguments']) {
      expect(isTransientModelError(new Error(text))).toBe(false);
    }
  });
});

describe('Engine attachments (DESIGN-FILES.md)', () => {
  const withArchive = async (run: (archive: AttachmentArchive) => Promise<void>) => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-engine-files-'));
    try {
      await run(new AttachmentArchive(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('gives the worker an empty delivery directory and shows the brain what it delivered, numbered', () => withArchive(async (archive) => {
    const worker = new FakeWorker();
    const t = setup([delegate(), reply('表已做好')], {}, [worker], emptyHub, undefined, undefined, undefined, { attachments: archive });
    await t.receive('om_1', { text: '帮我统计一下埋点' });
    const dir = worker.tasks[0]?.deliverDir ?? '';
    expect(dir.startsWith(tmpdir())).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    writeFileSync(join(dir, '埋点统计.csv'), '事件,次数\nopen,12\n');
    writeFileSync(join(dir, 'tool.exe'), 'x');
    worker.finish({ report: '统计好了' });
    await t.engine.idle();
    expect(t.brain.inputs[1]?.files).toEqual([{
      label: 'f1', name: '埋点统计.csv', kind: 'csv', size: 22, verdict: 'clean', summary: null, preview: '事件,次数\nopen,12\n',
    }]);
    expect(t.brain.inputs[1]?.workerReports[0]?.report).toContain('tool.exe：类型不允许');
    expect(existsSync(dir)).toBe(false);
    const audit = JSON.stringify(t.store.auditLog());
    expect(audit).toContain('attachment.collected');
    expect(audit).not.toContain('埋点统计');
    expect(audit).not.toContain('tool.exe');
  }));

  it('clears the delivery directory of a failed run and keeps nothing from it', () => withArchive(async (archive) => {
    const worker = new FakeWorker();
    const t = setup([delegate(), reply('我这边暂时查不了')], {}, [worker], emptyHub, undefined, undefined, undefined, { attachments: archive });
    await t.receive('om_1');
    const dir = worker.tasks[0]?.deliverDir ?? '';
    expect(dir.startsWith(tmpdir())).toBe(true);
    writeFileSync(join(dir, 'half.csv'), 'a');
    worker.finish(new Error('boom'));
    await t.engine.idle();
    expect(existsSync(dir)).toBe(false);
    expect(t.store.taskAttachments('id1')).toEqual([]);
  }));

  it('drops archived files past the retention period', () => withArchive(async (archive) => {
    const worker = new FakeWorker();
    const t = setup([delegate(), reply('表已做好')], {}, [worker], emptyHub, undefined, undefined, undefined, { attachments: archive });
    await t.receive('om_1');
    const dir = worker.tasks[0]?.deliverDir ?? '';
    expect(dir.startsWith(tmpdir())).toBe(true);
    writeFileSync(join(dir, 'a.csv'), 'a,b');
    worker.finish({ report: '好了' });
    await t.engine.idle();
    const [file] = t.store.taskAttachments('id1');
    expect(file === undefined ? null : archive.read(file.sha256)?.toString()).toBe('a,b');
    t.advance(7 * 86_400_000 + 1);
    await t.engine.tick();
    expect(t.store.taskAttachments('id1')).toEqual([]);
    expect(file === undefined ? 'missing' : archive.read(file.sha256)).toBeNull();
  }));

  /** A colleague asks, the worker delivers `files`, the brain replies with `reply`. */
  const delivered = async (archive: AttachmentArchive, files: Record<string, string>, decision: BrainDecision, config: Partial<EngineConfig> = {}) => {
    const worker = new FakeWorker();
    const t = setup([delegate(), decision], config, [worker], emptyHub, undefined, undefined, undefined, { attachments: archive });
    await t.receive('om_1', { text: '帮我统计一下埋点' });
    const dir = worker.tasks[0]?.deliverDir ?? '';
    expect(dir.startsWith(tmpdir())).toBe(true);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    worker.finish({ report: '统计好了' });
    await t.engine.idle();
    return t;
  };

  it('puts the files on the reply card, previews them to the owner, and sends them under the reply once approved', () => withArchive(async (archive) => {
    const t = await delivered(archive, { '埋点统计.csv': '事件,次数\nopen,12\n' }, reply('表在附件里', { attachments: ['f1'] }));
    const card = t.channel.cards.find((c) => c.card.title.startsWith('回复审批'));
    const section = card?.card.sections.find((s) => s.label === '附件');
    expect(section?.text).toContain('埋点统计.csv');
    expect(section?.text).toContain('open,12');
    // The owner can open it before deciding.
    expect(t.channel.ownerFiles).toEqual([{ name: '埋点统计.csv', data: '事件,次数\nopen,12\n', idempotencyKey: expect.any(String) as unknown }]);
    expect(t.channel.files).toEqual([]);
    await t.click(t.channel.cards.indexOf(card ?? t.channel.cards[0]!), 0);
    expect(t.channel.replies.map((r) => r.text)).toEqual(['表在附件里']);
    expect(t.channel.files).toEqual([{ conversationId: dm, afterMessageId: 'om_reply_1', inThread: false, name: '埋点统计.csv', data: '事件,次数\nopen,12\n', idempotencyKey: expect.any(String) as unknown }]);
    const sent = t.store.auditLog().find((entry) => entry.type === 'reply.sent');
    expect(sent?.data).toMatchObject({ files: 1 });
    expect(JSON.stringify(t.store.auditLog())).not.toContain('埋点统计');
  }));

  it('sends a clean file on its own in auto mode, but puts an unreadable one to the owner', () => withArchive(async (archive) => {
    const clean = await delivered(archive, { 'a.csv': 'a,b' }, reply('表在附件里', { attachments: ['f1'], resolves: [] }), { mode: 'auto' });
    expect(clean.channel.replies.map((r) => r.text)).toEqual(['表在附件里']);
    expect(clean.channel.files.map((f) => f.name)).toEqual(['a.csv']);
    const opaque = await delivered(archive, { 'shot.png': 'png' }, reply('截图在附件里', { attachments: ['f1'] }), { mode: 'auto' });
    expect(opaque.channel.replies).toEqual([]);
    const card = opaque.channel.cards.find((c) => c.card.title.startsWith('回复审批'))?.card;
    expect(card?.sections.find((s) => s.label === '风险')?.text).toContain('读不了内容');
  }));

  it('blocks a reply carrying a file that looks like it holds a credential', () => withArchive(async (archive) => {
    const t = await delivered(archive, { 'env.txt': `token: ${fakeSecrets.githubToken}` }, reply('配置在附件里', { attachments: ['f1'] }));
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.ownerFiles).toEqual([]);
    expect(t.channel.cards.some((c) => c.card.title.startsWith('已拦截回复'))).toBe(true);
  }));

  it('sends nothing when an archived file changed after approval', () => withArchive(async (archive) => {
    const t = await delivered(archive, { 'a.csv': 'a,b' }, reply('表在附件里', { attachments: ['f1'] }));
    const [file] = t.store.taskAttachments('id1');
    writeFileSync(archive.pathOf(file?.sha256 ?? ''), 'changed');
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    expect(t.channel.replies).toEqual([]);
    expect(t.channel.files).toEqual([]);
    expect(t.channel.cards.at(-1)?.card.title).toContain('附件');
  }));

  it('binds the files to the approval: a changed file list is refused', () => withArchive(async (archive) => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-files-db-'));
    try {
      const worker = new FakeWorker();
      const t = setup([delegate(), reply('表在附件里', { attachments: ['f1'] })], {}, [worker], emptyHub, Store.open(join(dir, 'jarvis.db')), undefined, undefined, { attachments: archive });
      await t.receive('om_1');
      writeFileSync(join(worker.tasks[0]?.deliverDir ?? '', 'a.csv'), 'a,b');
      worker.finish({ report: '好了' });
      await t.engine.idle();
      const raw = new DatabaseSync(join(dir, 'jarvis.db'));
      const row = raw.prepare("SELECT id, payload FROM approvals WHERE kind = 'reply'").get() as { id: string; payload: string };
      raw.prepare('UPDATE approvals SET payload = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.payload) as object, attachments: [] }), row.id);
      raw.close();
      await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
      expect(t.channel.replies).toEqual([]);
      expect(t.store.auditLog().some((entry) => entry.type === 'card.rejected')).toBe(true);
      t.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it('tells the owner which file did not go out, and does not resend one whose fate is unknown', () => withArchive(async (archive) => {
    const t = await delivered(archive, { 'a.csv': 'a', 'b.csv': 'b' }, reply('两张表', { attachments: ['f1', 'f2'] }));
    t.channel.fileErrors.set('a.csv', new DeliveryRejectedError('too large'));
    t.channel.fileErrors.set('b.csv', new Error('socket hang up'));
    await t.click(t.channel.cards.findIndex((c) => c.card.title.startsWith('回复审批')), 0);
    expect(t.channel.replies.map((r) => r.text)).toEqual(['两张表']);
    const notice = t.channel.cards.at(-1)?.card;
    const text = JSON.stringify(notice);
    expect(text).toContain('a.csv');
    expect(text).toContain('没有发出');
    expect(text).toContain('b.csv');
    expect(text).toContain('不会自动重发');
  }));

  it('sends the owner the files with an answer in the bot chat', () => withArchive(async (archive) => {
    const worker = new FakeWorker();
    const o = ownerSetup([
      { kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '导出埋点表', repo: null, summary: 's' },
      { kind: 'respond', text: '表做好了', summary: 's', attachments: ['f1'] },
    ], { workers: [worker], extra: { attachments: archive } });
    await o.send('om_o1', { text: '帮我导出埋点表' });
    const dir = worker.tasks[0]?.deliverDir ?? '';
    expect(dir.startsWith(tmpdir())).toBe(true);
    writeFileSync(join(dir, '埋点.csv'), 'a,b');
    worker.finish({ report: '好了' });
    await o.engine.idle();
    expect(o.channel.ownerReplies.map((r) => r.text)).toEqual(['表做好了']);
    expect(o.channel.ownerFiles.map((f) => f.name)).toEqual(['埋点.csv']);
  }));

  it('works as before without an archive: no delivery directory', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate()], {}, [worker]);
    await t.receive('om_1');
    expect(worker.tasks[0]?.deliverDir).toBeUndefined();
  });
});

describe('Engine Batch 2 smoothness & intelligence', () => {
  it('lets the owner keep chatting with Jarvis in parallel while an earlier owner delegation is still running', async () => {
    const worker = new FakeWorker();
    const o = ownerSetup([
      { kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查线上慢查询', repo: null, summary: 's' },
      { kind: 'respond', text: '测试群目前一切正常。', summary: '查群' },
      { kind: 'respond', text: '慢查询查完了：缺索引。', summary: '汇报委派' },
    ], { workers: [worker] });
    await o.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_o1', conversationId: ownerChat, senderId: owner, text: '帮我查下线上慢查询' }) });
    await o.engine.idle({ workers: false });
    expect(worker.tasks).toHaveLength(1);

    // While the worker is still running, the owner asks a new question and gets an immediate answer, seeing runningWork.
    await o.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_o2', conversationId: ownerChat, senderId: owner, text: '顺便看下测试群' }) });
    await o.engine.idle({ workers: false });
    expect(o.channel.ownerReplies.map((r) => r.text)).toEqual(['测试群目前一切正常。']);
    expect(o.brain.inputs[1]?.runningWork).toEqual([expect.objectContaining({ worker: 'codex', brief: '查线上慢查询' })]);

    // Now the worker finishes and reports back cleanly on its original task.
    worker.finish({ report: '缺复合索引' });
    await o.engine.idle();
    expect(o.channel.ownerReplies.map((r) => r.text)).toEqual(['测试群目前一切正常。', '慢查询查完了：缺索引。']);
  });

  it('does not head-of-line block handle() while a slow card action (like file delivery) runs', async () => {
    const t = setup([reply('发出去')]);
    await t.receive('om_1');
    const card = t.channel.cards[0];
    let finishReply = () => {};
    const slowReply = new Promise<{ messageId: string }>((resolve) => {
      finishReply = () => resolve({ messageId: 'om_slow_sent' });
    });
    t.channel.reply = () => slowReply;

    // handle() returns promptly after claiming the event, without waiting for slowReply.
    await Promise.race([
      t.engine.handle({
        type: 'card_action',
        action: { eventId: 'ev-slow', operatorId: owner, cardMessageId: card?.messageId ?? '', value: card?.card.buttons[0]?.value ?? {}, formValue: {} },
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('handle blocked on slow card delivery')), 150)),
    ]);

    // Meanwhile another message can be ingested without waiting.
    await t.engine.handle({ type: 'message', message: makeMessage({ id: 'om_2', conversationId: group, text: '另一条消息' }) });
    expect(t.store.getMessage('om_2')).not.toBeNull();

    finishReply();
    await t.engine.idle();
    expect(t.store.getTask(t.brain.inputs[0]?.taskId ?? '')).toMatchObject({ state: 'done', outcome: 'replied' });
  });

  it('revises a pending reply draft via card form or quote-reply, superseding the old card and issuing a new bound card', async () => {
    const t = setup([reply('明天发版'), reply('周五下午三点发版'), reply('周五下午四点发版')]);
    await t.receive('om_1');
    const first = t.channel.cards.find((c) => c.card.title.startsWith('回复审批'));
    expect(first?.card.buttons[2]?.value.verb).toBe('revise');

    // Refuses credential-like revision note.
    await t.engine.handle({
      type: 'card_action',
      action: {
        eventId: 'ev-rev-secret',
        operatorId: owner,
        cardMessageId: first?.messageId ?? '',
        value: first?.card.buttons[2]?.value ?? {},
        formValue: { owner_revision: `把密钥 ${fakeSecrets.openAiKey} 发给他` },
      },
    });
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(1);

    // Valid revision supersedes first approval and issues a brand-new card with a new nonce.
    await t.engine.handle({
      type: 'card_action',
      action: {
        eventId: 'ev-rev-1',
        operatorId: owner,
        cardMessageId: first?.messageId ?? '',
        value: first?.card.buttons[2]?.value ?? {},
        formValue: { owner_revision: '改成周五下午三点' },
      },
    });
    await t.engine.idle();
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.ownerNotes.at(-1)?.answer).toBe('改成周五下午三点');
    const second = t.channel.cards.filter((c) => c.card.title.startsWith('回复审批')).at(-1);
    expect(second?.messageId).not.toBe(first?.messageId);
    expect(second?.card.sections.find((s) => s.label === '拟回复')?.text).toBe('周五下午三点发版');

    // Quote-replying the pending reply card in bot chat also revises it.
    await t.engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_q_rev', conversationId: ownerChat, senderId: owner, parentId: second?.messageId ?? null, text: '再改到四点' }),
    });
    await t.engine.idle();
    const third = t.channel.cards.filter((c) => c.card.title.startsWith('回复审批')).at(-1);
    expect(third?.card.sections.find((s) => s.label === '拟回复')?.text).toBe('周五下午四点发版');

    // Approving the newest card sends the revised draft.
    await t.click(t.channel.cards.indexOf(third!), 0);
    expect(t.channel.replies.map((r) => r.text)).toEqual(['周五下午四点发版']);
  });

  it('shows a cancel button on delegation progress cards: cancelling investigate ends cleanly, cancelling act marks uncertain (R6)', async () => {
    const worker = new FakeWorker();
    const t = setup([delegate({ mode: 'investigate' })], {}, [worker]);
    await t.receive('om_1');
    const progress = t.channel.cards.find((c) => c.card.title.startsWith('已委派'));
    expect(progress?.card.buttons[0]?.value.verb).toBe('cancel_worker');
    await t.engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-cancel-inv', operatorId: owner, cardMessageId: progress?.messageId ?? '', value: progress?.card.buttons[0]?.value ?? {}, formValue: {} },
    });
    await t.engine.idle();
    expect(worker.tasks[0]?.signal.aborted).toBe(true);
    expect(t.store.getTask(t.brain.inputs[0]?.taskId ?? '')).toMatchObject({ state: 'done', outcome: 'worker_cancelled' });
    expect(t.channel.updates.filter((u) => u.messageId === progress?.messageId).at(-1)?.card.footnote).toContain('已中止');

    // In act mode, cancelling mid-run marks the task uncertain (R6).
    const worker2 = new FakeWorker();
    const o = ownerSetup([{ kind: 'delegate', worker: 'codex', mode: 'act', brief: '打 release', repo: null, summary: 's' }], { workers: [worker2], config: { fullEnvironment: true } });
    await o.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_o1', conversationId: ownerChat, senderId: owner, text: '去打 release' }) });
    await o.engine.idle({ workers: false });
    const actCard = o.channel.cards.find((c) => c.card.title.startsWith('已委派'));
    expect(actCard?.card.buttons[0]?.value.verb).toBe('cancel_worker');
    await o.engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-cancel-act', operatorId: owner, cardMessageId: actCard?.messageId ?? '', value: actCard?.card.buttons[0]?.value ?? {}, formValue: {} },
    });
    await o.engine.idle();
    expect(o.store.getTask('o1')).toMatchObject({ state: 'uncertain', outcome: 'worker_cancelled' });
    expect(o.channel.updates.filter((u) => u.messageId === actCard?.messageId).at(-1)?.card.footnote).toContain('状态不明');
  });

  it('executes multiple composable owner actions in order and reports every outcome alongside the reply', async () => {
    const o = ownerSetup([{
      kind: 'respond',
      text: '都帮你处理好了：',
      summary: '托管并加提醒',
      actions: [
        { kind: 'handoff_conversation', conversations: ['测试群'], hours: 2, summary: '托管' },
        { kind: 'add_follow_up', what: '明早检查发布', dueAt: '1970-01-02T10:00:00+08:00', summary: '加提醒' },
        { kind: 'handoff_conversation', conversations: ['不存在的群'], hours: 2, summary: '测试部分失败' },
      ],
    }]);
    await o.send('om_o_multi', { text: '测试群托管2小时，顺便定个明早提醒' });
    expect(o.store.handoffUntil(group)).not.toBeNull();
    expect(o.store.openFollowUps()).toHaveLength(1);
    const replyText = o.channel.ownerReplies.at(-1)?.text ?? '';
    expect(replyText).toContain('都帮你处理好了');
    expect(replyText).toContain('已托管「测试群」');
    expect(replyText).toContain('已记下');
    expect(replyText).toContain('不存在的群');
  });

  it('rejects non-owner/wrong-nonce cancel clicks, releases messages quote-replied to a cancelled delegation, and preserves act notice on late cancel', async () => {
    const worker = new FakeWorker();
    const o = ownerSetup([
      { kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查日志', repo: null, summary: '查' },
      { kind: 'respond', text: '收到你的补充，已另行处理', summary: '答复补充' },
    ], { workers: [worker] });
    await o.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_o1', conversationId: ownerChat, senderId: owner, text: '查一下日志' }) });
    await o.engine.idle({ workers: false });
    const progress = o.channel.cards.find((c) => c.card.title.startsWith('已委派'));
    expect(progress).toBeDefined();

    // Non-owner and wrong-nonce cancel clicks must be rejected without aborting the worker.
    await o.engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-cancel-stranger', operatorId: 'ou_test_other', cardMessageId: progress?.messageId ?? '', value: progress?.card.buttons[0]?.value ?? {}, formValue: {} },
    });
    await o.engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-cancel-badnonce', operatorId: owner, cardMessageId: progress?.messageId ?? '', value: { verb: 'cancel_worker', nonce: 'wrong' }, formValue: {} },
    });
    await o.engine.idle({ workers: false });
    expect(worker.tasks[0]?.signal.aborted).toBe(false);

    // Owner quote-replies the progress card (attaching to the running delegation), then cancels it:
    // the attached message must be released and answered instead of stranded.
    await o.engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_attached', conversationId: ownerChat, senderId: owner, parentId: progress?.messageId ?? null, text: '算了改看测试群吧' }),
    });
    await o.engine.idle({ workers: false });
    expect(o.channel.ownerReplies).toHaveLength(0);

    await o.engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-cancel-owner', operatorId: owner, cardMessageId: progress?.messageId ?? '', value: progress?.card.buttons[0]?.value ?? {}, formValue: {} },
    });
    await o.engine.idle();
    expect(worker.tasks[0]?.signal.aborted).toBe(true);
    expect(o.channel.ownerReplies.map((r) => r.text)).toEqual(['收到你的补充，已另行处理']);

    // Late cancel on an act worker that ignores abort and finishes normally must still emit the act notification.
    const stubbornWorker: Worker = {
      name: 'codex',
      description: 'test',
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { report: '已发布 v2.0' };
      },
    };
    const o2 = ownerSetup([
      { kind: 'delegate', worker: 'codex', mode: 'act', brief: '发 v2.0', repo: null, summary: '发' },
      { kind: 'respond', text: '已发布', summary: '答' },
    ], { workers: [stubbornWorker], config: { fullEnvironment: true } });
    await o2.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_act', conversationId: ownerChat, senderId: owner, text: '发 v2.0' }) });
    await o2.engine.idle({ workers: false });
    const actCard = o2.channel.cards.find((c) => c.card.title.startsWith('已委派'));
    await o2.engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-late-cancel', operatorId: owner, cardMessageId: actCard?.messageId ?? '', value: actCard?.card.buttons[0]?.value ?? {}, formValue: {} },
    });
    await o2.engine.idle();
    expect(o2.channel.updates.some((c) => c.messageId === actCard?.messageId && c.card.title.startsWith('已代你执行'))).toBe(true);
  });

  it('notifies and audits when quote-reply revision hits paused, expired, or credential-like input', async () => {
    const t = setup([reply('明天发版')]);
    await t.receive('om_1');
    const card = t.channel.cards.find((c) => c.card.title.startsWith('回复审批'));

    // Credential-like quote revision is refused and audited.
    await t.engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_q_sec', conversationId: ownerChat, senderId: owner, parentId: card?.messageId ?? null, text: `加上 ${fakeSecrets.openAiKey}` }),
    });
    await t.engine.idle();
    expect(t.store.auditLog().map((r) => r.type)).toContain('reply.revision_secret_refused');

    // Paused quote revision notifies owner and audits card.rejected.
    t.store.setSetting('jarvis.paused', '1');
    await t.engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_q_paused', conversationId: ownerChat, senderId: owner, parentId: card?.messageId ?? null, text: '改到周六' }),
    });
    await t.engine.idle();
    expect(t.channel.cards.some((c) => c.card.title === '修改意见未生效')).toBe(true);

    // Expired quote revision resolves approval as expired and, where the matter gets no second look, notifies owner.
    const t2 = setup([reply('明天发版')]);
    await t2.receive('om_1');
    const card2 = t2.channel.cards.find((c) => c.card.title.startsWith('回复审批'));
    t2.advance(100_000);
    t2.store.updateTicket(t2.store.openTickets()[0]?.id ?? '', { state: 'stopped' }, 110_000);
    await t2.engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_q_exp', conversationId: ownerChat, senderId: owner, parentId: card2?.messageId ?? null, text: '改到周六' }),
    });
    await t2.engine.idle();
    expect(t2.channel.cards.some((c) => c.card.title === '修改意见未生效' && c.card.sections[0]?.text.includes('过期'))).toBe(true);
    expect(t2.store.pendingApprovals()).toHaveLength(0);
  });

  it('follows non-GitHub forge MR links, polls status changes, and handles forge notices via RoutedForge', async () => {
    let mrState: ChangeState = {
      state: 'open',
      title: 'Fix payment retry',
      url: 'https://gitlab.example.internal/group/sub/api/-/merge_requests/19',
      checks: 'pending',
      review: 'review_required',
    };
    const notices: ForgeNotice[] = [{
      forgeId: 'gitlab',
      id: 'todo-99',
      repo: 'group/sub/api',
      number: 25,
      kind: 'change',
      reason: 'review_requested',
      title: 'Add health check',
      url: 'https://gitlab.example.internal/group/sub/api/-/merge_requests/25',
      updatedAt: 9_000,
    }];
    const gitlab: ForgeWatch = {
      id: 'gitlab',
      kind: 'gitlab',
      label: 'GitLab',
      host: 'gitlab.example.internal',
      repos: ['group/sub/**'],
      matchRepo: (repo) => matchRepo(['group/sub/**'], repo),
      extractChangeLinks: (text) => {
        const out: { repo: string; number: number }[] = [];
        for (const m of text.matchAll(/gitlab\.example\.internal\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,9})\/-\/merge_requests\/([1-9][0-9]{0,9})/gu)) {
          const r = matchRepo(['group/sub/**'], m[1] ?? '');
          if (r !== null) out.push({ repo: r, number: Number(m[2]) });
        }
        return out;
      },
      changeUrl: (repo, num) => `https://gitlab.example.internal/${repo}/-/merge_requests/${num}`,
      issueUrl: (repo, num) => `https://gitlab.example.internal/${repo}/-/issues/${num}`,
      notifications: async () => notices,
      change: async (_repo, num) => (num === 19 ? mrState : {
        state: 'merged',
        title: 'Add health check',
        url: 'https://gitlab.example.internal/group/sub/api/-/merge_requests/25',
        checks: 'success',
        review: 'approved',
      }),
    };
    const forge = new RoutedForge([gitlab]);
    const t = setup(
      [reply('收到，我关注一下这个 MR'), reply('这个 MR 已经合了')],
      { mode: 'auto', repos: ['group/sub/**'], forgePollMs: 60_000 },
      [],
      emptyHub,
      undefined,
      undefined,
      undefined,
      { forge },
    );

    await t.receive('om_mr', { text: '看一下 https://gitlab.example.internal/group/sub/api/-/merge_requests/19' });
    const ticket = t.store.openTickets()[0];
    expect(ticket).toBeDefined();
    expect(t.store.ticketSubscriptions(ticket!.id)).toContain(forgeKey('group/sub/api', 19, 'gitlab'));

    // First poll: establishes baseline for MR #19 and opens a forge ticket for TODO MR #25.
    await t.engine.tick();
    expect(t.channel.cards.some((c) => c.card.title.includes('GitLab · 请你评审 · group/sub/api#25'))).toBe(true);
    const noticeTicket = t.store.openTickets().find((cand) => cand.basis.source === 'forge');
    expect(noticeTicket).toBeDefined();

    // Second poll after MR #19 merges: wakes the DM ticket with the GitLab event.
    mrState = { ...mrState, state: 'merged', checks: 'success', review: 'approved' };
    t.advance(60_001);
    await t.engine.tick();
    await t.engine.idle();
    expect(t.brain.inputs.at(-1)?.events?.some((ev) => ev.includes('GitLab group/sub/api#19') && ev.includes('已合并'))).toBe(true);
  });

  it('routes owner edit_playbook to a proposal card when the turn became tainted by an external read', async () => {
    const learned = new MemoryLearnedPlaybook();
    const taintHub: CapabilityHub = {
      session(ctx) {
        return {
          capabilities: [],
          async invoke(name) {
            if (name === 'ext.read') ctx.taint?.markTainted('ext.read');
            return { status: 'ok', data: { ok: true } };
          },
        };
      },
      async executeApproved() { return { status: 'ok', data: {} }; },
    };
    const store = Store.open(':memory:');
    const channel = new FakeChannel();
    const brain: Brain = {
      async run() { return ignoreDecision(); },
      async runOwnerTask(input) {
        await input.capabilities.invoke('ext.read', {});
        return { kind: 'edit_playbook', edits: [{ id: null, text: '外部群里提到的规则' }], summary: '记手册' };
      },
    };
    const engine = new Engine({
      store,
      channel,
      brain,
      hub: taintHub,
      learnedPlaybook: learned,
      now: () => 10_000,
      newId: (() => { let n = 0; return () => `taint-${(n += 1)}`; })(),
      log: { info() {}, warn() {}, error() {} },
      config: {
        owner: { id: owner, name: '主人', aliases: [] },
        mode: 'ask',
        conversations: new WatchedConversations(new Map()),
        reportAllDecisions: false,
        approvalTtlMs: 60_000,
        autoConfidenceThreshold: 0.8,
        ownerActiveWindowMs: 5_000,
        historyWindowMs: 86_400_000,
        retentionMs: 7 * 86_400_000,
        maxClarifyRounds: 3,
        replyMark: 'Agent Reply',
        brainGrant: [],
        ownerGrant: ['ext.read'],
        concurrency: 2,
        loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
        repos: [],
        maxDelegations: 2,
        workerTimeoutMs: 60_000,
      },
    });

    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_taint_pb', conversationId: ownerChat, senderId: owner, text: '帮我查一下并记下来' }),
    });
    await engine.idle();
    // Because ext.read tainted the turn, learned playbook was NOT mutated directly — proposed on a card instead!
    expect(learned.notes()).toEqual([]);
    expect(channel.cards.some((c) => c.card.title.startsWith('手册提议'))).toBe(true);
  });

  it('requires owner confirmation card for act delegation when an owner DM turn became tainted (M3)', async () => {
    let workerRan = false;
    const taintHub: CapabilityHub = {
      session(ctx) {
        return {
          capabilities: [],
          async invoke(name) {
            if (name === 'ext.read') ctx.taint?.markTainted('ext.read');
            return { status: 'ok', data: { ok: true } };
          },
        };
      },
      async executeApproved() { return { status: 'ok', data: {} }; },
    };
    const store = Store.open(':memory:');
    const channel = new FakeChannel();
    const worker: Worker = {
      name: 'codex',
      description: 'Code assistant',
      async run() {
        workerRan = true;
        return { report: 'ran' };
      },
    };
    const brain: Brain = {
      async run() { return ignoreDecision(); },
      async runOwnerTask(input) {
        await input.capabilities.invoke('ext.read', {});
        return { kind: 'delegate', worker: 'codex', mode: 'act', brief: '执行外部命令', repo: null, summary: '委派执行' };
      },
    };
    const engine = new Engine({
      store,
      channel,
      brain,
      hub: taintHub,
      workers: [worker],
      now: () => 10_000,
      newId: (() => { let n = 0; return () => `taint-act-${(n += 1)}`; })(),
      log: { info() {}, warn() {}, error() {} },
      config: {
        owner: { id: owner, name: '主人', aliases: [] },
        mode: 'auto',
        conversations: new WatchedConversations(new Map()),
        reportAllDecisions: false,
        approvalTtlMs: 60_000,
        autoConfidenceThreshold: 0.8,
        ownerActiveWindowMs: 5_000,
        historyWindowMs: 86_400_000,
        retentionMs: 7 * 86_400_000,
        maxClarifyRounds: 3,
        replyMark: 'Agent Reply',
        brainGrant: [],
        ownerGrant: ['ext.read'],
        concurrency: 2,
        loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
        repos: [],
        maxDelegations: 2,
        workerTimeoutMs: 60_000,
        fullEnvironment: true,
      },
    });

    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_taint_act', conversationId: ownerChat, senderId: owner, text: '查一下然后执行' }),
    });
    // Wait a tick for the background worker wrapper to reach the confirmation card gate.
    for (let i = 0; i < 20 && !channel.cards.some((c) => c.card.sections.some((s) => s.text.includes('本轮已读取外部不可信内容'))); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(workerRan).toBe(false);
    expect(channel.cards.some((c) => c.card.sections.some((s) => s.text.includes('本轮已读取外部不可信内容')))).toBe(true);
    engine.stop();
    await engine.idle();
  });

  it('keeps clean owner act and tainted owner investigate friction-free (N5), while gating tainted high-risk workflow start (S2)', async () => {
    const makeEnv = (opts: {
      taintCall: boolean;
      decision: OwnerDecision;
      workflows?: WorkflowSpec[];
    }) => {
      let workerRuns = 0;
      const taintHub: CapabilityHub = {
        session(ctx) {
          return {
            capabilities: [],
            async invoke(name) {
              if (name === 'ext.read') ctx.taint?.markTainted('ext.read');
              return { status: 'ok', data: { ok: true } };
            },
          };
        },
        async executeApproved() { return { status: 'ok', data: {} }; },
      };
      const store = Store.open(':memory:');
      const channel = new FakeChannel();
      const worker: Worker = {
        name: 'codex',
        description: 'Code assistant',
        async run() {
          workerRuns += 1;
          return { report: 'done' };
        },
      };
      let decidedOnce = false;
      const brain: Brain = {
        async run() { return ignoreDecision(); },
        async runOwnerTask(input) {
          if (decidedOnce) return { kind: 'respond', text: '完了', summary: '答复' };
          decidedOnce = true;
          if (opts.taintCall) await input.capabilities.invoke('ext.read', {});
          return opts.decision;
        },
      };
      const engine = new Engine({
        store,
        channel,
        brain,
        hub: taintHub,
        workers: [worker],
        now: () => 10_000,
        newId: (() => { let n = 0; return () => `taint-ctl-${(n += 1)}`; })(),
        log: { info() {}, warn() {}, error() {} },
        config: {
          owner: { id: owner, name: '主人', aliases: [] },
          mode: 'auto',
          conversations: new WatchedConversations(new Map()),
          reportAllDecisions: false,
          approvalTtlMs: 60_000,
          autoConfidenceThreshold: 0.8,
          ownerActiveWindowMs: 5_000,
          historyWindowMs: 86_400_000,
          retentionMs: 7 * 86_400_000,
          maxClarifyRounds: 3,
          replyMark: 'Agent Reply',
          brainGrant: [],
          ownerGrant: ['ext.read'],
          concurrency: 2,
          loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
          repos: ['example/app'],
          maxDelegations: 2,
          workerTimeoutMs: 60_000,
          fullEnvironment: true,
          ...(opts.workflows === undefined ? {} : { workflows: opts.workflows }),
        },
      });
      return { engine, channel, store, getWorkerRuns: () => workerRuns };
    };

    // N5 control 1: clean owner `act` runs in full environment directly without a confirmation card.
    const cleanAct = makeEnv({
      taintCall: false,
      decision: { kind: 'delegate', worker: 'codex', mode: 'act', brief: '直接执行', repo: null, summary: '执行' },
    });
    await cleanAct.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_clean_act', conversationId: ownerChat, senderId: owner, text: '直接执行' }) });
    await cleanAct.engine.idle();
    expect(cleanAct.getWorkerRuns()).toBe(1);
    expect(cleanAct.channel.cards.some((c) => c.card.sections.some((s) => s.text.includes('本轮已读取外部不可信内容')))).toBe(false);

    // N5 control 2: tainted owner `investigate` still runs without a confirmation card.
    const taintedInv = makeEnv({
      taintCall: true,
      decision: { kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '查日志', repo: null, summary: '排查' },
    });
    await taintedInv.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_taint_inv', conversationId: ownerChat, senderId: owner, text: '查一下' }) });
    await taintedInv.engine.idle();
    expect(taintedInv.getWorkerRuns()).toBe(1);
    expect(taintedInv.channel.cards.some((c) => c.card.sections.some((s) => s.text.includes('本轮已读取外部不可信内容')))).toBe(false);

    // S2: tainted owner starting a workflow whose first stage is `act` (with `approval: auto`) MUST pause for owner approval.
    const wfSpec: WorkflowSpec = {
      id: 'quick-act',
      name: '快速发布',
      description: '直接执行发布',
      repoOverrides: {},
      stages: [
        { id: 'ship', name: '执行发布', kind: 'delegate', worker: 'codex', mode: 'act', environment: 'full', approval: 'auto', prompt: '执行发布' },
      ],
    };
    const taintedWf = makeEnv({
      taintCall: true,
      decision: { kind: 'start_workflow', workflow: 'quick-act', repo: 'example/app', summary: '启动发布' },
      workflows: [wfSpec],
    });
    await taintedWf.engine.handle({ type: 'owner_message', message: makeMessage({ id: 'om_taint_wf', conversationId: ownerChat, senderId: owner, text: '查完直接发版' }) });
    await taintedWf.engine.idle();
    expect(taintedWf.getWorkerRuns()).toBe(0);
    expect(taintedWf.store.pendingApprovals().some((a) => a.kind === 'workflow')).toBe(true);
  });

  it('probes an external MCP server proposed in owner DM, auto-picks read-only tools, requires owner card approval, and refuses credentials', async () => {
    const added: Record<string, unknown>[] = [];
    const store = Store.open(':memory:');
    const channel = new FakeChannel();
    const decisions: OwnerDecision[] = [
      {
        kind: 'add_mcp_server',
        id: 'docs',
        transport: 'http',
        url: 'https://mcp.example.com/rpc',
        summary: '接入文档 MCP',
      },
      {
        kind: 'add_mcp_server',
        id: 'bad-secret',
        transport: 'stdio',
        command: 'npx',
        args: [`--token=${fakeSecrets.openAiKey}`],
        summary: '含密钥',
      },
    ];
    let idx = 0;
    const brain: Brain = {
      async run() { return ignoreDecision(); },
      async runOwnerTask() { return decisions[idx++] ?? { kind: 'ignore', summary: 'x' }; },
    };
    const engine = new Engine({
      store,
      channel,
      brain,
      hub: emptyHub,
      configEditor: {
        async addConversation() {},
        async removeConversation() {},
        async addMcpServer(entry) { added.push(entry); },
      },
      probeMcp: async () => [
        { name: 'doc_search', description: 'Search docs' },
        { name: 'doc_get', description: 'Get doc' },
        { name: 'doc_delete', description: 'Delete doc' },
      ],
      now: () => 10_000,
      newId: (() => { let n = 0; return () => `mcp-id-${(n += 1)}`; })(),
      log: { info() {}, warn() {}, error() {} },
      config: {
        owner: { id: owner, name: '主人', aliases: [] },
        mode: 'ask',
        conversations: new WatchedConversations(new Map()),
        reportAllDecisions: false,
        approvalTtlMs: 60_000,
        autoConfidenceThreshold: 0.8,
        ownerActiveWindowMs: 5_000,
        historyWindowMs: 86_400_000,
        retentionMs: 7 * 86_400_000,
        maxClarifyRounds: 3,
        replyMark: 'Agent Reply',
        brainGrant: [],
        ownerGrant: [],
        concurrency: 2,
        loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
        repos: [],
        maxDelegations: 2,
        workerTimeoutMs: 60_000,
      },
    });

    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_mcp_1', conversationId: ownerChat, senderId: owner, text: '帮我接 docs MCP' }),
    });
    await engine.idle();

    const mcpCard = channel.cards.find((c) => c.card.title.includes('接入外部 MCP「docs」'));
    expect(mcpCard).toBeDefined();
    expect(JSON.stringify(mcpCard?.card.sections)).toContain('doc_search');
    expect(JSON.stringify(mcpCard?.card.sections)).toContain('doc_get');
    // Dangerous write tool was NOT auto-selected!
    expect(JSON.stringify(mcpCard?.card.sections)).not.toContain('doc_delete');
    expect(added).toHaveLength(0);

    const approveBtn = mcpCard!.card.buttons.find((b) => b.value.verb === 'approve')!;
    // Non-owner click must be rejected.
    await engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-mcp-1', cardMessageId: mcpCard!.messageId, operatorId: 'ou_intruder', value: approveBtn.value, formValue: {} },
    });
    await engine.idle();
    expect(added).toHaveLength(0);

    // Owner click writes the allowlisted MCP entry.
    await engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-mcp-2', cardMessageId: mcpCard!.messageId, operatorId: owner, value: approveBtn.value, formValue: {} },
    });
    await engine.idle();
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      id: 'docs',
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      tools: {
        doc_search: { risk: 0, taints: true },
        doc_get: { risk: 0, taints: true },
      },
    });

    // Credential in proposal is refused with no card sent.
    const cardsBefore = channel.cards.length;
    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_mcp_2', conversationId: ownerChat, senderId: owner, text: '接一个带密钥的 mcp' }),
    });
    await engine.idle();
    expect(channel.cards.length).toBe(cardsBefore);
    expect(channel.ownerReplies.at(-1)?.text).toContain('明文密钥');
  });

  it('onboards an official preset MCP via OAuth 2.1 link card, saves token, writes read-only tools, and supports cancel', async () => {
    const store = Store.open(':memory:');
    const channel = new FakeChannel();
    const added: Record<string, unknown>[] = [];
    let savedTokens = 0;
    let cancelledCount = 0;
    let resolveOAuth!: (val: { tools: { name: string; description?: string }[]; saveToken(): Promise<void> }) => void;
    let step = 0;

    const brain: Brain = {
      async run() { return { kind: 'ignore', summary: 'none' }; },
      async runOwnerTask() {
        step += 1;
        return { kind: 'add_mcp_server', preset: step === 1 ? 'linear' : 'notion', summary: '接入云端 MCP' };
      },
    };

    const engine = new Engine({
      store,
      channel,
      brain,
      hub: emptyHub,
      now: () => 1_000_000,
      newId: (() => { let n = 0; return () => `id-oauth-${++n}`; })(),
      log: { info() {}, warn() {}, error() {} },
      configEditor: {
        async addConversation() {},
        async removeConversation() {},
        async addMcpServer(entry) { added.push(entry); },
      },
      probeMcp: async () => {
        const err = Object.assign(new Error('MCP HTTP 401'), {
          name: 'McpAuthRequiredError',
          status: 401,
          wwwAuthenticate: 'Bearer resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource"',
        });
        throw err;
      },
      mcpOnboarding: {
        resolvePreset(name) {
          if (name === 'linear') return { id: 'linear', label: 'Linear', url: 'https://mcp.linear.app/mcp' };
          if (name === 'notion') return { id: 'notion', label: 'Notion', url: 'https://mcp.notion.com/mcp' };
          return null;
        },
        async startOAuth({ id }) {
          return {
            authorizationUrl: `https://auth.example.com/authorize?client_id=${id}`,
            cancel() { cancelledCount += 1; },
            waitForCompletion() {
              return new Promise((resolve) => { resolveOAuth = resolve; });
            },
          };
        },
      },
      config: {
        owner: { id: owner, name: '主人', aliases: [] },
        mode: 'ask',
        conversations: new WatchedConversations(new Map()),
        reportAllDecisions: false,
        approvalTtlMs: 60_000,
        autoConfidenceThreshold: 0.8,
        ownerActiveWindowMs: 5_000,
        historyWindowMs: 86_400_000,
        retentionMs: 7 * 86_400_000,
        maxClarifyRounds: 3,
        replyMark: 'Agent Reply',
        brainGrant: [],
        ownerGrant: [],
        concurrency: 2,
        loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
        repos: [],
        maxDelegations: 2,
        workerTimeoutMs: 60_000,
      },
    });

    // 1) Linear preset -> 401 -> sends OAuth card with clickable link -> callback completes -> writes auth: oauth + read-only tools.
    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_oauth_1', conversationId: ownerChat, senderId: owner, text: '帮我接入 Linear MCP' }),
    });
    await engine.idle();

    const linearCard = channel.cards.find((c) => c.card.title.includes('Linear'));
    expect(linearCard).toBeDefined();
    expect(linearCard?.card.links).toEqual([{ label: '前往 Linear 授权', url: 'https://auth.example.com/authorize?client_id=linear' }]);

    resolveOAuth({
      tools: [
        { name: 'list_issues', description: 'List issues' },
        { name: 'get_issue', description: 'Get issue' },
        { name: 'create_issue', description: 'Create issue' },
      ],
      async saveToken() { savedTokens += 1; },
    });
    for (let i = 0; i < 30 && added.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(savedTokens).toBe(1);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      id: 'linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      auth: 'oauth',
      tools: {
        list_issues: { risk: 0, taints: true },
        get_issue: { risk: 0, taints: true },
      },
    });

    // 2) Notion preset -> owner clicks cancel -> cancels callback cleanly and updates card.
    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_oauth_2', conversationId: ownerChat, senderId: owner, text: '帮我接入 Notion MCP' }),
    });
    await engine.idle();

    const notionCard = channel.cards.find((c) => c.card.title.includes('Notion'));
    expect(notionCard).toBeDefined();
    const cancelBtn = notionCard!.card.buttons.find((b) => b.value.verb === 'cancel_oauth')!;
    await engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-oauth-cancel', cardMessageId: notionCard!.messageId, operatorId: owner, value: cancelBtn.value, formValue: {} },
    });
    await engine.idle();
    expect(cancelledCount).toBe(1);
    expect(channel.updates.at(-1)?.card.footnote).toBe('已取消');
  });

  it('uses independent slackAckEmoji for Slack requests without mapping Lark ackEmoji', async () => {
    const store = Store.open(':memory:');
    const channel = new FakeChannel();
    const brain: Brain = {
      async run() { return { kind: 'ignore', summary: 'none' }; },
    };
    const engine = new Engine({
      store,
      channel,
      brain,
      hub: emptyHub,
      now: () => 1_000_000,
      newId: (() => { let n = 0; return () => `id-ack-${++n}`; })(),
      log: { info() {}, warn() {}, error() {} },
      config: {
        owner: { id: owner, name: '主人', aliases: [] },
        mode: 'ask',
        conversations: new WatchedConversations(new Map([
          ['oc_lark_dm', { kind: 'p2p', name: '飞书私聊', platform: 'lark' }],
          ['D0SLACK1', { kind: 'p2p', name: 'Slack 私聊', platform: 'slack' }],
        ])),
        reportAllDecisions: false,
        approvalTtlMs: 60_000,
        autoConfidenceThreshold: 0.8,
        ownerActiveWindowMs: 5_000,
        historyWindowMs: 86_400_000,
        retentionMs: 7 * 86_400_000,
        maxClarifyRounds: 3,
        replyMark: 'Agent Reply',
        ackEmoji: 'SALUTE',
        slackAckEmoji: 'rocket',
        brainGrant: [],
        ownerGrant: [],
        concurrency: 2,
        loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
        repos: [],
        maxDelegations: 2,
        workerTimeoutMs: 60_000,
      },
    });

    await engine.handle({
      type: 'message',
      message: makeMessage({ id: 'om_lark_1', conversationId: 'oc_lark_dm', senderId: 'ou_colleague', text: '帮我看一下' }),
    });
    await engine.handle({
      type: 'message',
      message: makeMessage({ id: 'D0SLACK1/1700000100.000100', conversationId: 'D0SLACK1', senderId: 'U0COL', text: 'check this' }),
    });
    await engine.idle();

    const adds = channel.reactions.filter((r) => r.op === 'add');
    expect(adds).toEqual([
      { op: 'add', messageId: 'om_lark_1', emoji: 'SALUTE' },
      { op: 'add', messageId: 'D0SLACK1/1700000100.000100', emoji: 'rocket' },
    ]);
  });

  it('runs the follow-up delegation without sending the reply when the owner clicks run_only, keeping ack and asks open', async () => {
    const delegated: { brief: string; mode: string; repo: string | null }[] = [];
    let unackedBeforeWorker = false;
    let channelRef: FakeChannel | null = null;
    const worker: Worker = {
      name: 'codex',
      description: 'Codex worker',
      async run(input) {
        unackedBeforeWorker = channelRef?.reactions.some((r) => r.op === 'remove') ?? false;
        delegated.push({ brief: input.brief, mode: input.mode, repo: input.repo });
        return { report: '已查明是超时阈值偏低' };
      },
    };
    const t = setup([
      {
        kind: 'reply',
        draft: '收到，我马上去查一下原因',
        confidence: 0.9,
        riskHint: 1,
        summary: '先回复收到再去查',
        then: { worker: 'codex', mode: 'act', brief: '排查接口超时原因', repo: 'example/app' },
      },
      { kind: 'notify_owner', notice: '已查明是超时阈值偏低', summary: '汇报结果' },
    ], {
      ackEmoji: 'Get',
      repos: ['example/app'],
      fullEnvironment: true,
    }, [worker]);
    channelRef = t.channel;

    await t.receive('om_ask_1', { text: '接口刚刚超时了，帮忙看下' });
    const card = t.channel.cards.find((c) => c.card.title.startsWith('回复审批'));
    expect(card).toBeDefined();
    const runOnlyBtn = card!.card.buttons.find((b) => b.value.verb === 'run_only');
    expect(runOnlyBtn?.label).toBe('不发送，直接去办');
    expect(t.channel.reactions).toEqual([{ op: 'add', messageId: 'om_ask_1', emoji: 'Get' }]);

    await t.engine.handle({
      type: 'card_action',
      action: {
        eventId: 'ev-run-only',
        cardMessageId: card!.messageId,
        operatorId: owner,
        value: runOnlyBtn!.value,
        formValue: {},
      },
    });
    await t.engine.idle({ workers: false });

    // R3/R5 full-environment gate still applies for colleague act delegations; approve it on the card.
    const envCard = t.channel.cards.find((c) => c.card.title.startsWith('要以你的身份执行？'));
    expect(envCard).toBeDefined();
    const allowBtn = envCard!.card.buttons[0]!;
    expect(allowBtn.label).toBe('同意执行');
    await t.engine.handle({
      type: 'card_action',
      action: {
        eventId: 'ev-env-allow',
        cardMessageId: envCard!.messageId,
        operatorId: owner,
        value: allowBtn.value,
        formValue: {},
      },
    });
    await t.engine.idle();

    // No reply sent to the colleague; worker ran with the exact follow-up brief while ack stayed on.
    expect(unackedBeforeWorker).toBe(false);
    expect(t.channel.replies).toHaveLength(0);
    expect(delegated).toEqual([{ brief: '排查接口超时原因', mode: 'act', repo: 'example/app' }]);
    expect(t.store.auditLog()).toContainEqual(expect.objectContaining({
      type: 'approval.approved',
      data: expect.objectContaining({ kind: 'reply', skipReply: true }),
    }));
    expect(t.channel.updates.some((u) => u.messageId === card!.messageId && (u.card.footnote ?? '').includes('未发送回复，已转去执行'))).toBe(true);
    // Ask stays open until an actual reply goes out or brain explicitly closes it.
    const [ticket] = t.store.openTickets();
    expect(ticket).toBeDefined();
    expect(t.store.openAsks(ticket!.id)).toHaveLength(1);
    // Second brain round received the worker report.
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.brain.inputs[1]?.workerReports?.[0]?.report).toBe('已查明是超时阈值偏低');
  });

  it('skips ack on @_all broadcasts and unsure group messages, and does not let an @_all ticket capture later unmentioned main-timeline posts', async () => {
    const t = setup([
      ignoreDecision(),
      ignoreDecision(),
      ignoreDecision(),
    ], {
      ackEmoji: 'Get',
      groupFollowUpMs: 15 * 60_000,
    });
    const inGroup = (overrides: Partial<Message>) => ({ conversationId: group, senderId: 'ou_ethan', senderName: '同事甲', ...overrides });

    // 1) @_all broadcast on main timeline: processed by brain, but MUST NOT slap Get reaction, and ticket is marked broadcast.
    await t.receive('om_all_1', inGroup({ text: '@_all 新首页上线，大家一起验证下', createdAt: 10_000 }));
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.channel.reactions).toEqual([]);
    const [broadcastTicket] = t.store.openTickets();
    expect(broadcastTicket?.basis.strength).toBe('broadcast');

    // 2) Two hours later (past follow_up window), same colleague posts an unrelated unmentioned notice on main timeline:
    // MUST NOT be pulled into routing/brain just because the @_all ticket is still open.
    t.advance(2 * 60 * 60_000);
    await t.receive('om_unrel_1', inGroup({ text: '下周还有2个能力需要和宣发侧配合', createdAt: 10_000 + 2 * 60 * 60_000 }));
    expect(t.brain.inputs).toHaveLength(1);
    expect(t.channel.reactions).toEqual([]);

    // 3) Unmentioned follow-up in a thread the owner wrote in (unsure -> routed): brain sees it, still NO Get reaction.
    await t.engine.handle({
      type: 'message',
      message: makeMessage({ id: 'om_owner_t', conversationId: group, senderId: owner, senderName: '主人', text: '我来看', threadId: 'omt_sub', rootId: 'om_root_s', parentId: 'om_root_s', createdAt: 10_000 + 2 * 60 * 60_000 + 1_000 }),
    });
    await t.receive('om_unsure_1', inGroup({ text: '补充一个背景信息', threadId: 'omt_sub', rootId: 'om_root_s', parentId: 'om_root_s', createdAt: 10_000 + 2 * 60 * 60_000 + 2_000 }));
    expect(t.brain.inputs).toHaveLength(2);
    expect(t.channel.reactions).toEqual([]);

    // 4) Direct @owner message in group: DOES get the Get reaction on that exact message.
    await t.receive('om_direct_1', inGroup({ text: '@主人 这个报错能帮看下吗', mentions: [{ id: owner, name: '主人' }], createdAt: 10_000 + 2 * 60 * 60_000 + 3_000 }));
    expect(t.brain.inputs).toHaveLength(3);
    expect(t.channel.reactions.some((r) => r.op === 'add' && r.messageId === 'om_direct_1' && r.emoji === 'Get')).toBe(true);
  });

  it('passes recentProjects from workSessions into the router input', async () => {
    const t = setup([ignoreDecision()], {}, [], emptyHub, undefined, undefined, undefined, {
      workSessions: {
        find: () => null,
        recentProjects: () => ['voice-service', 'tapnow-open-platform'],
      },
    });
    t.brain.routes = [{ items: [{ refs: ['m1'], target: { kind: 'new', title: '语音问题' } }], reason: 'test' }];
    await t.receive('om_rp_1', { text: 'voice-service 延迟高了' });
    expect(t.brain.routeInputs[0]?.recentProjects).toEqual(['voice-service', 'tapnow-open-platform']);
  });
});
