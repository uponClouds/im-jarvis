import { randomUUID } from 'node:crypto';
import { resolveModel, PiBrain } from '@im-jarvis/brain';
import { LarkChannel, LarkCli } from '@im-jarvis/channel-lark';
import { Hub } from '@im-jarvis/hub';
import { Engine } from '@im-jarvis/kernel';
import type { Brain, Channel, EngineConfig, Logger, Store } from '@im-jarvis/kernel';
import { imHistoryCapability } from '@im-jarvis/provider-im';
import type { JarvisConfig } from './config.ts';

export const brainGrant = ['im.history.read'] as const;

export function engineConfig(config: JarvisConfig): EngineConfig {
  return {
    owner: { id: config.owner.openId, name: config.owner.name, aliases: config.owner.aliases },
    mode: config.mode,
    conversations: config.conversations,
    reportAllDecisions: config.reportAllDecisions,
    approvalTtlMs: config.reply.approvalTtlMs,
    autoConfidenceThreshold: config.reply.autoConfidenceThreshold,
    ownerActiveWindowMs: config.reply.ownerActiveWindowMs,
    historyWindowMs: 24 * 3_600_000,
    retentionMs: config.retentionMs,
    maxClarifyRounds: 3,
    replyMark: config.reply.mark,
    brainGrant,
    concurrency: 2,
    loopBreaker: { maxReplies: 4, windowMs: 10 * 60_000, pauseMs: 30 * 60_000 },
  };
}

export interface Components {
  store: Store;
  channel: Channel;
  brain: Brain;
  log: Logger;
  now?: () => number;
  newId?: () => string;
}

/** Wires the kernel to its plugins. The only place that knows every package. */
export function createEngine(config: JarvisConfig, components: Components): Engine {
  const { store, log } = components;
  const now = components.now ?? Date.now;
  const hub = new Hub({
    capabilities: [
      imHistoryCapability({
        source: (conversationId, sinceMs, limit) => store.recentMessages(conversationId, sinceMs, limit),
        ownerId: config.owner.openId,
        now,
      }),
    ],
    mode: (ctx) => config.conversations.get(ctx.conversationId)?.mode ?? config.mode,
    audit: (type, taskId, data) => store.audit(type, taskId, data, now()),
  });
  return new Engine({
    store,
    channel: components.channel,
    brain: components.brain,
    hub,
    config: engineConfig(config),
    now,
    newId: components.newId ?? randomUUID,
    log,
  });
}

export function createLarkChannel(config: JarvisConfig, store: Store, log: Logger): LarkChannel {
  return new LarkChannel({
    cli: new LarkCli({ path: config.lark.cliPath, ...(config.lark.profile === undefined ? {} : { profile: config.lark.profile }) }),
    ownerId: config.owner.openId,
    conversations: [...config.conversations.keys()],
    replyMark: config.reply.mark,
    cursors: { get: (key) => store.getSetting(key), set: (key, value) => store.setSetting(key, value) },
    now: Date.now,
    pollIntervalMs: config.lark.pollIntervalMs,
    warn: (event, data) => log.warn(event, data),
  });
}

export function createBrain(config: JarvisConfig): Brain {
  const { model, streamFn } = resolveModel(config.brain.model);
  return new PiBrain({
    model,
    streamFn,
    ownerProfile: config.owner.profile,
    maxTurns: config.brain.maxTurns,
    timeoutMs: config.brain.timeoutMs,
  });
}

/** Main loop: lease, recovery, events, housekeeping, graceful stop. */
export async function runJarvis(input: {
  config: JarvisConfig;
  store: Store;
  channel: Channel;
  brain: Brain;
  log: Logger;
  signal: AbortSignal;
  tickMs?: number;
  leaseTtlMs?: number;
}): Promise<void> {
  const { store, log, signal } = input;
  const holder = `${process.pid}-${randomUUID()}`;
  const ttl = input.leaseTtlMs ?? 30_000;
  if (!store.acquireLease(holder, Date.now(), ttl)) throw new Error('另一个 Jarvis 实例正在运行');
  const engine = createEngine(input.config, { store, channel: input.channel, brain: input.brain, log });
  const stop = () => engine.stop();
  signal.addEventListener('abort', stop, { once: true });
  const timer = setInterval(() => {
    if (!store.acquireLease(holder, Date.now(), ttl)) {
      log.error('lease.lost');
      engine.stop();
      return;
    }
    void engine.tick().catch((error: unknown) => log.error('tick.failed', { error: String(error) }));
  }, input.tickMs ?? 10_000);
  try {
    await engine.recover();
    engine.schedule();
    log.info('jarvis.started', { conversations: input.config.conversations.size, mode: input.config.mode });
    for await (const event of input.channel.events(engine.signal)) {
      try {
        await engine.handle(event);
      } catch (error) {
        log.error('event.failed', { type: event.type, error: String(error) });
      }
    }
    await engine.idle();
  } finally {
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
    store.releaseLease(holder);
    log.info('jarvis.stopped');
  }
}
