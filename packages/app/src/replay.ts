import { setTimeout } from 'node:timers/promises';
import { Engine, isTransientModelError, Store } from '@im-jarvis/kernel';
import type { Brain, BrainDecision, BrainInput, ConversationKind, EngineConfig, Message, RouteDecision, RouteInput, WatchedConversation, Worker } from '@im-jarvis/kernel';
import { FakeChannel, emptyHub } from '@im-jarvis/kernel/testing';
import { parse } from 'yaml';

/**
 * Replay evaluation (7.5): synthetic conversations with what should happen,
 * run through the real kernel. The gate (does this wake the brain at all) is
 * free; the brain's decision and the router's choice use the configured model.
 * Run it before changing prompts. Nothing is ever sent: the channel is fake.
 */

const decisionKinds = ['reply', 'delegate', 'ask_owner', 'notify_owner', 'ignore'] as const;
/** These one round may do together. */
const combinable: ReadonlySet<string> = new Set(['reply', 'delegate', 'ask_owner', 'notify_owner']);

export interface ReplayMessage {
  from: string;
  text: string;
  /** The owner wrote it. */
  owner: boolean;
  atOwner: boolean;
  atOthers: boolean;
  bot: boolean;
  thread: string | null;
}

export interface ReplayCase {
  name: string;
  conversation: { kind: ConversationKind; name: string };
  messages: ReplayMessage[];
  /** Candidate tickets for a routing case. */
  tickets: { id: string; title: string; notes: string | null; where: string[]; here: boolean }[];
  /** The topics a matter may be filed under, for a routing case. */
  topics: { name: string; description?: string }[];
  /** `decision`: everything the round should do, no more and no less. `topic`: a name from `topics`, or none. */
  expect: { addressed?: boolean; decision?: BrainDecision['kind'][]; route?: string; topic?: string };
}

export interface ReplayDataset {
  owner: { name: string; aliases: string[] };
  cases: ReplayCase[];
}

/** Written as the topic of a matter that none of them fits. */
const noTopic = 'none';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseReplayDataset(text: string): ReplayDataset {
  const raw = parse(text) as unknown;
  if (!isRecord(raw) || !Array.isArray(raw.cases)) throw new Error('数据集需要 cases 列表');
  const owner = isRecord(raw.owner) ? raw.owner : {};
  const cases = raw.cases.map((item, index): ReplayCase => {
    const name = isRecord(item) && typeof item.name === 'string' ? item.name : `第 ${index + 1} 个用例`;
    const fail = (what: string): never => { throw new Error(`${name}：${what}`); };
    if (!isRecord(item)) return fail('格式不对');
    const conversation = isRecord(item.conversation) ? item.conversation : fail('缺少 conversation');
    if (conversation.kind !== 'p2p' && conversation.kind !== 'group') fail('conversation.kind 只能是 p2p 或 group');
    const messages = Array.isArray(item.messages) ? item.messages : fail('缺少 messages');
    const expectation = isRecord(item.expect) ? item.expect : fail('缺少 expect');
    const decision = expectation.decision === undefined ? undefined : [expectation.decision].flat();
    if (decision !== undefined && (decision.length === 0 || new Set(decision).size !== decision.length || !decision.every((kind) => decisionKinds.includes(kind as never))
      || (decision.length > 1 && !decision.every((kind) => combinable.has(String(kind)))))) {
      fail(`expect.decision 只能是 ${decisionKinds.join(' / ')}；一轮做几件事时写成列表，ignore 不能和别的一起`);
    }
    const topics = (Array.isArray(item.topics) ? item.topics : []).map((topic) => {
      if (!isRecord(topic) || typeof topic.name !== 'string') return fail('topics 每项要有 name');
      return { name: topic.name, ...(typeof topic.description === 'string' ? { description: topic.description } : {}) };
    });
    if (expectation.topic !== undefined && expectation.topic !== noTopic && !topics.some((topic) => topic.name === expectation.topic)) fail('expect.topic 写 topics 里的主题名，或 none');
    if (expectation.addressed !== undefined && typeof expectation.addressed !== 'boolean') fail('expect.addressed 只能是 true 或 false');
    if (expectation.route !== undefined && typeof expectation.route !== 'string') fail('expect.route 写 new、ignore 或工单编号');
    return {
      name,
      conversation: { kind: conversation.kind as ConversationKind, name: typeof conversation.name === 'string' ? conversation.name : name },
      messages: messages.map((message) => {
        if (!isRecord(message) || typeof message.text !== 'string') return fail('每条消息要有 text');
        return {
          from: typeof message.from === 'string' ? message.from : '同事',
          text: message.text,
          owner: message.owner === true,
          atOwner: message.at_owner === true,
          atOthers: message.at_others === true,
          bot: message.bot === true,
          thread: typeof message.thread === 'string' ? message.thread : null,
        };
      }),
      tickets: (Array.isArray(item.tickets) ? item.tickets : []).map((ticket) => {
        if (!isRecord(ticket) || typeof ticket.id !== 'string' || typeof ticket.title !== 'string') return fail('tickets 每项要有 id 和 title');
        return {
          id: ticket.id,
          title: ticket.title,
          notes: typeof ticket.notes === 'string' ? ticket.notes : null,
          where: Array.isArray(ticket.where) ? ticket.where.filter((place): place is string => typeof place === 'string') : [],
          here: ticket.here === true,
        };
      }),
      topics,
      expect: {
        ...(typeof expectation.addressed === 'boolean' ? { addressed: expectation.addressed } : {}),
        ...(decision === undefined ? {} : { decision: decision as BrainDecision['kind'][] }),
        ...(typeof expectation.route === 'string' ? { route: expectation.route } : {}),
        ...(typeof expectation.topic === 'string' ? { topic: expectation.topic } : {}),
      },
    };
  });
  return {
    owner: {
      name: typeof owner.name === 'string' ? owner.name : '主人',
      aliases: Array.isArray(owner.aliases) ? owner.aliases.filter((alias): alias is string => typeof alias === 'string') : [],
    },
    cases,
  };
}

