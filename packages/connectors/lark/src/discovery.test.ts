import { describe, expect, it } from 'vitest';

import { buildChatListArgs, parseChatList } from './discovery.js';

describe('Lark chat discovery', () => {
  it('uses the user identity and requires a complete bounded all-chat listing', () => {
    expect(buildChatListArgs('synthetic-owner')).toEqual([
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
      'synthetic-owner',
    ]);
  });

  it('selects all DMs and only allowlisted normal groups without retaining names', () => {
    const stdout = JSON.stringify({
      ok: true,
      data: {
        chats: [
          {
            chat_id: 'oc_synthetic_dm',
            chat_mode: 'p2p',
            chat_status: 'normal',
            name: 'must not be retained',
          },
          {
            chat_id: 'oc_synthetic_allowed',
            chat_mode: 'group',
            chat_status: 'normal',
            name: 'must not be retained',
          },
          {
            chat_id: 'oc_synthetic_other',
            chat_mode: 'topic',
            chat_status: 'normal',
          },
          {
            chat_id: 'oc_synthetic_dissolved',
            chat_mode: 'group',
            chat_status: 'dissolved',
          },
        ],
      },
      meta: { pagination: { complete: true } },
    });

    expect(
      parseChatList(stdout, {
        dms: 'all',
        groups: { mode: 'allowlist', allow: ['oc_synthetic_allowed'] },
        maxChats: 10,
      }),
    ).toEqual([
      { conversationId: 'oc_synthetic_dm', conversationType: 'p2p' },
      { conversationId: 'oc_synthetic_allowed', conversationType: 'group' },
    ]);
  });

  it('fails closed for incomplete, malformed or over-bound discovery output', () => {
    const response = (chats: unknown[], complete = true): string => JSON.stringify({
      ok: true,
      data: { chats },
      meta: { pagination: { complete } },
    });
    const options = {
      dms: 'all' as const,
      groups: { mode: 'all' as const, allow: [] },
      maxChats: 1,
    };

    expect(() => parseChatList(response([], false), options)).toThrow(
      'pagination is incomplete',
    );
    expect(() => parseChatList(response([{ chat_id: 'oc_missing_mode' }]), options))
      .toThrow('response shape changed');
    expect(() => parseChatList(response([
      { chat_id: 'oc_one', chat_mode: 'p2p', chat_status: 'normal' },
      { chat_id: 'oc_two', chat_mode: 'p2p', chat_status: 'normal' },
    ]), options)).toThrow('chat limit exceeded');
  });
});
