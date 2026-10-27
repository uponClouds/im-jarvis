import { randomUUID } from 'node:crypto';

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
import type { RuntimeWorker } from './node-actions.js';
import type { RuntimeContext } from './runtime.js';
import { createPollingShadowRuntimeWorker } from './shadow-worker.js';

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
  createId?: (kind: 'task' | 'agent-run' | 'reply') => string;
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
  const ownerActiveWindowMs =
    (context.config.reply.owner_active_window_min ?? 15) * 60_000;
  return new ShadowOrchestrator({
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
    ingest: new BoundedIngestBuffer({
      ownerId: runtime.owner.open_id,
      botIds: runtime.lark.bot_ids,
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
          return {
            relevance: direct ? 0.95 : input.text.length === 0 ? 0.1 : 0.5,
            reason: 'deterministic_conservative_shadow_classifier',
            intent: deterministicIntent(input.text),
            risk_hint: 'L2',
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
    createId: options.createId ?? (() => randomUUID()),
  });
}

export function createProductionRuntimeWorker(
  options: ProductionRuntimeWorkerOptions,
): RuntimeWorker {
  const transport = options.transport ?? createLarkCliTransport({ env: options.env });
  const polling = createPollingShadowRuntimeWorker(
    (context) => createCycle(context, options, transport),
    options.signal,
    (context) => runtimeConfig(context).lark.poll_interval_seconds * 1_000,
    (context) => {
      appendAudit(
        context.database,
        { kind: 'runtime.cycle_failed', payload: { mode: 'shadow' } },
        options.now(),
      );
    },
  );
  return {
    ...polling,
    async selftest(context) {
      runtimeConfig(context);
      return await createGate(context, options).verifyFresh(
        options.createId?.('task') ?? randomUUID(),
        options.signal,
      );
    },
  };
}
