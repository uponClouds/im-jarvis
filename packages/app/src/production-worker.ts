import { randomUUID } from 'node:crypto';
import { OwnerClarificationHub } from '../../approval/src/clarification.js';

import {
  ReplyApprovalHub,
  buildLarkApprovalEventArgs,
  createLarkApprovalTransport,
} from '../../approval/src/index.js';
import {
  buildChatListArgs,
  createLarkCliTransport,
  LarkConnector,
  parseChatList,
  SqliteLarkPollStore,
  type LarkCliTransport,
  type NormalizedLarkMessage,
} from '../../connectors/lark/src/index.js';
import { appendAudit } from '../../core/src/audit/index.js';
import { BoundedIngestBuffer, type IngestMessage } from '../../core/src/ingest/index.js';
import {
  ShadowOrchestrator,
  type FreshSelftest,
  type ShadowPlanner,
} from '../../core/src/orchestrator/shadow.js';
import { TriageEngine, type TriageIntent } from '../../triage/src/engine.js';
import {
  Responder,
  createLarkResponderTransport,
} from '../../responder/src/index.js';
import type { RuntimeWorker } from './node-actions.js';
import { ReplyApprovalController } from './reply-approval-controller.js';
import type { RuntimeContext } from './runtime.js';
import { createPollingRuntimeWorker } from './shadow-worker.js';
import { loadGroupContext } from './group-context.js';

export interface ProductionAgentGate extends FreshSelftest, ShadowPlanner {
  verifyFresh(
    taskId: string,
    signal: AbortSignal,
  ): Promise<{ passed: boolean; selftestId: number }>;
}

export interface ProductionRuntimeWorkerOptions {
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  now: () => number;
  transport?: LarkCliTransport;
  createAgentGate?: (context: RuntimeContext) => ProductionAgentGate;
  createId?: (kind: 'task' | 'agent-run' | 'reply' | 'approval') => string;
  callbackReadyTimeoutMs?: number;
}

function runtimeConfig(context: RuntimeContext) {
  const runtime = context.config.runtime;
  if (runtime === undefined) {
    throw new Error('production runtime configuration is required');
  }
  if (context.profile !== 'mac-local') {
    throw new Error('production runtime requires mac-local');
  }
  return runtime;
}

function createGate(
  context: RuntimeContext,
  options: ProductionRuntimeWorkerOptions,
): ProductionAgentGate {
  const gate = options.createAgentGate?.(context);
  if (gate === undefined) {
    throw new Error('production Seatbelt Codex gate is not configured');
  }
  return gate;
}

function createResponder(
  context: RuntimeContext,
  options: ProductionRuntimeWorkerOptions,
  transport: LarkCliTransport,
  connector: LarkConnector,
): Responder {
  const runtime = runtimeConfig(context);
  const loopBreaker = context.config.reply.loop_breaker;
  return new Responder({
    enabled: context.config.reply.enabled,
    database: context.database,
    lease: context.lease,
    ownerActivity: {
      async check(conversationId, sinceMs, untilMs, signal) {
        return (await connector.ownerActivity({
          conversationId,
          ownerId: runtime.owner.open_id,
          sinceMs,
          untilMs,
          signal,
        })).active;
      },
    },
    transport: createLarkResponderTransport(transport, runtime.lark.profile),
    now: options.now,
    ownerActivityWindowMs:
      (context.config.reply.owner_active_window_min ?? 15) * 60_000,
    loopBreaker: {
      maxReplies: loopBreaker?.max_replies ?? 4,
      windowMs: (loopBreaker?.window_min ?? 10) * 60_000,
      pauseMs: (loopBreaker?.pause_min ?? 30) * 60_000,
    },
    mark: context.config.reply.mark ?? 'Agent Reply',
    createIdempotencyKey: () => randomUUID(),
  });
}

