import type { LarkConversationType } from './types.js';

export interface DiscoveredLarkConversation {
  conversationId: string;
  conversationType: LarkConversationType;
}

export interface ChatSelection {
  dms: 'all' | 'none';
  groups: {
    mode: 'allowlist' | 'all' | 'none';
    allow: readonly string[];
  };
  maxChats: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedIdentity(value: string, label: string): string {
  if (value.length === 0 || value.length > 256 || /\s|\0/u.test(value)) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

export function buildChatListArgs(profile: string): string[] {
  return [
    'im',
    '+chat-list',
    '--as',
    'user',
    '--types',
    'p2p,group',
    '--sort',
    'active_time',
    '--page-size',
    '100',
    '--page-all',
    '--page-limit',
    '10',
    '--format',
    'json',
    '--profile',
    boundedIdentity(profile, 'Lark profile'),
  ];
}

export function parseChatList(
  stdout: string,
  selection: ChatSelection,
): DiscoveredLarkConversation[] {
  if (!Number.isSafeInteger(selection.maxChats) || selection.maxChats <= 0) {
    throw new TypeError('Lark chat limit is invalid');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('lark-cli returned invalid JSON');
  }
  if (
    !isRecord(parsed) ||
    parsed.ok !== true ||
    !isRecord(parsed.data) ||
    !Array.isArray(parsed.data.chats)
  ) {
    throw new Error('lark-cli chat discovery failed');
  }
  if (
    !isRecord(parsed.meta) ||
    !isRecord(parsed.meta.pagination) ||
    parsed.meta.pagination.complete !== true
  ) {
    throw new Error('lark-cli chat discovery pagination is incomplete');
  }
  const allowedGroups = new Set(selection.groups.allow);
  const seen = new Set<string>();
  const conversations: DiscoveredLarkConversation[] = [];
  for (const item of parsed.data.chats) {
    if (
      !isRecord(item) ||
      typeof item.chat_id !== 'string' ||
      item.chat_id.length === 0 ||
      typeof item.chat_mode !== 'string' ||
      typeof item.chat_status !== 'string' ||
      !new Set(['p2p', 'group', 'topic']).has(item.chat_mode) ||
      !new Set(['normal', 'dissolved', 'dissolved_save']).has(item.chat_status)
    ) {
      throw new Error('lark-cli chat discovery response shape changed');
    }
    if (item.chat_status !== 'normal' || seen.has(item.chat_id)) continue;
    const isDm = item.chat_mode === 'p2p';
    const selected = isDm
      ? selection.dms === 'all'
      : selection.groups.mode === 'all' ||
        (selection.groups.mode === 'allowlist' && allowedGroups.has(item.chat_id));
    if (!selected) continue;
    seen.add(item.chat_id);
    conversations.push({
      conversationId: item.chat_id,
      conversationType: isDm ? 'p2p' : 'group',
    });
    if (conversations.length > selection.maxChats) {
      throw new Error('Lark chat limit exceeded');
    }
  }
  return conversations;
}
