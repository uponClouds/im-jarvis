import type { ContextMessage, Message } from './types.ts';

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

  const clip = (text: string): string => {
    const chars = [...text];
    if (chars.length <= limits.maxCharsPerMessage) return text;
    incomplete = true;
    return `${chars.slice(0, limits.maxCharsPerMessage).join('')}…[截断]`;
  };

  // Spend the budget on requests first, then on the newest history.
  let budget = limits.totalChars;
  const requestTexts = requests.map((message) => {
    const text = clip(message.text ?? '');
    budget -= [...text].length;
    return text;
  });
  const keptHistory: { message: Message; text: string }[] = [];
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message === undefined) continue;
    const text = clip(message.text ?? '');
    const size = [...text].length;
    if (size > budget) {
      incomplete = true;
      break;
    }
    budget -= size;
    keptHistory.unshift({ message, text });
  }

  const ordered = [
    ...keptHistory,
    ...requests.map((message, index) => ({ message, text: requestTexts[index] ?? '' })),
  ];
  const refs = new Map<string, string>();
  ordered.forEach(({ message }, index) => refs.set(message.id, `m${index + 1}`));
  const toContext = ({ message, text }: { message: Message; text: string }): ContextMessage => {
    const replyToRef = message.parentId === null ? undefined : refs.get(message.parentId);
    const others = message.mentions.filter((mention) => mention.id !== input.ownerId).map((mention) => mention.name ?? '成员');
    return {
      ref: refs.get(message.id) ?? '',
      role: message.senderId === input.ownerId ? 'owner' : message.senderIsBot ? 'bot' : 'member',
      senderName: message.senderName ?? '未知成员',
      text,
      at: message.createdAt,
      ...(replyToRef === undefined ? {} : { replyToRef }),
      mentionsOwner: message.mentions.some((mention) => mention.id === input.ownerId),
      ...(others.length === 0 ? {} : { mentionsOthers: others }),
    };
  };
  return {
    history: keptHistory.map(toContext),
    requests: ordered.slice(keptHistory.length).map(toContext),
    contextIncomplete: incomplete,
  };
}