function toIngest(
  message: NormalizedLarkMessage,
  conversationType: 'p2p' | 'group',
): IngestMessage {
  return {
    platform: message.platform,
    messageId: message.messageId,
    conversationId: message.conversationId,
    conversationType,
    senderId: message.senderId,
    senderIsBot: message.senderIsBot,
    senderTenant: message.senderTenant,
    messageType: message.messageType,
    text: message.text,
    mentions: message.mentions,
    timestamp: message.timestamp,
    parentId: message.parentId,
    rootId: message.rootId,
    threadId: message.threadId,
  };
}

function deterministicIntent(text: string): TriageIntent {
  const lowered = text.toLocaleLowerCase('en-US');
  if (/permission|权限/u.test(lowered)) return 'permission';
  if (/deploy|incident|status|发布|故障|状态/u.test(lowered)) return 'ops';
  if (/[?？]|\b(?:what|why|how|when|where|who)\b|吗/u.test(lowered)) {
    return 'question';
  }
  return 'other';
}

function createCycle(
  context: RuntimeContext,
  options: ProductionRuntimeWorkerOptions,
  transport: LarkCliTransport,
) {
  const runtime = runtimeConfig(context);
  const retentionDays = context.config.retention?.days ?? 7;
  const retentionMs = retentionDays * 86_400_000;
  const connector = new LarkConnector({
    profile: runtime.lark.profile,
    store: new SqliteLarkPollStore(context.database, {
      now: options.now,
      retentionMs,
      retainText: false,
    }),
    transport,
  });
  const gate = createGate(context, options);
  const createId = options.createId ?? (() => randomUUID());
  const mode = context.config.mode.global;
  const approvalHub = mode === 'ask' || mode === 'auto'
    ? new ReplyApprovalHub({
      database: context.database,
      ownerOpenId: runtime.owner.open_id,
      transport: createLarkApprovalTransport(transport, runtime.lark.profile),
      now: options.now,
      policyVersion: `policy-v${context.config.version}`,
      createNonce: () => randomUUID(),
    })
    : undefined;
  const responder = mode === 'auto'
    ? createResponder(context, options, transport, connector)
    : undefined;
  const ownerClarification = new OwnerClarificationHub({
    database: context.database, ownerOpenId: runtime.owner.open_id,
    transport: createLarkApprovalTransport(transport, runtime.lark.profile), now: options.now,
    createNonce: () => randomUUID(),
  });
  const ownerActiveWindowMs =
    (context.config.reply.owner_active_window_min ?? 15) * 60_000;
  const orchestrator = new ShadowOrchestrator({
    database: context.database,
    source: {
      async poll(signal) {
        const discovered = parseChatList(
          await transport.execute(
            buildChatListArgs(runtime.lark.profile),
            signal,
          ),
          {
            dms: context.config.watch.dms,
            groups: context.config.watch.groups,
            maxChats: runtime.lark.max_chats,
          },
        );
        const now = options.now();
        const initialSinceMs = Math.max(
          0,
          now - runtime.lark.initial_lookback_minutes * 60_000,
        );
        const messages: IngestMessage[] = [];
        for (const conversation of discovered) {
          const polled = await connector.poll({
            ...conversation,
            initialSinceMs,
            untilMs: now,
            signal,
          });
          messages.push(
            ...polled.messages.map((message) =>
              toIngest(message, conversation.conversationType)),
          );
        }
        return messages;
      },
    },
    context: {
      load: (batch, signal) => loadGroupContext({
        batch, signal, database: context.database, ownerId: runtime.owner.open_id,
        profile: runtime.lark.profile, transport, retentionMs,
      }),
    },
    ingest: new BoundedIngestBuffer({
      ownerId: runtime.owner.open_id,
      botIds: runtime.lark.bot_ids,
      testBotAllowlist: (runtime.lark.test_bot_allowlist ?? []).map((entry) => ({
        conversationId: entry.conversation_id,
        botIds: entry.bot_ids,
      })),
      blacklistedConversationIds: runtime.lark.blocked_conversation_ids,
      debounceMs: runtime.ingest.debounce_ms,
      maxMessagesPerBatch: runtime.ingest.max_messages_per_batch,
      maxOpenBatches: runtime.ingest.max_open_batches,
    }),
    triage: new TriageEngine({
      aliases: runtime.owner.aliases,
      classifier: {
        async classify(input) {
          const direct = input.conversationType === 'p2p' || input.mentionedOwner;
          const intent = deterministicIntent(input.text);
          return {
            relevance: direct ? 0.95 : input.text.length === 0 ? 0.1 : 0.5,
            reason: 'deterministic_conservative_shadow_classifier',
            intent,
            risk_hint:
              intent === 'permission' || intent === 'ops' ? 'L2' : 'L1',
            injection_suspect: false,
            need_info: [],
          };
        },
      },
      classifierTimeoutMs: 2_000,
      highRelevance: 0.8,
      maxClassifierTextChars: 8_000,
      mediumRelevance: 0.4,
      modelName: 'deterministic-shadow-v1',
      ownerId: runtime.owner.open_id,
      ownerTenant: runtime.owner.tenant_key,
      responsibilityKeywords: runtime.owner.responsibility_keywords,
      rules: (context.config.triage_rules ?? []).map((rule) => ({
        id: rule.id,
        action: rule.action,
        when: {
          ...(rule.when.sender_tenant === undefined
            ? {}
            : { senderScope: rule.when.sender_tenant }),
          ...(rule.when.text_matches === undefined
            ? {}
            : { textMatches: rule.when.text_matches }),
          ...(rule.when.mentioned_owner === undefined
            ? {}
            : { mentionedOwner: rule.when.mentioned_owner }),
        },
      })),
    }),
    ownerActivity: {
      async check(batch, signal) {
        const untilMs = options.now();
        const activity = await connector.ownerActivity({
          conversationId: batch.messages[0]!.conversationId,
          ownerId: runtime.owner.open_id,
          sinceMs: Math.max(0, untilMs - ownerActiveWindowMs),
          untilMs,
          signal,
        });
        return activity.active;
      },
    },
    selftest: gate,
    planner: gate,
    alert: { notify() {} },
    now: options.now,
    retentionMs,
    mode,
    ...((mode === 'ask' || mode === 'auto') ? { ownerClarification } : {}),
    ...((mode === 'ask' || mode === 'auto')
      ? {
        approvalTtlMs:
          (context.config.reply.approval_ttl_minutes ?? 30) * 60_000,
        replyApproval: {
          async issue(input) {
            await approvalHub!.issueReply(input);
          },
        },
      }
      : {}),
    ...(mode === 'auto'
      ? {
        autoConfidenceThreshold:
          context.config.reply.auto_confidence_threshold ?? 0.9,
        autoReply: {
          async send(input) {
            const outcome = await responder!.send(input);
            return {
              status: outcome.status,
              remoteWriteCount:
                outcome.status === 'sent' || outcome.status === 'uncertain'
                  ? 1 as const
                  : 0 as const,
            };
          },
        },
      }
      : {}),
    createId,
  });
  return {
    async runOnce(signal: AbortSignal) {
      approvalHub?.expireDue();
      ownerClarification.expireDue();
      const result = await orchestrator.runOnce(signal);
      if (mode === 'shadow' && result.remoteWriteCount !== 0) {
        throw new Error('shadow cycle attempted a remote write');
      }
      return result;
    },
  };
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolveDelay) => {
    const timer = setTimeout(done, milliseconds);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolveDelay();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

function createReplyApprovalComponent(
  options: ProductionRuntimeWorkerOptions,
  transport: LarkCliTransport,
) {
  let controller: AbortController | undefined;
  let loop: Promise<void> | undefined;
  let detachOuterAbort: (() => void) | undefined;
  return {
    name: 'reply-approval-callback-loop',
    async start(context: RuntimeContext) {
      if (
        context.config.mode.global !== 'ask' &&
        context.config.mode.global !== 'auto'
      ) return;
      if (loop !== undefined) throw new Error('reply approval loop already started');
      const runtime = runtimeConfig(context);
      const local = new AbortController();
      controller = local;
      const abort = (): void => local.abort();
      options.signal.addEventListener('abort', abort, { once: true });
      detachOuterAbort = () => options.signal.removeEventListener('abort', abort);
      if (options.signal.aborted) local.abort();
      const connector = new LarkConnector({
        profile: runtime.lark.profile,
        store: new SqliteLarkPollStore(context.database, {
          now: options.now,
          retentionMs: (context.config.retention?.days ?? 7) * 86_400_000,
          retainText: false,
        }),
        transport,
      });
      const approvalHub = new ReplyApprovalHub({
        database: context.database,
        ownerOpenId: runtime.owner.open_id,
        transport: createLarkApprovalTransport(transport, runtime.lark.profile),
        now: options.now,
        policyVersion: `policy-v${context.config.version}`,
        createNonce: () => randomUUID(),
      });
      const responder = createResponder(context, options, transport, connector);
      const callback = new ReplyApprovalController({
        approvalHub,
        database: context.database,
        responder,
        now: options.now,
      });
      const clarification = new OwnerClarificationHub({ database: context.database,
        ownerOpenId: runtime.owner.open_id,
        transport: createLarkApprovalTransport(transport, runtime.lark.profile),
        now: options.now, createNonce: () => randomUUID(),
      });
      let reportReady!: () => void;
      let rejectReady!: () => void;
      const ready = new Promise<void>((resolveReady, rejectReadiness) => {
        const timeout = setTimeout(() => {
          rejectReadiness(new Error('reply approval callback readiness timed out'));
        }, options.callbackReadyTimeoutMs ?? 30_000);
        const aborted = (): void => {
          clearTimeout(timeout);
          rejectReadiness(new Error('reply approval callback startup aborted'));
        };
        reportReady = () => {
          clearTimeout(timeout);
          local.signal.removeEventListener('abort', aborted);
          resolveReady();
        };
        rejectReady = aborted;
        local.signal.addEventListener('abort', aborted, { once: true });
      });
      loop = (async () => {
        while (!local.signal.aborted) {
          try {
            const lines = transport.stream(
              buildLarkApprovalEventArgs(runtime.lark.profile),
              local.signal,
              reportReady,
            );
            for await (const line of lines) {
              if (!(await clarification.handleLine(line, local.signal))) {
                await callback.handleLine(line, local.signal);
              }
              if (local.signal.aborted) return;
            }
          } catch {
            if (!local.signal.aborted) {
              appendAudit(
                context.database,
                {
                  kind: 'reply.approval_callback_unavailable',
                  payload: { mode: context.config.mode.global },
                },
                options.now(),
              );
            }
          }
          await abortableDelay(1_000, local.signal);
        }
      })();
      try {
        await ready;
      } catch {
        local.signal.removeEventListener('abort', rejectReady);
        local.abort();
        await loop;
        detachOuterAbort?.();
        controller = undefined;
        loop = undefined;
        detachOuterAbort = undefined;
        throw new Error('reply approval callback failed to become ready');
      }
    },
    async stop() {
      controller?.abort();
      await loop;
      detachOuterAbort?.();
      controller = undefined;
      loop = undefined;
      detachOuterAbort = undefined;
    },
  };
}

export function createProductionRuntimeWorker(
  options: ProductionRuntimeWorkerOptions,
): RuntimeWorker {
  const transport = options.transport ?? createLarkCliTransport({ env: options.env });
  const polling = createPollingRuntimeWorker(
    (context) => createCycle(context, options, transport),
    options.signal,
    (context) => runtimeConfig(context).lark.poll_interval_seconds * 1_000,
    (result) => {
      if (
        !Number.isSafeInteger(result.remoteWriteCount) ||
        result.remoteWriteCount < 0
      ) {
        throw new Error('runtime cycle write count is invalid');
      }
    },
    (context) => {
      appendAudit(
        context.database,
        {
          kind: 'runtime.cycle_failed',
          payload: { mode: context.config.mode.global },
        },
        options.now(),
      );
    },
  );
  return {
    ...polling,
    components: [
      createReplyApprovalComponent(options, transport),
      ...polling.components,
    ],
    async selftest(context) {
      runtimeConfig(context);
      return await createGate(context, options).verifyFresh(
        options.createId?.('task') ?? randomUUID(),
        options.signal,
      );
    },
  };
}
