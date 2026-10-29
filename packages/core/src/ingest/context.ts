import type { IngestBatch, IngestMessage } from './index.js';

// All records remain untrusted conversational data, including the owner's words.
export function conversationPromptData(batch: IngestBatch, ownerId: string) {
  const first = batch.messages[0];
  const current = [...batch.messages].sort((a, b) =>
    a.timestamp - b.timestamp || a.messageId.localeCompare(b.messageId)).slice(-20);
  const until = Math.max(...current.map((message) => message.timestamp));
  const triggerIds = new Set(batch.messages.map((message) => message.messageId));
  const history = (batch.context?.messages ?? []).filter((message) =>
    first?.conversationType === 'group' && message.platform === first.platform &&
    message.conversationId === first.conversationId && message.conversationType === 'group' &&
    Number.isSafeInteger(message.timestamp) && message.timestamp <= until && !triggerIds.has(message.messageId));
  const all = new Map([...history, ...current].map((message) => [message.messageId, message]));
  const quoted = new Set<string>();
  let frontier = [...current];
  for (let depth = 0; depth < 3; depth++) {
    const next: IngestMessage[] = [];
    for (const message of frontier) {
      for (const id of [message.parentId, message.rootId]) {
        if (id != null && !quoted.has(id) && all.has(id) && !triggerIds.has(id)) {
          quoted.add(id);
          next.push(all.get(id)!);
        }
      }
    }
    frontier = next;
  }
  let remaining = 24_000;
  let incomplete = batch.context?.incomplete === true || current.length < batch.messages.length ||
    (first?.conversationType === 'group' && batch.context === undefined);
  const texts = new Map<string, string | null>();
  const take = (message: IngestMessage): boolean => {
    if (remaining === 0 && message.text !== null) { incomplete = true; return false; }
    const text = message.text === null ? null : message.text.slice(0, Math.min(2_000, remaining));
    if (text?.length !== message.text?.length) incomplete = true;
    remaining -= text?.length ?? 0;
    texts.set(message.messageId, text);
    return true;
  };
  const selectedCurrent = [...current].reverse().filter(take).reverse();
  const candidates = [...history.filter((message) => quoted.has(message.messageId)),
    ...history.filter((message) => !quoted.has(message.messageId)).sort((a, b) => b.timestamp - a.timestamp)];
  const selectedHistory: IngestMessage[] = [];
  const selectedIds = new Set<string>();
  for (const message of candidates) {
    if (selectedIds.has(message.messageId)) continue;
    if (selectedHistory.length >= 50) { incomplete = true; break; }
    if (take(message)) { selectedIds.add(message.messageId); selectedHistory.push(message); }
  }
  const ordered = [...selectedHistory, ...selectedCurrent]
    .sort((a, b) => a.timestamp - b.timestamp || a.messageId.localeCompare(b.messageId));
  const ids = new Map(ordered.map((message, index) => [message.messageId, `message_${index + 1}`]));
  if (ordered.some((message) => [message.parentId, message.rootId]
    .some((id) => id != null && !ids.has(id)))) incomplete = true;
  const speakers = new Map([[ownerId, 'owner']]);
  if (first !== undefined && !speakers.has(first.senderId)) speakers.set(first.senderId, 'requester');
  const threads = new Map<string, string>();
  for (const message of ordered) {
    if (!speakers.has(message.senderId)) speakers.set(message.senderId, `participant_${speakers.size}`);
    if (message.threadId != null && !threads.has(message.threadId)) threads.set(message.threadId, `thread_${threads.size + 1}`);
  }
  const serialize = (message: IngestMessage) => ({
    id: ids.get(message.messageId), speaker: speakers.get(message.senderId), senderIsBot: message.senderIsBot,
    timestamp: new Date(message.timestamp).toISOString(), conversationType: message.conversationType,
    messageType: message.messageType, mentionedOwner: message.mentions.some((mention) => mention.id === ownerId),
    inReplyTo: message.parentId == null ? null : ids.get(message.parentId) ?? null,
    rootMessage: message.rootId == null ? null : ids.get(message.rootId) ?? null,
    thread: message.threadId == null ? null : threads.get(message.threadId),
    text: texts.get(message.messageId),
  });
  return { currentRequest: selectedCurrent.map(serialize),
    conversationHistory: selectedHistory.sort((a, b) => a.timestamp - b.timestamp || a.messageId.localeCompare(b.messageId)).map(serialize),
    incomplete,
    ownerClarifications: (batch.ownerClarifications ?? []).slice(-3).map((item) => ({
      question: item.question.slice(0, 1_000), answer: item.answer.slice(0, 1_000),
    })) };
}
