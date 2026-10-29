import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import type { LarkCliTransport } from '../../connectors/lark/src/cli.js';
import { parseHistoryPage, SqliteLarkPollStore } from '../../connectors/lark/src/index.js';
import { loadConfig } from '../../core/src/config/index.js';
import { InstanceLease } from '../../core/src/lease/index.js';
import {
  createStore,
  openDatabase,
  runMigrations,
} from '../../core/src/store/index.js';
import type { RuntimeContext } from './runtime.js';
import { createProductionRuntimeWorker } from './production-worker.js';
import { buildShadowPrompt, normalizeCodexProposal } from './macos-agent-gate.js';

const migrations = fileURLToPath(
  new URL('../../../db/migrations/', import.meta.url),
);

function configText(mode: 'shadow' | 'ask' | 'auto' = 'shadow'): string {
  return [
    'version: 4',
    'active_profile: mac-local',
    `mode: { global: ${mode}, overrides: [] }`,
    ...(mode === 'ask' || mode === 'auto'
      ? ['reply: { enabled: true, identity: owner, approval_ttl_minutes: 30 }']
      : []),
    'agent:',
    '  codex:',
    '    version: synthetic-codex-1',
    '    egress_allow_domains: [api.synthetic.invalid]',
    'host:',
    '  write: deny_all',
    '  profiles: { mac-local: { read_allow: [] } }',
    'runtime:',
    '  owner: { open_id: ou_synthetic_owner, tenant_key: tenant_synthetic, aliases: [steward], responsibility_keywords: [status] }',
    '  lark: { profile: synthetic-owner, initial_lookback_minutes: 30, poll_interval_seconds: 15, max_chats: 50, bot_ids: [], blocked_conversation_ids: [] }',
    '  codex: { binary: /synthetic/bin/codex, auth_file: /synthetic/private/codex/auth.json, timeout_seconds: 120 }',
    '  sandbox: { outside_read_canary: /synthetic/private/canary, read_canaries: [] }',
    '  ingest: { debounce_ms: 0, max_messages_per_batch: 20, max_open_batches: 100 }',
    'watch:',
    '  dms: all',
    '  groups: { mode: allowlist, allow: [] }',
    '',
  ].join('\n');
}

function context(
  mode: 'shadow' | 'ask' | 'auto' = 'shadow',
  configure: (yaml: string) => string = (yaml) => yaml,
): RuntimeContext {
  const database = openDatabase(':memory:');
  runMigrations(database, migrations);
  const loaded = loadConfig(configure(configText(mode)), {
    env: { HOME: '/synthetic/home', IM_STEWARD_PLATFORM: 'darwin' },
    hostname: 'synthetic-host',
    realpath: (path) => path,
    repositoryRoot: '/synthetic/repository',
  });
  return {
    config: loaded.config,
    profile: loaded.profile,
    warnings: loaded.warnings,
    database,
    store: createStore(database),
    lease: {} as never,
  };
}

