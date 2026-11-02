import type { WatchedConversation } from './engine.ts';
import type { Mode } from './types.ts';

/** What the engine needs to know about which conversations it may process. */
export interface ConversationDirectory {
  get(conversationId: string): WatchedConversation | undefined;
  has(conversationId: string): boolean;
}

export interface AllP2pRule {
  mode?: Mode;
  /** Never processed, never stored as text. */
  exclude: readonly string[];
}

/**
 * Listed conversations plus, optionally, every private chat ("*" p2p rule).
 * Private chats join when the channel discovers them; a listed entry always
 * wins over the wildcard, and excluded chats can never join.
 */
export class WatchedConversations implements ConversationDirectory {
  readonly listed: ReadonlyMap<string, WatchedConversation>;
  readonly allP2p: AllP2pRule | null;
  readonly #excluded: ReadonlySet<string>;
  readonly #discovered = new Map<string, string>();

  constructor(listed: ReadonlyMap<string, WatchedConversation>, allP2p: AllP2pRule | null = null) {
    this.listed = listed;
    this.allP2p = allP2p;
    this.#excluded = new Set(allP2p?.exclude ?? []);
  }

  get(conversationId: string): WatchedConversation | undefined {
    const listed = this.listed.get(conversationId);
    if (listed !== undefined) return listed;
    if (this.allP2p === null || this.#excluded.has(conversationId)) return undefined;
    const name = this.#discovered.get(conversationId);
    if (name === undefined) return undefined;
    return { kind: 'p2p', name, ...(this.allP2p.mode === undefined ? {} : { mode: this.allP2p.mode }) };
  }

  has(conversationId: string): boolean {
    return this.get(conversationId) !== undefined;
  }

  /** Adds a private chat found by the channel; false if the wildcard is off or the chat is excluded. */
  discover(conversationId: string, name: string): boolean {
    if (this.allP2p === null || this.#excluded.has(conversationId) || this.listed.has(conversationId)) return false;
    this.#discovered.set(conversationId, name.trim().length === 0 ? '私聊' : name.trim());
    return true;
  }

  isExcluded(conversationId: string): boolean {
    return this.#excluded.has(conversationId);
  }
}
