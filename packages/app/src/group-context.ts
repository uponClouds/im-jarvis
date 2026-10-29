import { buildHistoryArgs, type LarkCliTransport } from '../../connectors/lark/src/cli.js';
import { parseHistoryPage } from '../../connectors/lark/src/normalize.js';
import type { NormalizedLarkMessage } from '../../connectors/lark/src/types.js';
import type { ConversationContext, IngestBatch, IngestMessage } from '../../core/src/ingest/index.js';
import type { SqliteDatabase } from '../../core/src/store/index.js';

const dayMs = 86_400_000;
const maxReferences = 8;
const maxDepth = 3;

export async function loadGroupContext(input: {
  batch: IngestBatch;
  database: SqliteDatabase;
  ownerId: string;
  profile: string;
  transport: LarkCliTransport;
  retentionMs: number;
  signal: AbortSignal;
}): Promise<ConversationContext> {
  const first = input.batch.messages[0];
  if (first === undefined || first.platform !== 'lark' || first.conversationType !== 'group') {
    return { messages: [], incomplete: false };
  }
  const until = Math.max(...input.batch.messages.map((message) => message.timestamp));
  const since = Math.max(0, until - Math.min(dayMs, input.retentionMs));
  const oldestReference = Math.max(0, until - input.retentionMs);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]);
  const found = new Map<string, IngestMessage>();
  const currentIds = new Set(input.batch.messages.map((message) => message.messageId));
  let incomplete = false;
  const accept = (message: NormalizedLarkMessage, oldest: number): boolean => {
    if (message.conversationId !== first.conversationId || message.timestamp > until ||
      message.timestamp < oldest || message.recalledAt !== null || currentIds.has(message.messageId)) return false;
    let text = message.text;
    if (text === null && message.senderId === input.ownerId && message.messageType === 'interactive') {
      const sent = input.database.prepare<[string, string], { text: string | null }>(
        `SELECT COALESCE(r.final_text, r.draft) AS text FROM replies r
         JOIN tasks t ON t.id = r.task_id
         WHERE t.conv_id = ? AND r.sent_msg_id = ? AND r.state = 'sent' AND r.sent_as = 'owner'`,
      ).get(first.conversationId, message.messageId);
      text = sent?.text ?? null;
    }
    if (text === null) incomplete = true;
    found.set(message.messageId, { ...message, text, conversationType: 'group' });
    return true;
  };
  try {
    const page = parseHistoryPage(await input.transport.execute(buildHistoryArgs({
      conversationId: first.conversationId, startMs: since, endMs: until + 1_000,
      profile: input.profile, descending: true,
    }), signal), 'poll');
    incomplete = page.hasMore || page.rejectedCount > 0;
    for (const message of page.messages.slice(0, 50)) accept(message, since);
  } catch {
    incomplete = true;
  }
  const queue: Array<{ id: string; depth: number }> = [];
  const enqueue = (message: IngestMessage, depth: number): void => {
    for (const id of [message.parentId, message.rootId]) {
      if (id !== undefined && id !== null) queue.push({ id, depth });
    }
  };
  for (const message of input.batch.messages) enqueue(message, 1);
  const visited = new Set<string>(currentIds);
  let fetched = 0;
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (visited.has(item.id)) continue;
    visited.add(item.id);
    if (item.depth > maxDepth || signal.aborted) { incomplete = true; continue; }
    let message = found.get(item.id);
    if (message === undefined) {
      if (fetched >= maxReferences) { incomplete = true; continue; }
      fetched++;
      try {
        const page = parseHistoryPage(await input.transport.execute([
          'api', 'GET', `/open-apis/im/v1/messages/${encodeURIComponent(item.id)}`,
          '--as', 'user', '--format', 'json', '--profile', input.profile,
        ], signal), 'poll');
        const quoted = page.messages.find((candidate) => candidate.messageId === item.id);
        if (quoted !== undefined) accept(quoted, oldestReference);
        message = found.get(item.id);
      } catch { incomplete = true; }
    }
    if (message === undefined) incomplete = true;
    else enqueue(message, item.depth + 1);
  }
  return {
    messages: [...found.values()].sort((a, b) => a.timestamp - b.timestamp || a.messageId.localeCompare(b.messageId)),
    incomplete,
  };
}
