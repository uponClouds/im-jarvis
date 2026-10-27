import { buildEventArgs, type LarkCliTransport } from './cli.js';
import { parseTimestampMs } from './normalize.js';
import type { LarkWakeHint } from './types.js';

export interface LarkEventHintsOptions {
  profile: string;
  transport: LarkCliTransport;
  reconnectDelayMs?: number;
  seenLimit?: number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

export function parseEventHint(line: string): LarkWakeHint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new Error('invalid projected event');
  }
  if (
    !isRecord(parsed) ||
    !exactKeys(parsed, ['chat_id', 'message_id', 'create_time']) ||
    typeof parsed.chat_id !== 'string' ||
    parsed.chat_id.length === 0 ||
    typeof parsed.message_id !== 'string' ||
    parsed.message_id.length === 0
  ) {
    throw new Error('invalid projected event');
  }
  const timestamp = parseTimestampMs(parsed.create_time);
  if (timestamp === undefined) throw new Error('invalid projected event');
  return {
    conversationId: parsed.chat_id,
    messageId: parsed.message_id,
    timestamp,
  };
}

async function abortableSleep(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || milliseconds === 0) return;
  await new Promise<void>((resolveSleep) => {
    const timer = setTimeout(done, milliseconds);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolveSleep();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export class LarkEventHints {
  private readonly reconnectDelayMs: number;
  private readonly seenLimit: number;
  private readonly sleep: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<void>;
  private readonly seen = new Set<string>();

  constructor(private readonly options: LarkEventHintsOptions) {
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
    this.seenLimit = options.seenLimit ?? 4_096;
    this.sleep = options.sleep ?? abortableSleep;
    if (
      !Number.isSafeInteger(this.reconnectDelayMs) ||
      this.reconnectDelayMs < 0
    ) {
      throw new TypeError('event reconnect delay is invalid');
    }
    if (!Number.isSafeInteger(this.seenLimit) || this.seenLimit <= 0) {
      throw new TypeError('event deduplication bound is invalid');
    }
  }

  async run(
    signal: AbortSignal,
    wake: (hint: LarkWakeHint) => Promise<void>,
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        const lines = this.options.transport.stream(
          buildEventArgs(this.options.profile),
          signal,
        );
        for await (const line of lines) {
          const hint = parseEventHint(line);
          if (!this.seen.has(hint.messageId)) {
            await wake(hint);
            this.remember(hint.messageId);
          }
          if (signal.aborted) return;
        }
      } catch {
        // A malformed or disconnected Bot stream is only a missed accelerator.
        // The authoritative user-identity poll remains responsible for delivery.
      }
      if (!signal.aborted) {
        await this.sleep(this.reconnectDelayMs, signal);
      }
    }
  }

  private remember(messageId: string): void {
    this.seen.add(messageId);
    if (this.seen.size <= this.seenLimit) return;
    const oldest = this.seen.values().next().value as string | undefined;
    if (oldest !== undefined) this.seen.delete(oldest);
  }
}
