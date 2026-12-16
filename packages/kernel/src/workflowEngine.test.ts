import { describe, expect, it, vi } from 'vitest';
import { WatchedConversations } from './conversations.ts';
import { Engine } from './engine.ts';
import { forgeCapabilities, matchRepo, RoutedForge } from './forge.ts';
import type { ChangeCheckItem, ChangeState, ForgePlugin } from './forge.ts';
import { Store } from './store.ts';
import { FakeChannel, emptyHub, fakeSecrets, makeMessage } from './testing.ts';
import type { Brain, BrainDecision, CapabilityContext, CapabilityHub, CapabilityResult, CapabilitySession, OwnerDecision, ProposedChange, Worker, WorkerTask } from './types.ts';
import { validateWorkflowSpec } from './workflow.ts';
import type { WorkflowSpec } from './workflow.ts';

const owner = 'ou_test_owner';
const ownerChat = 'oc_test_owner';
const dm = 'oc_test_dm';

function makeSpec(raw: unknown): WorkflowSpec {
  const res = validateWorkflowSpec(raw);
  if (!res.ok) throw new Error(`invalid test spec: ${res.errors.join('; ')}`);
  return res.spec;
}

/** Minimal in-test Hub backed by real `forgeCapabilities` so R4 risk checks execute for real. */
function makeForgeHub(forge: RoutedForge<ForgePlugin>, store: Store): CapabilityHub {
  const caps = forgeCapabilities({
    forge,
    changes: (id) => {
      const stored = store.getChange(id);
      return stored === null ? null : { contentHash: stored.contentHash, change: stored.payload as ProposedChange };
    },
  });
  const byName = new Map(caps.map((cap) => [cap.name, cap]));
  return {
    session(ctx: CapabilityContext, grant: readonly string[]): CapabilitySession {
      const allowed = grant.map((name) => byName.get(name)).filter((c) => c !== undefined);
      return {
        capabilities: allowed.map((c) => ({ name: c.name, description: c.description, parameters: c.parameters, ...(c.readOnly ? { readOnly: true } : {}) })),
        async invoke(name: string, args: unknown): Promise<CapabilityResult> {
          const cap = byName.get(name);
          if (cap === undefined || !grant.includes(name)) return { status: 'denied', reason: 'not granted' };
          const level = cap.risk(args, ctx);
          if (level >= 3) return { status: 'denied', reason: 'L3 refused' };
          if (level === 2) {
            if (ctx.requestApproval === undefined) return { status: 'denied', reason: 'no approval channel' };
            const approvalId = await ctx.requestApproval({
              capability: name,
              args,
              targets: cap.targets(args, ctx),
              level,
              description: cap.describe?.(args) ?? name,
            });
            return { status: 'pending_approval', reason: 'approval required', approvalId };
          }
          const data = await cap.execute(args, ctx);
          return { status: 'ok', data };
        },
      };
    },
    async executeApproved(ctx: CapabilityContext, name: string, args: unknown): Promise<CapabilityResult> {
      const cap = byName.get(name);
      if (cap === undefined) return { status: 'denied', reason: 'unknown' };
      if (cap.risk(args, ctx) >= 3) return { status: 'denied', reason: 'L3 refused' };
      const data = await cap.execute(args, ctx);
      return { status: 'ok', data };
    },
  };
}

