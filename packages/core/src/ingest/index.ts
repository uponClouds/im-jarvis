export interface IngestMention {
  id: string;
  key: string;
  name?: string;
}

export interface IngestMessage {
  platform: string;
  messageId: string;
  conversationId: string;
  conversationType: 'p2p' | 'group';
  senderId: string;
  senderIsBot: boolean;
  senderTenant: string | null;
  messageType: string;
  text: string | null;
  mentions: readonly IngestMention[];
  timestamp: number;
  parentId?: string | null;
  rootId?: string | null;
  threadId?: string | null;
}

export interface ConversationContext {
  messages: IngestMessage[];
  incomplete: boolean;
}

export interface IngestBatch {
  key: string;
  openedAt: number;
  dueAt: number;
  messages: IngestMessage[];
  context?: ConversationContext;
  ownerClarifications?: readonly { question: string; answer: string }[];
}

export interface IngestBufferOptions {
  ownerId: string;
  botIds: readonly string[];
  testBotAllowlist?: readonly {
    conversationId: string;
    botIds: readonly string[];
  }[];
  blacklistedConversationIds: readonly string[];
  debounceMs: number;
  maxMessagesPerBatch: number;
  maxOpenBatches: number;
}

export type IngestExclusion = 'owner' | 'bot' | 'blacklist';

export interface IngestPushResult {
  accepted: boolean;
  reason?: IngestExclusion;
  ready: IngestBatch[];
}

function safeInteger(value: number, label: string, allowZero: boolean): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    (!allowZero && value === 0)
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function batchKey(message: IngestMessage): string {
  return JSON.stringify([
    message.platform,
    message.conversationId,
    message.senderId,
  ]);
}

function cloneBatch(batch: IngestBatch): IngestBatch {
  return { ...batch, messages: [...batch.messages] };
}

export class BoundedIngestBuffer {
  private readonly botIds: Set<string>;
  private readonly blacklistedConversationIds: Set<string>;
  private readonly testBotsByConversation = new Map<string, Set<string>>();
  private readonly batches = new Map<string, IngestBatch>();

  constructor(private readonly options: IngestBufferOptions) {
    safeInteger(options.debounceMs, 'debounce duration', true);
    safeInteger(options.maxMessagesPerBatch, 'message batch bound', false);
    safeInteger(options.maxOpenBatches, 'open batch bound', false);
    this.botIds = new Set(options.botIds);
    for (const entry of options.testBotAllowlist ?? []) {
      const allowed = this.testBotsByConversation.get(entry.conversationId) ?? new Set<string>();
      for (const id of entry.botIds) {
        allowed.add(id);
        this.botIds.add(id);
      }
      this.testBotsByConversation.set(entry.conversationId, allowed);
    }
    this.blacklistedConversationIds = new Set(
      options.blacklistedConversationIds,
    );
  }

  get size(): number {
    return this.batches.size;
  }

  push(message: IngestMessage, now: number): IngestPushResult {
    safeInteger(now, 'ingest timestamp', true);
    const ready = this.flushDue(now);
    const reason = this.exclusion(message);
    if (reason !== undefined) return { accepted: false, reason, ready };
    // Known Bots must retain their identity through approval and loop protection,
    // even when the upstream sender type is absent.
    if (!message.senderIsBot && this.botIds.has(message.senderId)) {
      message = { ...message, senderIsBot: true };
    }

    const key = batchKey(message);
    const existing = this.batches.get(key);
    if (existing !== undefined) {
      existing.messages.push(message);
      if (existing.messages.length >= this.options.maxMessagesPerBatch) {
        this.batches.delete(key);
        ready.push(cloneBatch(existing));
      }
      return { accepted: true, ready };
    }

    if (this.batches.size >= this.options.maxOpenBatches) {
      const oldestKey = this.batches.keys().next().value as string | undefined;
      if (oldestKey !== undefined) {
        const oldest = this.batches.get(oldestKey);
        this.batches.delete(oldestKey);
        if (oldest !== undefined) ready.push(cloneBatch(oldest));
      }
    }
    const dueAt = now + this.options.debounceMs;
    if (!Number.isSafeInteger(dueAt)) {
      throw new RangeError('ingest batch deadline exceeds safe range');
    }
    const created: IngestBatch = {
      key,
      openedAt: now,
      dueAt,
      messages: [message],
    };
    if (
      this.options.debounceMs === 0 ||
      this.options.maxMessagesPerBatch === 1
    ) {
      ready.push(cloneBatch(created));
    } else {
      this.batches.set(key, created);
    }
    return { accepted: true, ready };
  }

  flushDue(now: number): IngestBatch[] {
    safeInteger(now, 'ingest timestamp', true);
    const ready: IngestBatch[] = [];
    for (const [key, batch] of this.batches) {
      if (batch.dueAt <= now) {
        this.batches.delete(key);
        ready.push(cloneBatch(batch));
      }
    }
    return ready.sort(
      (left, right) =>
        left.openedAt - right.openedAt || left.key.localeCompare(right.key),
    );
  }

  flushAll(): IngestBatch[] {
    const ready = [...this.batches.values()]
      .map(cloneBatch)
      .sort(
        (left, right) =>
          left.openedAt - right.openedAt || left.key.localeCompare(right.key),
      );
    this.batches.clear();
    return ready;
  }

  private exclusion(message: IngestMessage): IngestExclusion | undefined {
    if (message.senderId === this.options.ownerId) return 'owner';
    if (this.blacklistedConversationIds.has(message.conversationId)) {
      return 'blacklist';
    }
    if (message.senderIsBot || this.botIds.has(message.senderId)) {
      const allowedTestBot = message.platform === 'lark' &&
        message.conversationType === 'group' &&
        this.testBotsByConversation.get(message.conversationId)?.has(message.senderId) === true &&
        message.mentions.some((mention) => mention.id === this.options.ownerId);
      if (!allowedTestBot) return 'bot';
    }
    return undefined;
  }
}
