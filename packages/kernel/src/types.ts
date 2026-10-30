import type { Static, TSchema } from 'typebox';

/** L0 read-only, L1 low-risk write, L2 needs owner approval, L3 forbidden. */
export type RiskLevel = 0 | 1 | 2 | 3;

export type Mode = 'ask' | 'auto';

export type ConversationKind = 'p2p' | 'group';

export interface Mention {
  id: string;
  name?: string;
}

/** A normalized IM message. `text` is null for recalled or unsupported content. */
export interface Message {
  id: string;
  conversationId: string;
  senderId: string;
  senderName?: string;
  senderIsBot: boolean;
  text: string | null;
  mentions: Mention[];
  parentId: string | null;
  rootId: string | null;
  threadId: string | null;
  createdAt: number;
  recalled: boolean;
}

/** Owner action on a card the bot sent to the owner. */
export interface CardAction {
  eventId: string;
  operatorId: string;
  cardMessageId: string;
  value: Record<string, string>;
  formValue: Record<string, string>;
}

export type ChannelEvent =
  | { type: 'message'; message: Message }
  | { type: 'card_action'; action: CardAction };

// ---------------------------------------------------------------------------
// Owner cards: channel-neutral description, rendered by each Channel.

export interface CardButton {
  label: string;
  style: 'primary' | 'danger' | 'default';
  /** Callback payload; returned verbatim in `CardAction.value`. */
  value: Record<string, string>;
}

export interface OwnerCard {
  title: string;
  tone: 'info' | 'warning' | 'danger' | 'success' | 'neutral';
  /** Plain text sections; channels must escape them. */
  sections: { label?: string; text: string }[];
  input?: { name: string; placeholder: string };
  buttons: CardButton[];
  footnote?: string;
}

export interface Channel {
  /** Stream of inbound events until `signal` aborts. */
  events(signal: AbortSignal): AsyncIterable<ChannelEvent>;
  /** Reply in a conversation as the owner. Must append the reply mark itself. */
  reply(input: {
    conversationId: string;
    text: string;
    replyToMessageId?: string;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ messageId: string }>;
  /** Send a card to the owner as the bot. */
  sendOwnerCard(input: {
    card: OwnerCard;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ messageId: string }>;
  updateOwnerCard(input: {
    messageId: string;
    card: OwnerCard;
    signal: AbortSignal;
  }): Promise<void>;
  /** Fresh read of recent messages, ascending by time. */
  history(input: {
    conversationId: string;
    sinceMs: number;
    signal: AbortSignal;
  }): Promise<Message[]>;
}

/** Thrown by `Channel.reply` when the platform definitely did not deliver the message. */
export class DeliveryRejectedError extends Error {
  override readonly name = 'DeliveryRejectedError';
}

// ---------------------------------------------------------------------------
// Capabilities (implemented by providers, enforced by the hub).

export interface CapabilityContext {
  taskId: string;
  conversationId: string;
  caller: 'brain' | 'worker';
  signal: AbortSignal;
}

export interface Capability<S extends TSchema = TSchema> {
  name: string;
  description: string;
  parameters: S;
  /** Deterministic risk of this concrete call. */
  risk(args: Static<S>, ctx: CapabilityContext): RiskLevel;
  /** Human-readable targets, used in audit and approval cards. */
  targets(args: Static<S>, ctx: CapabilityContext): string[];
  execute(args: Static<S>, ctx: CapabilityContext): Promise<unknown>;
}

export type CapabilityResult =
  | { status: 'ok'; data: unknown }
  | { status: 'denied'; reason: string }
  | { status: 'pending_approval'; reason: string }
  | { status: 'error'; reason: string };

export interface CapabilityDescriptor {
  name: string;
  description: string;
  parameters: TSchema;
}

/** The view of the hub granted to one task. */
export interface CapabilitySession {
  readonly capabilities: readonly CapabilityDescriptor[];
  invoke(name: string, args: unknown): Promise<CapabilityResult>;
}

export interface CapabilityHub {
  session(ctx: CapabilityContext, grant: readonly string[]): CapabilitySession;
}

// ---------------------------------------------------------------------------
// Brain port.

export interface ContextMessage {
  /** Ephemeral reference such as `m3`; never a platform ID. */
  ref: string;
  role: 'owner' | 'member' | 'bot';
  senderName: string;
  text: string;
  at: number;
  replyToRef?: string;
  mentionsOwner: boolean;
}

export interface BrainInput {
  taskId: string;
  conversation: { kind: ConversationKind; name: string };
  owner: { name: string; aliases: string[] };
  history: ContextMessage[];
  requests: ContextMessage[];
  ownerNotes: { question: string; answer: string }[];
  contextIncomplete: boolean;
  capabilities: CapabilitySession;
  signal: AbortSignal;
}

export type BrainDecision =
  | { kind: 'reply'; draft: string; confidence: number; riskHint: RiskLevel; summary: string }
  | { kind: 'ask_owner'; question: string; summary: string }
  | { kind: 'notify_owner'; notice: string; summary: string }
  | { kind: 'ignore'; summary: string };

export interface Brain {
  run(input: BrainInput): Promise<BrainDecision>;
}
