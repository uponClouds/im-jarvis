import type { ContextMessage, ConversationKind, Message } from './types.ts';

/** The channel appends a quoted message after the sender's own words; this splits them apart. */
const quotePattern = /\n\[引用 (.+?) 的消息\] ?([\s\S]*)$/u;

export function splitQuote(text: string): { own: string; quote: { from: string; text: string } | null } {
  const match = quotePattern.exec(text);
  if (match === null) return { own: text, quote: null };
  return { own: text.slice(0, match.index).trimEnd(), quote: { from: match[1] ?? '', text: (match[2] ?? '').trim() } };
}

/**
 * Whom a message is for, as names ('主人' for the owner): whoever it mentions,
 * the sender of the message it replies to (or quotes), and in a private chat
 * the other side. The brain and the router are both told this.
 */
export function addressees(message: Message, input: { ownerId: string; kind?: ConversationKind | undefined; parent: Message | null; counterpart: string | null }): string[] {
  const nameOf = (other: Message) => (other.senderId === input.ownerId ? '主人' : other.senderName ?? '成员');
  const others = message.mentions.filter((mention) => mention.id !== input.ownerId).map((mention) => mention.name ?? '成员');
  const quoted = splitQuote(message.text ?? '').quote;
  const repliedTo = input.parent !== null ? nameOf(input.parent) : quoted?.from ?? null;
  const fromOwner = message.senderId === input.ownerId;
  return [...new Set([
    ...(message.mentions.some((mention) => mention.id === input.ownerId) ? ['主人'] : []),
    ...others,
    ...(repliedTo !== null && repliedTo !== nameOf(message) ? [repliedTo] : []),
    ...(input.kind === 'p2p' ? [fromOwner ? input.counterpart : '主人'].filter((name): name is string => name !== null) : []),
  ])];
}

export interface ContextLimits {
  maxHistory: number;
  maxRequests: number;
  maxCharsPerMessage: number;
  totalChars: number;
}

export const defaultContextLimits: ContextLimits = {
  maxHistory: 50,
  maxRequests: 20,
  maxCharsPerMessage: 2_000,
  totalChars: 24_000,
};

export interface BuiltContext {
  history: ContextMessage[];
  requests: ContextMessage[];
  contextIncomplete: boolean;
  /** Message ID → its ref in this context (e.g. `m3`). */
  refs: ReadonlyMap<string, string>;
}

/**
 * Turns stored messages into bounded model input. Platform IDs never reach the
 * model: messages get ephemeral refs (`m1`, `m2`, ...) and replies point at refs.
 */
export function buildContext(input: {
  messages: readonly Message[];
  requestIds: ReadonlySet<string>;
  ownerId: string;
  limits?: ContextLimits;
  /** With it, a private chat's messages are known to be between the owner and the other side. */
  kind?: ConversationKind;
}): BuiltContext {
  const limits = input.limits ?? defaultContextLimits;
  let incomplete = false;
  const readable = input.messages.filter((message) => !message.recalled && message.text !== null);
  let requests = readable.filter((message) => input.requestIds.has(message.id));
  if (requests.length > limits.maxRequests) {
    requests = requests.slice(-limits.maxRequests);
    incomplete = true;
  }
  if (requests.length < input.requestIds.size) incomplete = true;
  const firstRequestAt = requests[0]?.createdAt ?? Number.POSITIVE_INFINITY;
  let history = readable.filter((message) => !input.requestIds.has(message.id) && message.createdAt <= firstRequestAt);
  if (history.length > limits.maxHistory) {
    history = history.slice(-limits.maxHistory);
    incomplete = true;
  }
  // What others (or the owner) said after the first request stays in the timeline as an aside.
  let asides = readable.filter((message) => !input.requestIds.has(message.id) && message.createdAt > firstRequestAt);
  if (asides.length > limits.maxHistory) {
    asides = asides.slice(-limits.maxHistory);
    incomplete = true;
  }

  const clip = (text: string): string => {
    const chars = [...text];
    if (chars.length <= limits.maxCharsPerMessage) return text;
    incomplete = true;
    return `${chars.slice(0, limits.maxCharsPerMessage).join('')}…[截断]`;
  };

  // Spend the budget on requests first, then on the newest history.
  let budget = limits.totalChars;
  const requestTexts = requests.map((message) => {
    const text = clip(splitQuote(message.text ?? '').own);
    budget -= [...text].length;
    return text;
  });
  // Then on asides, then on history, newest first, until the budget runs out.
  const keepNewest = (list: readonly Message[]): { message: Message; text: string }[] => {
    const kept: { message: Message; text: string }[] = [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index];
      if (message === undefined) continue;
      const text = clip(splitQuote(message.text ?? '').own);
      const size = [...text].length;
      if (size > budget) {
        incomplete = true;
        break;
      }
      budget -= size;
      kept.unshift({ message, text });
    }
    return kept;
  };
  const keptAsides = keepNewest(asides);
  const keptHistory = keepNewest(history);

  const timeline = [
    ...requests.map((message, index) => ({ message, text: requestTexts[index] ?? '', aside: false })),
    ...keptAsides.map((entry) => ({ ...entry, aside: true })),
  ].sort((a, b) => a.message.createdAt - b.message.createdAt || (a.message.id < b.message.id ? -1 : 1));
  const ordered = [...keptHistory.map((entry) => ({ ...entry, aside: false })), ...timeline];
  const refs = new Map<string, string>();
  ordered.forEach(({ message }, index) => refs.set(message.id, `m${index + 1}`));
  const byId = new Map(input.messages.map((message) => [message.id, message]));
  // The other side of a private chat: whoever else speaks in it.
  const counterpart = input.kind === 'p2p' ? input.messages.find((message) => message.senderId !== input.ownerId && !message.senderIsBot)?.senderName ?? null : null;
  const toContext = ({ message, text, aside }: { message: Message; text: string; aside: boolean }): ContextMessage => {
    const replyToRef = message.parentId === null ? undefined : refs.get(message.parentId);
    const others = message.mentions.filter((mention) => mention.id !== input.ownerId).map((mention) => mention.name ?? '成员');
    const quoted = splitQuote(message.text ?? '').quote;
    const parent = message.parentId === null ? undefined : byId.get(message.parentId);
    const to = addressees(message, { ownerId: input.ownerId, kind: input.kind, parent: parent ?? null, counterpart });
    return {
      ref: refs.get(message.id) ?? '',
      role: message.senderId === input.ownerId ? 'owner' : message.senderIsBot ? 'bot' : 'member',
      senderName: message.senderName ?? '未知成员',
      text,
      at: message.createdAt,
      ...(replyToRef === undefined ? {} : { replyToRef }),
      mentionsOwner: message.mentions.some((mention) => mention.id === input.ownerId),
      ...(others.length === 0 ? {} : { mentionsOthers: others }),
      ...(aside ? { aside: true } : {}),
      ...(to.length === 0 ? {} : { to }),
      ...(quoted === null || replyToRef !== undefined ? {} : { quote: { from: quoted.from, text: [...quoted.text.replace(/\s+/gu, ' ')].slice(0, 80).join('') } }),
    };
  };
  return {
    history: ordered.slice(0, keptHistory.length).map(toContext),
    requests: ordered.slice(keptHistory.length).map(toContext),
    contextIncomplete: incomplete,
    refs,
  };
}
