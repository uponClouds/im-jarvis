import { buildHistoryArgs, type LarkCliTransport } from './cli.js';
import { parseHistoryPage } from './normalize.js';
import type { LarkPollStore } from './store.js';
import type {
  LarkConversationType,
  NormalizedLarkMessage,
} from './types.js';

export interface LarkConnectorOptions {
  profile: string;
  store: LarkPollStore;
  transport: LarkCliTransport;
  maxPages?: number;
  overlapMs?: number;
}

export interface LarkPollInput {
  conversationId: string;
  conversationType: LarkConversationType;
  initialSinceMs: number;
  untilMs: number;
  signal: AbortSignal;
}

export interface LarkPollResult {
  fetchedCount: number;
  uniqueCount: number;
  insertedCount: number;
  rejectedCount: number;
  cursorMs: number;
  messages: readonly NormalizedLarkMessage[];
}

export interface OwnerActivityInput {
  conversationId: string;
  ownerId: string;
  sinceMs: number;
  untilMs: number;
  signal: AbortSignal;
}

export interface OwnerActivityResult {
  active: boolean;
  lastActiveAt: number | null;
}

interface FetchResult {
  messages: NormalizedLarkMessage[];
  fetchedCount: number;
  rejectedCount: number;
}

function safeTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export class LarkConnector {
  readonly id = 'lark';
  private readonly maxPages: number;
  private readonly overlapMs: number;

  constructor(private readonly options: LarkConnectorOptions) {
    this.maxPages = options.maxPages ?? 20;
    this.overlapMs = options.overlapMs ?? 1_000;
    if (!Number.isSafeInteger(this.maxPages) || this.maxPages <= 0) {
      throw new TypeError('Lark page limit is invalid');
    }
    if (!Number.isSafeInteger(this.overlapMs) || this.overlapMs < 1_000) {
      throw new TypeError('Lark overlap must cover at least one second');
    }
  }

  async poll(input: LarkPollInput): Promise<LarkPollResult> {
    const initialSinceMs = safeTimestamp(input.initialSinceMs, 'initial cursor');
    const untilMs = safeTimestamp(input.untilMs, 'poll end');
    const storedCursor = this.options.store.cursor(input.conversationId);
    const cursor = storedCursor ?? initialSinceMs;
    const startMs = Math.max(0, cursor - this.overlapMs);
    if (untilMs < startMs) throw new TypeError('poll range is invalid');
    const fetched = await this.fetchHistory(
      input.conversationId,
      startMs,
      untilMs,
      input.signal,
    );
    const byId = new Map<string, NormalizedLarkMessage>();
    for (const message of fetched.messages) {
      if (message.conversationId === input.conversationId) {
        byId.set(`${message.platform}:${message.messageId}`, message);
      }
    }
    const unique = [...byId.values()].sort(
      (left, right) =>
        left.timestamp - right.timestamp ||
        left.messageId.localeCompare(right.messageId),
    );
    const unseen = unique.filter(
      (message) =>
        !this.options.store.hasMessage(message.platform, message.messageId),
    );
    const insertedCount = this.options.store.commitPoll({
      conversationId: input.conversationId,
      conversationType: input.conversationType,
      cursorMs: untilMs,
      messages: unique,
    });
    return {
      fetchedCount: fetched.fetchedCount,
      uniqueCount: unique.length,
      insertedCount,
      rejectedCount: fetched.rejectedCount,
      cursorMs: untilMs,
      messages: unseen,
    };
  }

  async ownerActivity(
    input: OwnerActivityInput,
  ): Promise<OwnerActivityResult> {
    const sinceMs = safeTimestamp(input.sinceMs, 'owner activity start');
    const untilMs = safeTimestamp(input.untilMs, 'owner activity end');
    if (untilMs < sinceMs) throw new TypeError('owner activity range is invalid');
    const fetched = await this.fetchHistory(
      input.conversationId,
      sinceMs,
      untilMs,
      input.signal,
    );
    const timestamps = fetched.messages
      .filter(
        (message) =>
          message.conversationId === input.conversationId &&
          message.senderId === input.ownerId &&
          message.timestamp >= sinceMs &&
          message.timestamp <= untilMs,
      )
      .map((message) => message.timestamp);
    if (timestamps.length === 0) return { active: false, lastActiveAt: null };
    return { active: true, lastActiveAt: Math.max(...timestamps) };
  }

  private async fetchHistory(
    conversationId: string,
    startMs: number,
    endMs: number,
    signal: AbortSignal,
  ): Promise<FetchResult> {
    const messages: NormalizedLarkMessage[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    let rejectedCount = 0;
    for (let pageNumber = 0; pageNumber < this.maxPages; pageNumber += 1) {
      const stdout = await this.options.transport.execute(
        buildHistoryArgs({
          conversationId,
          startMs,
          endMs,
          pageToken,
          profile: this.options.profile,
        }),
        signal,
      );
      const page = parseHistoryPage(stdout, 'poll');
      messages.push(...page.messages);
      rejectedCount += page.rejectedCount;
      if (!page.hasMore) {
        return {
          messages,
          fetchedCount: messages.length,
          rejectedCount,
        };
      }
      const next = page.nextPageToken;
      if (next === undefined || seenTokens.has(next)) {
        throw new Error('lark-cli pagination did not progress');
      }
      seenTokens.add(next);
      pageToken = next;
    }
    throw new Error('lark-cli history page limit exceeded');
  }
}