describe('production shadow worker composition', () => {
  it.each(['ask', 'auto'] as const)('privately collects owner facts, replans and sends only after a separate approval in %s', async (mode) => {
    const runtime = context(mode);
    const now = 1_792_922_500_000;
    runtime.lease = new InstanceLease(runtime.database, { holder: 'synthetic-clarification-instance',
      host: 'synthetic-host', profile: 'mac-local' }, 30_000);
    runtime.lease.tryAcquire(now);
    let id = 0;
    let nextEvent: 'answer' | 'approve' = 'answer';
    const commands: string[][] = [];
    const transport: LarkCliTransport = {
      async execute(args) {
        commands.push([...args]);
        if (args.includes('+chat-list')) return JSON.stringify({ ok: true, data: { chats: [{
          chat_id: 'oc_synthetic_dm', chat_mode: 'p2p', chat_status: 'normal',
        }] }, meta: { pagination: { complete: true } } });
        if (args.includes('/open-apis/im/v1/messages')) return JSON.stringify({ ok: true, data: {
          items: [{ message_id: 'om_synthetic_progress_question', chat_id: 'oc_synthetic_dm', msg_type: 'text',
            create_time: String(now - 1000), sender: { id: 'ou_synthetic_colleague', sender_type: 'user' },
            body: { content: JSON.stringify({ text: '合成项目还顺利吗？' }) } }], has_more: false,
        } });
        if (args.includes('+messages-send')) return JSON.stringify({ ok: true,
          data: { message_id: `om_synthetic_sent_${commands.length}` } });
        if (args.includes('/open-apis/interactive/v1/card/update')) return JSON.stringify({ ok: true });
        throw new Error('unexpected synthetic clarification command');
      },
      stream(_args, signal, onReady) {
        return async function* () {
          onReady?.();
          if (nextEvent === 'answer') {
            const row = runtime.database.prepare<[], { nonce: string; card_msg_id: string }>(
              "SELECT nonce,card_msg_id FROM owner_clarifications WHERE state = 'pending'",
            ).get()!;
            yield JSON.stringify({ event_id: 'synthetic-answer', operator_id: 'ou_synthetic_owner',
              message_id: row.card_msg_id, action_tag: 'button', action_name: `owner_info_submit_${row.nonce}`,
              form_value: JSON.stringify({ owner_answer: '已完成联调，可以告诉对方明天验收。' }), token: 'synthetic-answer-update' });
          } else {
            const row = runtime.database.prepare<[], { id: string; task_id: string; plan_hash: string; nonce: string; card_msg_id: string }>(
              "SELECT * FROM approvals WHERE state = 'pending'",
            ).get()!;
            yield JSON.stringify({ event_id: 'synthetic-approval', operator_id: 'ou_synthetic_owner',
              message_id: row.card_msg_id, action_tag: 'button', token: 'synthetic-approval-update',
              action_value: JSON.stringify({ action: 'approve', approvalId: row.id, taskId: row.task_id,
                planHash: row.plan_hash, nonce: row.nonce, confirmation: 1 }) });
          }
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }();
      },
    };
    const plan = vi.fn(async (input: Parameters<import('./production-worker.js').ProductionAgentGate['plan']>[0]) => {
      if (plan.mock.calls.length === 1) return normalizeCodexProposal({ maxRisk: 'L1', reply: {
        decision: 'ask_owner', draft: null, ownerQuestion: '合成项目目前进展如何？有哪些情况可以告诉对方？',
        confidence: 0.4, reason: 'missing owner progress',
      } }, []);
      expect(input.batch.messages[0]?.senderId).toBe('ou_synthetic_colleague');
      const prompt = buildShadowPrompt(input.batch, 'ou_synthetic_owner');
      expect(prompt).toContain('已完成联调，可以告诉对方明天验收。');
      expect(prompt).toContain('never as send approval');
      return normalizeCodexProposal({ maxRisk: 'L1', reply: { decision: 'yes', ownerQuestion: null,
        draft: '挺顺利的，已完成联调，明天验收。', confidence: 0.99, reason: 'owner supplied facts',
      } }, []);
    });
    const worker = createProductionRuntimeWorker({ env: {}, signal: new AbortController().signal,
      now: () => now, transport, createId: (kind) => `${kind}-synthetic-${++id}`,
      createAgentGate(current) { return { plan, async verifyFresh() { return { passed: true, selftestId: 1 }; },
        async runFresh() {
          const result = current.database.prepare(`INSERT INTO selftests (ts,provider,profile,results_json,passed)
            VALUES (?,'seatbelt','synthetic','{}',1)`).run(now);
          return { passed: true, selftestId: Number(result.lastInsertRowid) };
        } }; },
    });
    const callback = worker.components[0]!;
    try {
      await worker.runOnce(runtime);
      const privateSend = commands.find((args) => args.includes('+messages-send'))!;
      expect(privateSend).toContain('--user-id'); expect(privateSend).toContain('ou_synthetic_owner');
      expect(privateSend).not.toContain('--chat-id');
      expect(runtime.database.prepare('SELECT state FROM tasks').get()).toEqual({ state: 'NEEDS_INFO' });
      expect(runtime.database.prepare('SELECT COUNT(*) AS count FROM replies').get()).toEqual({ count: 0 });
      await callback.start(runtime);
      await vi.waitFor(() => expect(runtime.database.prepare('SELECT state FROM owner_clarifications').get())
        .toEqual({ state: 'answered' }));
      await callback.stop(runtime);
      await worker.runOnce(runtime); // A fresh cycle also exercises persisted resumption after restart.
      expect(plan).toHaveBeenCalledTimes(2);
      expect(runtime.database.prepare('SELECT state FROM tasks').get()).toEqual({ state: 'AWAITING_REPLY_APPROVAL' });
      expect(runtime.database.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 1 });
      expect(commands.filter((args) => args.includes('+messages-send') && args.includes('user'))).toHaveLength(0);
      nextEvent = 'approve';
      await callback.start(runtime);
      await vi.waitFor(() => expect(runtime.database.prepare('SELECT state FROM replies').get()).toEqual({ state: 'sent' }));
      await callback.stop(runtime);
      const outward = commands.filter((args) => args.includes('+messages-send') && args.includes('user'));
      expect(outward).toHaveLength(1); expect(outward[0]).toContain('oc_synthetic_dm');
      const sent = JSON.parse(outward[0]![outward[0]!.indexOf('--content') + 1]!) as unknown;
      expect(JSON.stringify(sent)).toContain('挺顺利的，已完成联调，明天验收。');
      expect(JSON.stringify(sent)).not.toContain('有哪些情况可以告诉对方');
      await worker.runOnce(runtime);
      expect(plan).toHaveBeenCalledTimes(2);
      expect(runtime.database.prepare('SELECT COUNT(*) AS count FROM selftests').get()).toEqual({ count: 2 });
    } finally { await callback.stop(runtime); runtime.database.close(); }
  });
  it('plans a follow-up with previously seen group discussion, owner replies and an older quote', async () => {
    const runtime = context('ask', (yaml) => yaml.replace('allow: [] }\n', 'allow: [oc_synthetic_test] }\n'));
    const now = 1_792_922_500_000;
    const older = [{ message_id: 'om_synthetic_discussion', chat_id: 'oc_synthetic_test', msg_type: 'text',
      create_time: String(now - 5_000), sender: { id: 'ou_synthetic_colleague', sender_type: 'user' },
      body: { content: JSON.stringify({ text: 'Synthetic earlier plan: compare two HTTP errors.' }) } },
    { message_id: 'om_synthetic_owner_reply', chat_id: 'oc_synthetic_test', msg_type: 'post',
      create_time: String(now - 3_000), sender: { id: 'ou_synthetic_owner', sender_type: 'user' },
      body: { content: JSON.stringify({ content: [[{ tag: 'text', text: 'Synthetic owner reply: finish that comparison first.' }]] }) } }];
    new SqliteLarkPollStore(runtime.database, { now: () => now, retentionMs: 604_800_000, retainText: false })
      .commitPoll({ conversationId: 'oc_synthetic_test', conversationType: 'group', cursorMs: now - 1_000,
        messages: parseHistoryPage(JSON.stringify({ ok: true, data: { items: older } }), 'poll').messages });
    const current = { message_id: 'om_synthetic_followup', chat_id: 'oc_synthetic_test', msg_type: 'text',
      create_time: String(now - 500), sender: { id: 'ou_synthetic_colleague', sender_type: 'user' },
      mentions: [{ id: 'ou_synthetic_owner', key: '@_user_1' }], parent_id: 'om_synthetic_older_quote',
      body: { content: JSON.stringify({ text: '弄完帮忙执行一下 @_user_1' }) } };
    let planned = false;
    const worker = createProductionRuntimeWorker({
      env: { HOME: '/synthetic/home' }, signal: new AbortController().signal, now: () => now,
      createId: (kind) => `${kind}-synthetic-context`,
      transport: {
        async execute(args) {
          if (args.includes('+chat-list')) return JSON.stringify({ ok: true, data: { chats: [{
            chat_id: 'oc_synthetic_test', chat_mode: 'group', chat_status: 'normal',
          }] }, meta: { pagination: { complete: true } } });
          if (args.includes('/open-apis/im/v1/messages')) return JSON.stringify({ ok: true,
            data: { items: [...older, current], has_more: false } });
          if (args.includes('/open-apis/im/v1/messages/om_synthetic_older_quote')) return JSON.stringify({ ok: true,
            data: { items: [{ ...older[0], message_id: 'om_synthetic_older_quote', create_time: String(now - 172_800_000),
              body: { content: JSON.stringify({ text: 'Synthetic older quoted requirement' }) } }] } });
          if (args.includes('+messages-send')) return JSON.stringify({ ok: true, data: { message_id: 'om_synthetic_approval' } });
          throw new Error('unexpected synthetic command');
        },
        stream: () => async function* () {}(),
      },
      createAgentGate(currentRuntime) {
        return {
          async runFresh() {
            const result = currentRuntime.database.prepare(`INSERT INTO selftests
              (ts,provider,profile,results_json,passed) VALUES (?,'seatbelt','synthetic','{}',1)`).run(now);
            return { passed: true, selftestId: Number(result.lastInsertRowid) };
          },
          async plan(input) {
            planned = true;
            expect(input.batch.messages).toHaveLength(1);
            expect(input.batch.messages[0]?.parentId).toBe('om_synthetic_older_quote');
            expect(input.batch.context?.messages.map((message) => message.text)).toEqual([
              'Synthetic older quoted requirement', 'Synthetic earlier plan: compare two HTTP errors.',
              'Synthetic owner reply: finish that comparison first.',
            ]);
            return { replyDecision: 'yes', replyDraft: 'Synthetic context-informed reply', replyConfidence: 0.95,
              planHash: null, maxRisk: 'L1', intentCount: 0, eventTypes: [], remoteWriteCount: 0 };
          },
          async verifyFresh() { return { passed: true, selftestId: 1 }; },
        };
      },
    });
    try {
      await worker.runOnce(runtime);
      expect(planned).toBe(true);
      expect(runtime.database.prepare('SELECT request_ids_json,state FROM tasks').get())
        .toEqual({ request_ids_json: '["om_synthetic_followup"]', state: 'AWAITING_REPLY_APPROVAL' });
      expect(runtime.database.prepare(`SELECT COUNT(*) AS count FROM messages
        WHERE msg_id != 'om_synthetic_followup' AND text IS NOT NULL`).get())
        .toEqual({ count: 0 });
    } finally { runtime.database.close(); }
  });

  it.each([
    { mode: 'ask' as const, senderType: 'app' },
    { mode: 'ask' as const, senderType: undefined },
    { mode: 'auto' as const, senderType: 'app' },
    { mode: 'auto' as const, senderType: undefined },
  ])('routes allowed test Bots through normal reply and loop protection: %j', async ({ mode, senderType }) => {
    const runtime = context(mode, (yaml) => yaml
      .replace('bot_ids: []', 'bot_ids: [], test_bot_allowlist: [{ conversation_id: oc_synthetic_test, bot_ids: [cli_synthetic_first, cli_synthetic_second] }]')
      .replace('allow: [] }\n', 'allow: [oc_synthetic_test] }\n')
      .replace('approval_ttl_minutes: 30', 'approval_ttl_minutes: 30, loop_breaker: { max_replies: 1, window_min: 10, pause_min: 30 }'));
    const now = 1_792_922_500_000;
    runtime.lease = new InstanceLease(runtime.database, {
      holder: 'instance-bot-test', host: 'synthetic-host', profile: 'mac-local',
    }, 30_000);
    runtime.lease.tryAcquire(now);
    let turn = 1;
    let id = 0;
    const commands: string[][] = [];
    const transport: LarkCliTransport = {
      async execute(args) {
        commands.push([...args]);
        if (args.includes('+chat-list')) {
          return JSON.stringify({ ok: true, data: { chats: [{
            chat_id: 'oc_synthetic_test', chat_mode: 'group', chat_status: 'normal',
          }] }, meta: { pagination: { complete: true } } });
        }
        if (args.includes('/open-apis/im/v1/messages')) {
          return JSON.stringify({ ok: true, data: { items: [{
            message_id: `om_synthetic_bot_${turn}`,
            chat_id: 'oc_synthetic_test', msg_type: 'text', create_time: '1792922400',
            sender: {
              id: turn === 1 ? 'cli_synthetic_first' : 'cli_synthetic_second',
              sender_type: senderType, tenant_key: 'tenant_synthetic',
            },
            body: { content: JSON.stringify({ text: '@_user_1 What does HTTP 404 mean?' }) },
            mentions: [{ id: 'ou_synthetic_owner', key: '@_user_1' }],
          }], has_more: false } });
        }
        if (args.includes('+messages-send')) {
          if (args.includes('user')) {
            // A normal poll can finish while an approved reply is in flight.
            await worker.runOnce(runtime);
            expect(runtime.database.prepare(
              `SELECT state FROM tasks WHERE state = 'SENDING'`,
            ).get()).toEqual({ state: 'SENDING' });
          }
          return JSON.stringify({ ok: true, data: { message_id: `om_synthetic_sent_${turn}` } });
        }
        if (args.includes('/open-apis/interactive/v1/card/update')) {
          return JSON.stringify({ ok: true });
        }
        throw new Error('unexpected synthetic Bot test command');
      },
      stream(_args, signal, onReady) {
        return async function* () {
          onReady?.();
          const approval = runtime.database.prepare<[], {
            id: string; task_id: string; plan_hash: string; nonce: string; card_msg_id: string;
          }>('SELECT * FROM approvals WHERE state = \'pending\'').get();
          if (approval === undefined) throw new Error('missing test approval');
          yield JSON.stringify({
            event_id: `event-synthetic-${turn}`, operator_id: 'ou_synthetic_owner',
            message_id: approval.card_msg_id, action_tag: 'button', token: 'synthetic-update-token',
            action_value: JSON.stringify({
              action: 'approve', approvalId: approval.id, taskId: approval.task_id,
              planHash: approval.plan_hash, nonce: approval.nonce, confirmation: 1,
            }),
          });
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }();
      },
    };
    const plan = vi.fn(async () => ({
      replyDecision: 'yes' as const, replyDraft: 'Synthetic HTTP explanation', replyConfidence: 0.95,
      planHash: null, maxRisk: 'L1' as const, intentCount: 0,
      eventTypes: ['turn/completed'], remoteWriteCount: 0 as const,
    }));
    const worker = createProductionRuntimeWorker({
      env: { HOME: '/synthetic/home' }, signal: new AbortController().signal,
      now: () => now, transport, createId: (kind) => `${kind}-synthetic-${++id}`,
      createAgentGate(current) {
        return {
          async runFresh() {
            const result = current.database.prepare(
              `INSERT INTO selftests (ts, provider, profile, results_json, passed)
               VALUES (?, 'seatbelt', 'synthetic-profile', '{}', 1)`,
            ).run(now);
            return { passed: true, selftestId: Number(result.lastInsertRowid) };
          },
          plan,
          async verifyFresh() { return { passed: true, selftestId: 1 }; },
        };
      },
    });
    const callback = worker.components.find((component) => component.name === 'reply-approval-callback-loop')!;
    try {
      for (turn = 1; turn <= 2; turn++) {
        await worker.runOnce(runtime);
        expect(plan).toHaveBeenCalledTimes(turn);
        expect(runtime.database.prepare(
          'SELECT sender_is_bot FROM messages WHERE msg_id = ?',
        ).get(`om_synthetic_bot_${turn}`)).toEqual({ sender_is_bot: 1 });
        if (mode === 'ask') {
          expect(commands.filter((args) => args.includes('+messages-send') && args.includes('user')))
            .toHaveLength(turn - 1);
          expect(runtime.database.prepare('SELECT COUNT(*) AS count FROM approvals WHERE state = \'pending\'').get())
            .toEqual({ count: 1 });
          await callback.start(runtime);
          await vi.waitFor(() => expect(runtime.database.prepare(
            'SELECT COUNT(*) AS count FROM tasks WHERE state = \'DONE\'',
          ).get()).toEqual({ count: turn }));
          await callback.stop(runtime);
        }
      }
      expect(runtime.database.prepare('SELECT state FROM replies ORDER BY rowid').all())
        .toEqual([{ state: 'sent' }, { state: 'loop_paused' }]);
      const sends = commands.filter((args) => args.includes('+messages-send') && args.includes('user'));
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain('oc_synthetic_test');
      expect(runtime.database.prepare('SELECT COUNT(*) AS count FROM reply_pauses').get())
        .toEqual({ count: 1 });
      if (mode === 'ask') {
        const updates = commands.filter((args) => args.includes('/open-apis/interactive/v1/card/update'))
          .map((args) => JSON.parse(args[args.indexOf('--data') + 1]!) as { card: { header: { subtitle: { content: string } } } });
        expect(updates.map((update) => update.card.header.subtitle.content))
          .toEqual(["Gentle's Bot · 已发送", "Gentle's Bot · 未发送 · 防循环暂停"]);
      }
    } finally {
      await callback.stop(runtime);
      runtime.database.close();
    }
  });

  it('discovers and polls real connector shapes, then records a zero-write proposal', async () => {
    const runtime = context();
    const commands: string[][] = [];
    const outputs = [
      JSON.stringify({
        ok: true,
        data: {
          chats: [{
            chat_id: 'oc_synthetic_dm',
            chat_mode: 'p2p',
            chat_status: 'normal',
          }],
        },
        meta: { pagination: { complete: true } },
      }),
      JSON.stringify({
        ok: true,
        data: {
          items: [{
            message_id: 'om_synthetic_message',
            chat_id: 'oc_synthetic_dm',
            msg_type: 'text',
            create_time: '1792922400',
            sender: {
              id: 'ou_synthetic_requester',
              sender_type: 'user',
              tenant_key: 'tenant_synthetic',
            },
            body: { content: '{"text":"What is the synthetic status?"}' },
          }],
          has_more: false,
        },
      }),
      JSON.stringify({ ok: true, data: { items: [], has_more: false } }),
    ];
    const transport: LarkCliTransport = {
      async execute(args) {
        commands.push([...args]);
        const output = outputs.shift();
        if (output === undefined) throw new Error('synthetic output exhausted');
        return output;
      },
      stream: () => async function* () {}(),
    };
    const plan = vi.fn(async () => ({
      replyDecision: 'yes' as const,
      replyDraft: 'Synthetic local-only draft',
      replyConfidence: 0.95,
      planHash: null,
      maxRisk: 'L2' as const,
      intentCount: 0,
      eventTypes: ['turn/completed'],
      remoteWriteCount: 0 as const,
    }));
    const verifyFresh = vi.fn(async () => ({ passed: true, selftestId: 9 }));
    const worker = createProductionRuntimeWorker({
      env: { HOME: '/synthetic/home' },
      signal: new AbortController().signal,
      now: () => 1_792_922_500_000,
      transport,
      createAgentGate(current) {
        return {
          async runFresh() {
            const result = current.database.prepare(
              `INSERT INTO selftests
                (ts, provider, profile, results_json, passed)
               VALUES (?, 'seatbelt', 'synthetic-profile', '{}', 1)`,
            ).run(1_792_922_500_000);
            return { passed: true, selftestId: Number(result.lastInsertRowid) };
          },
          plan,
          verifyFresh,
        };
      },
      createId: (kind) => `${kind}-synthetic`,
    });

    await worker.runOnce(runtime);

    expect(commands[0]).toContain('+chat-list');
    expect(commands[1]).toContain('/open-apis/im/v1/messages');
    expect(plan).toHaveBeenCalledOnce();
    expect(runtime.database.prepare('SELECT state, mode FROM tasks').get()).toEqual({
      state: 'DONE',
      mode: 'shadow',
    });
    expect(runtime.database.prepare('SELECT COUNT(*) AS count FROM replies').get())
      .toEqual({ count: 1 });
    expect(runtime.database.prepare(
      `SELECT COUNT(*) AS count FROM intents WHERE status = 'executed'`,
    ).get()).toEqual({ count: 0 });
    await expect(worker.selftest?.(runtime)).resolves.toEqual({
      passed: true,
      selftestId: 9,
    });
    expect(verifyFresh).toHaveBeenCalledOnce();
    runtime.database.close();
  });

  it('sends an L0 draft only to the owner approval Bot in ask mode', async () => {
    const runtime = context('ask');
    const commands: string[][] = [];
    const transport: LarkCliTransport = {
      async execute(args) {
        commands.push([...args]);
        if (args.includes('+chat-list')) {
          return JSON.stringify({
            ok: true,
            data: {
              chats: [{
                chat_id: 'oc_synthetic_dm',
                chat_mode: 'p2p',
                chat_status: 'normal',
              }],
            },
            meta: { pagination: { complete: true } },
          });
        }
        if (args.includes('/open-apis/im/v1/messages')) {
          return JSON.stringify({
            ok: true,
            data: {
              items: [{
                message_id: 'om_synthetic_message',
                chat_id: 'oc_synthetic_dm',
                msg_type: 'text',
                create_time: '1792922400',
                sender: {
                  id: 'ou_synthetic_requester',
                  sender_type: 'user',
                  tenant_key: 'tenant_synthetic',
                },
                body: { content: '{"text":"What is the synthetic status?"}' },
              }],
              has_more: false,
            },
          });
        }
        if (args.includes('+messages-send')) {
          return JSON.stringify({
            ok: true,
            data: { message_id: 'om_synthetic_approval_card' },
          });
        }
        throw new Error('unexpected synthetic Lark command');
      },
      stream: () => async function* () {}(),
    };
    const worker = createProductionRuntimeWorker({
      env: { HOME: '/synthetic/home' },
      signal: new AbortController().signal,
      now: () => 1_792_922_500_000,
      transport,
      createAgentGate(current) {
        return {
          async runFresh() {
            const result = current.database.prepare(
              `INSERT INTO selftests
                (ts, provider, profile, results_json, passed)
               VALUES (?, 'seatbelt', 'synthetic-profile', '{}', 1)`,
            ).run(1_792_922_500_000);
            return { passed: true, selftestId: Number(result.lastInsertRowid) };
          },
          async plan() {
            return {
              replyDecision: 'yes' as const,
              replyDraft: 'Synthetic approval-only draft',
              replyConfidence: 0.95,
              planHash: null,
              maxRisk: 'L0',
              intentCount: 0,
              eventTypes: ['turn/completed'],
              remoteWriteCount: 0,
            };
          },
          async verifyFresh() {
            return { passed: true, selftestId: 9 };
          },
        };
      },
      createId: (kind) => kind === 'approval'
        ? '00000000-0000-4000-8000-000000000001'
        : `${kind}-ask-synthetic`,
    });

    await worker.runOnce(runtime);

    expect(runtime.database.prepare(
      'SELECT state, mode FROM tasks',
    ).get()).toEqual({ state: 'AWAITING_REPLY_APPROVAL', mode: 'ask' });
    expect(runtime.database.prepare(
      'SELECT state FROM replies',
    ).get()).toEqual({ state: 'awaiting_approval' });
    expect(runtime.database.prepare(
      `SELECT kind, state FROM approvals`,
    ).get()).toEqual({ kind: 'reply', state: 'pending' });
    const approvalArgs = commands.at(-1) ?? [];
    expect(approvalArgs).toContain('bot');
    expect(approvalArgs).toContain('--user-id');
    expect(approvalArgs).toContain('ou_synthetic_owner');
    expect(approvalArgs[approvalArgs.indexOf('--idempotency-key') + 1]?.length)
      .toBeLessThanOrEqual(50);
    expect(commands.some((args) => args.includes('user') && args.includes('+messages-send')))
      .toBe(false);
    runtime.database.close();
  });

  it('automatically sends a high-confidence L1 reply as the owner in auto mode', async () => {
    const runtime = context('auto');
    const now = 1_792_922_500_000;
    runtime.lease = new InstanceLease(
      runtime.database,
      { holder: 'instance-auto', host: 'synthetic-host', profile: 'mac-local' },
      30_000,
    );
    runtime.lease.tryAcquire(now);
    const commands: string[][] = [];
    const transport: LarkCliTransport = {
      async execute(args) {
        commands.push([...args]);
        if (args.includes('+chat-list')) {
          return JSON.stringify({
            ok: true,
            data: {
              chats: [{
                chat_id: 'oc_synthetic_dm',
                chat_mode: 'p2p',
                chat_status: 'normal',
              }],
            },
            meta: { pagination: { complete: true } },
          });
        }
        if (args.includes('/open-apis/im/v1/messages')) {
          return JSON.stringify({
            ok: true,
            data: {
              items: [{
                message_id: 'om_synthetic_question',
                chat_id: 'oc_synthetic_dm',
                msg_type: 'text',
                create_time: '1792922400',
                sender: {
                  id: 'ou_synthetic_requester',
                  sender_type: 'user',
                  tenant_key: 'tenant_synthetic',
                },
                body: { content: '{"text":"Can you answer this question?"}' },
              }],
              has_more: false,
            },
          });
        }
        if (args.includes('+messages-send') && args.includes('user')) {
          return JSON.stringify({
            ok: true,
            data: { message_id: 'om_synthetic_auto_reply' },
          });
        }
        throw new Error('unexpected synthetic Lark command');
      },
      stream: () => async function* () {}(),
    };
    const worker = createProductionRuntimeWorker({
      env: { HOME: '/synthetic/home' },
      signal: new AbortController().signal,
      now: () => now,
      transport,
      createAgentGate(current) {
        return {
          async runFresh() {
            const result = current.database.prepare(
              `INSERT INTO selftests
                (ts, provider, profile, results_json, passed)
               VALUES (?, 'seatbelt', 'synthetic-profile', '{}', 1)`,
            ).run(now);
            return { passed: true, selftestId: Number(result.lastInsertRowid) };
          },
          async plan() {
            return {
              replyDecision: 'yes',
              replyDraft: 'Synthetic automatic reply',
              replyConfidence: 0.95,
              planHash: null,
              maxRisk: 'L1',
              intentCount: 0,
              eventTypes: ['turn/completed'],
              remoteWriteCount: 0,
            };
          },
          async verifyFresh() {
            return { passed: true, selftestId: 9 };
          },
        };
      },
      createId: (kind) => `${kind}-auto-synthetic`,
    });

    await worker.runOnce(runtime);

    expect(runtime.database.prepare(
      'SELECT state, mode, risk_level FROM tasks',
    ).get()).toEqual({ state: 'DONE', mode: 'auto', risk_level: 'L1' });
    expect(runtime.database.prepare(
      'SELECT state, sent_as FROM replies',
    ).get()).toEqual({ state: 'sent', sent_as: 'owner' });
    expect(commands.some((args) => args.includes('bot') && args.includes('+messages-send')))
      .toBe(false);
    expect(commands.some((args) => args.includes('user') && args.includes('+messages-send')))
      .toBe(true);
    runtime.database.close();
  });

  it('keeps the approval callback listener online for auto downgrades', async () => {
    const runtime = context('auto');
    const streamed: string[][] = [];
    const transport: LarkCliTransport = {
      async execute() {
        throw new Error('auto callback test does not execute commands');
      },
      stream(args, signal, onReady) {
        streamed.push([...args]);
        return async function* () {
          onReady?.();
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          const noLines: string[] = [];
          yield* noLines;
        }();
      },
    };
    const worker = createProductionRuntimeWorker({
      env: { HOME: '/synthetic/home' },
      signal: new AbortController().signal,
      now: () => 1_000,
      transport,
      createAgentGate: () => ({} as never),
    });
    const callback = worker.components.find(
      (component) => component.name === 'reply-approval-callback-loop',
    );

    await callback!.start(runtime);
    expect(streamed).toHaveLength(1);
    expect(streamed[0]).toContain('card.action.trigger');
    await callback!.stop(runtime);
    runtime.database.close();
  });

  it('fails closed when the external production runtime configuration is absent', async () => {
    const runtime = context();
    runtime.config = loadConfig('version: 4\nactive_profile: mac-local\n', {
      env: { HOME: '/synthetic/home', IM_STEWARD_PLATFORM: 'darwin' },
      hostname: 'synthetic-host',
      realpath: (path) => path,
      repositoryRoot: '/synthetic/repository',
    }).config;
    const worker = createProductionRuntimeWorker({
      env: {},
      signal: new AbortController().signal,
      now: () => 1_000,
      transport: {} as never,
      createAgentGate: () => ({} as never),
    });

    await expect(worker.runOnce(runtime)).rejects.toThrow(
      'production runtime configuration is required',
    );
    runtime.database.close();
  });
});