function makeFakeForge(options: {
  checksRef: { state: ChangeState; items: ChangeCheckItem[] };
  onMerge: (input: { repo: string; number: number; headSha: string; method: string }) => void;
}): RoutedForge<ForgePlugin> {
  let prSeq = 41;
  const plugin: ForgePlugin = {
    id: 'github',
    kind: 'github',
    label: 'GitHub',
    host: 'github.com',
    repos: ['my-org/*'],
    autoDraftRepos: ['my-org/web-app'],
    allowMergeRepos: ['my-org/web-app'],
    matchRepo: (repo) => matchRepo(['my-org/*'], repo),
    extractChangeLinks: () => [],
    changeUrl: (repo, n) => `https://github.com/${repo}/pull/${n}`,
    issueUrl: (repo, n) => `https://github.com/${repo}/issues/${n}`,
    notifications: async () => [],
    change: async () => options.checksRef.state,
    checks: async () => options.checksRef.items,
    readIssue: async () => { throw new Error('unused'); },
    listBranches: async () => ({ branches: [] }),
    listChanges: async () => [],
    createDraftChange: async (change) => {
      prSeq += 1;
      return { number: prSeq, url: `https://github.com/${change.repo}/pull/${prSeq}`, branch: change.branch, headSha: `sha00000000${prSeq}` };
    },
    markChangeReady: async (_repo, number) => ({ number, ready: true }),
    mergeChange: async (input) => {
      options.onMerge(input);
      return { number: input.number, merged: true, sha: input.headSha };
    },
    snapshotRepo: async ({ repo, dir }) => ({ repo, dir, head: '1111111111111111111111111111111111111111', branch: 'main' }),
  };
  return new RoutedForge([plugin]);
}

