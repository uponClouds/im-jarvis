export type LarkConversationType = 'p2p' | 'group';
export type LarkMessagePath = 'poll' | 'event';

export interface LarkMention {
  id: string;
  key: string;
  name?: string;
}

export interface LarkImageMetadata {
  key: string;
}

export interface NormalizedLarkMessage {
  platform: 'lark';
  messageId: string;
  conversationId: string;
  messageType: string;
  senderId: string;
  senderIsBot: boolean;
  senderTenant: string | null;
  text: string | null;
  mentions: LarkMention[];
  parentId: string | null;
  rootId: string | null;
  threadId: string | null;
  image?: LarkImageMetadata;
  timestamp: number;
  editedAt: number | null;
  recalledAt: number | null;
  via: LarkMessagePath;
}

export interface LarkHistoryPage {
  messages: NormalizedLarkMessage[];
  rejectedCount: number;
  hasMore: boolean;
  nextPageToken?: string;
}

export interface LarkWakeHint {
  conversationId: string;
  messageId: string;
  timestamp: number;
}