export interface Score { total: number; correct: number }

export interface ReplayResult {
  gate: Score;
  decision: Score;
  route: Score;
  topic: Score;
  mismatches: string[];
  /** What the model could not be reached for, after trying again: in no score, since it says nothing about the model. */
  unmeasured: string[];
}

export interface ReplayOptions {
  /** Waits before calling a model that could not be reached again; one call more than there are waits. */
  retryDelaysMs?: readonly number[];
}

const defaultRetryDelaysMs = [1_000, 3_000, 5_000, 10_000, 20_000];
/** This many calls in a row given up on: the connection is down, and the rest would only wait in vain. */
const maxGivenUp = 3;

/** Makes calls to the model, each again while it cannot be reached; none any more once the connection is down. */
function persistently(delays: readonly number[]): <T>(call: () => Promise<T>) => Promise<T> {
  let givenUp = 0;
  let down: unknown = null;
  return async (call) => {
    if (givenUp >= maxGivenUp) throw down;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const answer = await call();
        givenUp = 0;
        return answer;
      } catch (error) {
        const delay = delays[attempt];
        if (isTransientModelError(error) && delay !== undefined) {
          await setTimeout(delay);
          continue;
        }
        givenUp = isTransientModelError(error) ? givenUp + 1 : 0;
        down = error;
        throw error;
      }
    }
  };
}

const ownerId = 'ou_replay_owner';
const chatId = 'oc_replay_chat';
const quiet = { info() {}, warn() {}, error() {} };

const replayWorker: Worker = {
  name: 'codex',
  description: '读代码、跑命令、排查问题；在主人电脑上可以替主人办事（推提交、打 release、触发流水线等）。',
  run: async () => ({ report: '（回放：助手不实际运行）' }),
};

/** A round the kernel woke the brain for: what it decided to do, or why nothing came of it. */
type Round = { kinds: BrainDecision['kind'][] } | { error: unknown };

/** Keeps every round of a case; without a real brain, ignores everything (gate only). */
class RecordingBrain implements Brain {
  readonly rounds: Round[] = [];
  readonly #inner: Pick<Brain, 'run'> | null;

  constructor(inner: Pick<Brain, 'run'> | null) {
    this.#inner = inner;
  }

  async run(input: BrainInput): Promise<BrainDecision> {
    try {
      const decision: BrainDecision = this.#inner === null ? { kind: 'ignore', summary: 'replay' } : await this.#inner.run(input);
      this.rounds.push({ kinds: [decision, ...(decision.also ?? [])].map((action) => action.kind) });
      return decision;
    } catch (error) {
      this.rounds.push({ error });
      throw error;
    }
  }
}