describe('Workflow v1 in Engine', () => {
  const fullSpec = makeSpec({
    id: 'bugfix-release',
    name: '线上 Bug 修复与发布',
    description: '排查 → 修复 → Draft → CI（失败回修）→ 审批合并 → Skill 发版',
    stages: [
      { id: 'investigate', name: '排查根因', kind: 'delegate', mode: 'investigate', approval: 'auto', prompt: '定位根因' },
      { id: 'fix', name: '编写修复', kind: 'delegate', mode: 'fix', approval: 'ask', prompt: '最小化修复' },
      { id: 'create_draft', name: '开 Draft PR', kind: 'forge_action', action: 'create_draft', approval: 'auto' },
      { id: 'wait_ci', name: '等待 CI', kind: 'wait', wait: 'checks_done', timeout_hours: 2, approval: 'auto', on_failure: { goto: 'fix', max_retries: 2 } },
      { id: 'merge', name: '合并 PR', kind: 'forge_action', action: 'merge', method: 'squash', approval: 'ask' },
      { id: 'release', name: '执行发版', kind: 'delegate', mode: 'act', environment: 'full', skill: 'web-ship', approval: 'ask', prompt: '按发版 Skill 上线' },
      { id: 'verify', name: '健康检查', kind: 'wait', wait: 'http_ok', url: '{{repo.health_url}}', skip_if_empty: 'url', approval: 'auto' },
    ],
  });

  it('runs full bugfix workflow: auto investigate, quote-reply fix, draft PR, CI failure loop-back, L2 merge, full-env skill release, skip empty wait', async () => {
    let clock = 10_000;
    let ids = 0;
    const store = Store.open(':memory:');
    store.setSetting('lark.owner_chat', ownerChat);
    const channel = new FakeChannel();

    const checksRef: { state: ChangeState; items: ChangeCheckItem[] } = {
      state: { state: 'open', title: 'Fix bug', url: 'https://github.com/my-org/web-app/pull/42', checks: 'failure', review: 'approved', headSha: 'sha0000000042' },
      items: [{ name: 'unit-tests', state: 'failure', url: 'https://github.com/runs/1', summary: 'Timeout in auth.test.ts' }],
    };
    const mergedCalls: { repo: string; number: number; headSha: string; method: string }[] = [];
    const forge = makeFakeForge({ checksRef, onMerge: (m) => mergedCalls.push(m) });
    const hub = makeForgeHub(forge, store);

    const workerCalls: WorkerTask[] = [];
    const worker: Worker = {
      name: 'codex',
      description: 'Code worker',
      async run(task: WorkerTask) {
        workerCalls.push(task);
        if (task.mode === 'investigate') return { report: '根因在 auth.ts 空指针' };
        if (task.mode === 'fix') {
          return {
            report: '已修复 auth.ts 并补单测',
            change: {
              repo: task.repo ?? 'my-org/web-app',
              baseBranch: 'main',
              baseSha: '1111111111111111111111111111111111111111',
              branch: 'fix/auth-null',
              title: 'Fix auth null check',
              body: 'Adds guard',
              files: [{ path: 'src/auth.ts', mode: '100644', content: Buffer.from('export const ok = true;\n').toString('base64') }],
              flags: [],
            },
          };
        }
        return { report: '已通过 web-ship 发布 v1.2.3' };
      },
    };

    const decisions: BrainDecision[] = [
      { kind: 'start_workflow', workflow: 'bugfix-release', repo: 'my-org/web-app', summary: '同事报登录 500 线上 bug' },
      { kind: 'reply', draft: '已修复并发布 v1.2.3，请验证', confidence: 0.95, riskHint: 0, summary: '汇报修复上线结果' },
    ];
    const brain: Brain = {
      async run() {
        const next = decisions.shift();
        if (next === undefined) throw new Error('unexpected brain call');
        return next;
      },
    };

    const engine = new Engine({
      store,
      channel,
      brain,
      hub,
      forge,
      workers: [worker],
      now: () => clock,
      newId: () => `id${(ids += 1)}`,
      log: { info() {}, warn() {}, error() {} },
      config: {
        owner: { id: owner, name: '主人', aliases: [] },
        mode: 'auto',
        conversations: new WatchedConversations(new Map([[dm, { kind: 'p2p', name: '与同事甲的私聊' }]])),
        reportAllDecisions: false,
        approvalTtlMs: 300_000,
        autoConfidenceThreshold: 0.8,
        ownerActiveWindowMs: 5_000,
        historyWindowMs: 86_400_000,
        retentionMs: 7 * 86_400_000,
        maxClarifyRounds: 3,
        replyMark: 'Agent Reply',
        brainGrant: ['im.history.read'],
        concurrency: 2,
        loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
        repos: ['my-org/*'],
        fullEnvironment: true,
        maxDelegations: 2,
        workerTimeoutMs: 60_000,
        probeIntervalMs: 1_000,
        workflows: [fullSpec],
      },
    });

    // 1. Colleague reports bug -> stage 1 (read-only investigate, auto) starts immediately, then stops at stage 2 (fix, ask).
    await engine.handle({ type: 'message', message: makeMessage({ id: 'm1', conversationId: dm, senderId: 'ou_colleague', text: '线上登录 500 了，麻烦排查修复一下' }) });
    await engine.idle();

    expect(workerCalls).toHaveLength(1);
    expect(workerCalls[0]?.mode).toBe('investigate');
    const fixCard = channel.cards.find((c) => c.card.title.includes('编写修复'));
    expect(fixCard).toBeDefined();

    // 2. Owner quote-replies the fix approval card -> directly starts fix with extra instruction!
    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_q1', conversationId: ownerChat, senderId: owner, parentId: fixCard!.messageId, text: '顺便加个 10s 超时检查' }),
    });
    await engine.idle();

    expect(workerCalls).toHaveLength(2);
    expect(workerCalls[1]?.mode).toBe('fix');
    expect(workerCalls[1]?.brief).toContain('顺便加个 10s 超时检查');
    // Stage 3 (create_draft, auto on autoDraftRepos) ran automatically, Stage 4 (wait_ci) is now open!
    expect(store.openWaits()).toHaveLength(1);

    // 3. First CI poll fails -> fetches checks detail and loops back to `fix` stage with CI failure summary!
    clock += 2_000;
    await engine.tick();
    await engine.idle();
    const fixRetryCards = channel.cards.filter((c) => c.card.title.startsWith('工作流「') && c.card.title.includes('编写修复'));
    expect(fixRetryCards).toHaveLength(2);
    const retryCard = fixRetryCards[1]!;
    expect(retryCard.card.sections.some((s) => s.text.includes('unit-tests'))).toBe(true);

    // Approve retry fix via button -> creates PR #43 -> waits CI again.
    await engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-retry', operatorId: owner, cardMessageId: retryCard.messageId, value: retryCard.card.buttons[0]!.value, formValue: {} },
    });
    await engine.idle();
    expect(workerCalls).toHaveLength(3);
    expect(workerCalls[2]?.brief).toContain('Timeout in auth.test.ts');

    // 4. Second CI poll succeeds -> advances to L2 merge stage approval card!
    checksRef.state = { ...checksRef.state, checks: 'success', headSha: 'sha0000000043' };
    clock += 2_000;
    await engine.tick();
    await engine.idle();

    const mergeCard = channel.cards.find((c) => c.card.title.includes('合并 PR'));
    expect(mergeCard).toBeDefined();

    // Quote-replying L2 merge card MUST NOT bypass button confirmation (R4)!
    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_q_merge', conversationId: ownerChat, senderId: owner, parentId: mergeCard!.messageId, text: '合了吧' }),
    });
    await engine.idle();
    expect(mergedCalls).toHaveLength(0);

    // Clicking button executes merge with exact bound headSha!
    await engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-merge', operatorId: owner, cardMessageId: mergeCard!.messageId, value: mergeCard!.card.buttons[0]!.value, formValue: {} },
    });
    await engine.idle();
    expect(mergedCalls).toEqual([{ repo: 'my-org/web-app', number: 43, headSha: 'sha0000000043', method: 'squash' }]);

    // 5. Stage 6 (release, full env + local Skill `web-ship`, ask) -> approve via button -> runs full env worker, skips empty verify stage, completes workflow & replies to colleague!
    const releaseCard = channel.cards.find((c) => c.card.title.includes('执行发版'));
    expect(releaseCard).toBeDefined();
    await engine.handle({
      type: 'card_action',
      action: { eventId: 'ev-rel', operatorId: owner, cardMessageId: releaseCard!.messageId, value: releaseCard!.card.buttons[0]!.value, formValue: {} },
    });
    await engine.idle();

    expect(workerCalls).toHaveLength(4);
    expect(workerCalls[3]?.environment).toBe('full');
    expect(workerCalls[3]?.brief).toContain('本地 Skill `web-ship`');
    expect(channel.cards.some((c) => c.card.title.startsWith('已代你执行'))).toBe(true);
    expect(store.openWorkflowRuns()).toHaveLength(0);
    expect(channel.replies.some((m) => m.text.includes('已修复并发布 v1.2.3'))).toBe(true);
  });

  it('forces card confirmation before stage 1 when colleague triggers a non-readonly stage 1, and blocks credential-like quote replies', async () => {
    let ids = 0;
    const store = Store.open(':memory:');
    store.setSetting('lark.owner_chat', ownerChat);
    const channel = new FakeChannel();
    const writeFirstSpec = makeSpec({
      id: 'quick-fix',
      name: '直接修复',
      description: '直接写代码',
      stages: [{ id: 'fix', name: '写代码', kind: 'delegate', mode: 'fix', approval: 'auto', prompt: '修复' }],
    });
    const runSpy = vi.fn(async () => ({ report: 'ok' }));
    const brain: Brain = {
      async run() {
        return { kind: 'start_workflow', workflow: 'quick-fix', repo: 'group/sub/internal-app', summary: '修个问题' };
      },
    };
    const engine = new Engine({
      store,
      channel,
      brain,
      hub: emptyHub,
      workers: [{ name: 'codex', description: 'w', run: runSpy }],
      now: () => 10_000,
      newId: () => `id${(ids += 1)}`,
      log: { info() {}, warn() {}, error() {} },
      config: {
        owner: { id: owner, name: '主人', aliases: [] },
        mode: 'auto',
        conversations: new WatchedConversations(new Map([[dm, { kind: 'p2p', name: '与同事甲的私聊' }]])),
        reportAllDecisions: false,
        approvalTtlMs: 300_000,
        autoConfidenceThreshold: 0.8,
        ownerActiveWindowMs: 5_000,
        historyWindowMs: 86_400_000,
        retentionMs: 7 * 86_400_000,
        maxClarifyRounds: 3,
        replyMark: 'Agent Reply',
        brainGrant: ['im.history.read'],
        concurrency: 2,
        loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
        repos: ['group/sub/internal-app'],
        maxDelegations: 2,
        workerTimeoutMs: 60_000,
        workflows: [writeFirstSpec],
      },
    });

    // Works with ZERO forge plugin configured (standalone local repo)!
    await engine.handle({ type: 'message', message: makeMessage({ id: 'm1', conversationId: dm, senderId: 'ou_colleague', text: '帮忙修一下' }) });
    await engine.idle();
    // Did NOT auto-run because colleague triggered a write stage!
    expect(runSpy).not.toHaveBeenCalled();
    const stageCard = channel.cards.find((c) => c.card.title.includes('写代码'));
    expect(stageCard).toBeDefined();

    // Secret-like quote reply is refused and audited.
    await engine.handle({
      type: 'owner_message',
      message: makeMessage({ id: 'om_sec', conversationId: ownerChat, senderId: owner, parentId: stageCard!.messageId, text: `用 ${fakeSecrets.openAiKey}` }),
    });
    await engine.idle();
    expect(runSpy).not.toHaveBeenCalled();
    expect(store.auditLog().map((r) => r.type)).toContain('workflow.revision_secret_refused');
  });

  it('recovers interrupted write/forge stages as uncertain (R6) while preserving waiting_approval runs', async () => {
    const store = Store.open(':memory:');
    const channel = new FakeChannel();
    store.createTicket({ id: 'tk1', title: 'T1', topicId: null, basis: { source: 'owner', thread: 'owner:1', requesterId: owner, strength: 'explicit', requestedAt: 1 }, createdAt: 1 });
    const t1 = store.createTask('t1', ownerChat, 1, 'tk1');
    store.insertWorkflowRun({
      id: 'wf-inflight',
      ticketId: 'tk1',
      taskId: t1.id,
      conversationId: ownerChat,
      workflowId: 'bugfix-release',
      repo: 'my-org/web-app',
      state: 'running',
      currentStageId: 'merge',
      stageAttempts: {},
      context: { summary: 'merging', ownerInitiated: true },
      spec: { id: 'bugfix-release', name: 'Bugfix', description: '', stages: [{ id: 'merge', name: '合并', kind: 'forge_action', action: 'merge', approval: 'ask' }] },
      createdAt: 10,
    });
    store.createTicket({ id: 'tk2', title: 'T2', topicId: null, basis: { source: 'owner', thread: 'owner:2', requesterId: owner, strength: 'explicit', requestedAt: 2 }, createdAt: 2 });
    const t2 = store.createTask('t2', ownerChat, 2, 'tk2');
    store.insertWorkflowRun({
      id: 'wf-waiting',
      ticketId: 'tk2',
      taskId: t2.id,
      conversationId: ownerChat,
      workflowId: 'bugfix-release',
      repo: 'my-org/web-app',
      state: 'waiting_approval',
      currentStageId: 'fix',
      stageAttempts: {},
      context: { summary: 'waiting', ownerInitiated: true },
      spec: { id: 'bugfix-release', name: 'Bugfix', description: '', stages: [{ id: 'fix', name: '修复', kind: 'delegate', mode: 'fix', approval: 'ask' }] },
      createdAt: 10,
    });

    const brain: Brain = {
      async run() { return { kind: 'ignore', summary: 'x' }; },
      async runOwnerTask(): Promise<OwnerDecision> { return { kind: 'ignore', summary: 'x' }; },
    };
    const engine = new Engine({
      store,
      channel,
      brain,
      hub: emptyHub,
      now: () => 20_000,
      newId: () => 'id1',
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
        concurrency: 2,
        loopBreaker: { maxReplies: 4, windowMs: 600_000, pauseMs: 1_800_000 },
        repos: [],
        maxDelegations: 2,
        workerTimeoutMs: 60_000,
      },
    });

    await engine.recover();
    expect(store.getWorkflowRun('wf-inflight')?.state).toBe('uncertain');
    expect(store.getWorkflowRun('wf-waiting')?.state).toBe('waiting_approval');
    expect(channel.cards.some((c) => c.card.title.includes('工作流状态不明'))).toBe(true);
  });
});