function engineConfig(dataset: ReplayDataset, conversation: WatchedConversation): EngineConfig {
  return {
    owner: { id: ownerId, name: dataset.owner.name, aliases: dataset.owner.aliases },
    mode: 'ask',
    conversations: new Map([[chatId, conversation]]),
    reportAllDecisions: false,
    approvalTtlMs: 3_600_000,
    autoConfidenceThreshold: 0.85,
    ownerActiveWindowMs: 0,
    historyWindowMs: 86_400_000,
    retentionMs: 7 * 86_400_000,
    maxClarifyRounds: 3,
    replyMark: 'Agent Reply',
    brainGrant: [],
    concurrency: 1,
    loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
    repos: [],
    maxDelegations: 5,
    workerTimeoutMs: 60_000,
    // The replay tries again itself.
    brainRetryDelaysMs: [],
  };
}

/** Plays one case's messages into a fresh in-memory kernel; returns the brain's rounds in order. */
async function replayCase(dataset: ReplayDataset, testCase: ReplayCase, inner: Pick<Brain, 'run'> | null): Promise<Round[]> {
  const store = Store.open(':memory:');
  const brain = new RecordingBrain(inner);
  let clock = 1_000_000;
  const senders = new Map<string, string>();
  const senderId = (message: ReplayMessage) => {
    if (message.owner) return ownerId;
    if (!senders.has(message.from)) senders.set(message.from, `ou_replay_${senders.size + 1}`);
    return senders.get(message.from) ?? 'ou_replay_x';
  };
  const engine = new Engine({
    store,
    channel: new FakeChannel(),
    brain,
    hub: emptyHub,
    // A stand-in Codex: delegating is scored as a decision; nothing runs.
    workers: [replayWorker],
    config: engineConfig(dataset, { kind: testCase.conversation.kind, name: testCase.conversation.name }),
    now: () => clock,
    newId: (() => { let n = 0; return () => `replay-${(n += 1)}`; })(),
    log: quiet,
  });
  try {
    for (const [index, message] of testCase.messages.entries()) {
      clock += 1_000;
      const event: Message = {
        id: `om_replay_${index + 1}`,
        conversationId: chatId,
        senderId: senderId(message),
        senderName: message.owner ? dataset.owner.name : message.from,
        senderIsBot: message.bot,
        text: message.text,
        mentions: [
          ...(message.atOwner ? [{ id: ownerId, name: dataset.owner.name }] : []),
          ...(message.atOthers ? [{ id: 'ou_replay_other', name: '其他人' }] : []),
        ],
        parentId: null,
        rootId: message.thread,
        threadId: message.thread,
        createdAt: clock,
        recalled: false,
      };
      await engine.handle({ type: 'message', message: event });
      await engine.idle({ workers: false });
    }
    return brain.rounds;
  } finally {
    engine.stop();
    store.close();
  }
}

/** Runs every case; `brain` null checks the gate only and spends no tokens. */
export async function runReplay(
  dataset: ReplayDataset,
  brain: (Pick<Brain, 'run'> & { route?: Brain['route'] }) | null,
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const none = (): Score => ({ total: 0, correct: 0 });
  const result: ReplayResult = { gate: none(), decision: none(), route: none(), topic: none(), mismatches: [], unmeasured: [] };
  const reach = persistently(options.retryDelaysMs ?? defaultRetryDelaysMs);
  const reached = brain === null ? null : { run: async (input: BrainInput) => await reach(async () => await brain.run(input)) };
  const noAnswer = (error: unknown) => `没有结果（${error instanceof Error ? error.message : String(error)}）`;
  // Always in one order, so that what a round did reads the same however it was put.
  const inOrder = (kinds: readonly string[]) => decisionKinds.filter((kind) => kinds.includes(kind)).join(' + ') || kinds.join(' + ');
  for (const testCase of dataset.cases) {
    const routing = testCase.expect.route !== undefined || testCase.expect.topic !== undefined;
    if (!routing || testCase.expect.addressed !== undefined || testCase.expect.decision !== undefined) {
      // The gate alone needs no model.
      const rounds = await replayCase(dataset, testCase, testCase.expect.decision === undefined ? null : reached);
      const addressed = rounds.length > 0;
      const expectedAddressed = testCase.expect.addressed ?? testCase.expect.decision !== undefined;
      result.gate.total += 1;
      if (addressed === expectedAddressed) result.gate.correct += 1;
      else result.mismatches.push(`${testCase.name}：应${expectedAddressed ? '' : '不'}唤醒大脑，实际${addressed ? '' : '没有'}唤醒`);
      if (brain !== null && testCase.expect.decision !== undefined) {
        const [round] = rounds;
        if (round !== undefined && 'error' in round && isTransientModelError(round.error)) {
          result.unmeasured.push(`${testCase.name}：大脑决策`);
        } else {
          result.decision.total += 1;
          const expected = inOrder(testCase.expect.decision);
          const actual = round === undefined ? '（未唤醒）' : 'error' in round ? noAnswer(round.error) : inOrder(round.kinds);
          if (actual === expected) result.decision.correct += 1;
          else result.mismatches.push(`${testCase.name}：大脑决策应为 ${expected}，实际 ${actual}`);
        }
      }
    }
    const route = brain?.route?.bind(brain);
    if (routing && route !== undefined) {
      const input: Omit<RouteInput, 'signal'> = {
        messages: testCase.messages.map((message, index) => ({ ref: `m${index + 1}`, from: message.from, text: message.text })),
        conversation: testCase.conversation,
        tickets: testCase.tickets.map((ticket) => ({ ...ticket, asks: [] })),
        ...(testCase.topics.length === 0 ? {} : { topics: testCase.topics.map((topic, index) => ({ ref: `t${index + 1}`, ...topic, facts: [] })) }),
      };
      let decision: RouteDecision;
      try {
        decision = await reach(async () => await route({ ...input, signal: AbortSignal.timeout(120_000) }));
      } catch (error) {
        const offline = isTransientModelError(error);
        for (const [label, score, expected] of [['路由', result.route, testCase.expect.route], ['主题', result.topic, testCase.expect.topic]] as const) {
          if (expected === undefined) continue;
          if (offline) result.unmeasured.push(`${testCase.name}：${label}`);
          else {
            score.total += 1;
            result.mismatches.push(`${testCase.name}：${label}应为 ${expected}，实际 ${noAnswer(error)}`);
          }
        }
        continue;
      }
      // A case names one place for its messages: where the last of them went.
      const last = `m${testCase.messages.length}`;
      const item = decision.items.find((candidate) => candidate.refs.includes(last));
      const target = item?.target;
      if (testCase.expect.route !== undefined) {
        result.route.total += 1;
        const actual = target === undefined ? '（未分配）' : target.kind === 'join' ? target.ticketId : target.kind;
        if (actual === testCase.expect.route) result.route.correct += 1;
        else result.mismatches.push(`${testCase.name}：路由应为 ${testCase.expect.route}，实际 ${actual}`);
      }
      if (testCase.expect.topic !== undefined) {
        result.topic.total += 1;
        const actual = item?.topic === undefined ? '（没有说）' : item.topic === null ? noTopic
          : input.topics?.find((topic) => topic.ref === item.topic)?.name ?? `（没有这个主题：${item.topic}）`;
        if (actual === testCase.expect.topic) result.topic.correct += 1;
        else result.mismatches.push(`${testCase.name}：主题应为 ${testCase.expect.topic}，实际 ${actual}`);
      }
    }
  }
  return result;
}

const percent = (score: Score) => (score.total === 0 ? '—' : `${Math.round((score.correct / score.total) * 100)}%`);

export function formatReplayReport(result: ReplayResult): string[] {
  const line = (label: string, score: Score) => `${label}：${score.correct}/${score.total}（${percent(score)}）`;
  return [
    line('唤醒判定', result.gate),
    ...(result.decision.total === 0 ? [] : [line('大脑决策', result.decision)]),
    ...(result.route.total === 0 ? [] : [line('路由', result.route)]),
    ...(result.topic.total === 0 ? [] : [line('主题归类', result.topic)]),
    ...(result.mismatches.length === 0 ? [] : ['不一致：', ...result.mismatches.map((mismatch) => `- ${mismatch}`)]),
    ...(result.unmeasured.length === 0 ? [] : ['没测成（连不上模型，不计入准确率）：', ...result.unmeasured.map((what) => `- ${what}`)]),
  ];
}
