import { describe, expect, it } from 'vitest';

import { parseHistoryPage } from './normalize.js';

describe('Lark message normalization', () => {
  it('extracts static post discussion and suppresses recalled message bodies', () => {
    const base = { message_id: 'om_synthetic_post', chat_id: 'oc_synthetic_chat', msg_type: 'post',
      create_time: '1792922400', sender: { id: 'ou_synthetic_owner', sender_type: 'user' },
      body: { content: JSON.stringify({ zh_cn: { title: 'Synthetic title', content: [[
        { tag: 'text', text: 'Fix this first. ' }, { tag: 'at', user_id: 'ou_synthetic_colleague', user_name: '合成同事' },
        { tag: 'a', text: 'Relevant discussion', href: 'https://synthetic.invalid' },
      ]] } }) } };
    const page = parseHistoryPage(JSON.stringify({ ok: true, data: { items: [base, {
      ...base, message_id: 'om_synthetic_recalled', deleted: true,
    }] } }), 'poll');
    expect(page.messages[0]?.text).toBe('Synthetic title\nFix this first. @合成同事Relevant discussion');
    expect(page.messages[1]?.text).toBeNull();
    expect(page.messages[1]?.recalledAt).not.toBeNull();
  });

  it('normalizes text, mentions, reply/thread references and image metadata', () => {
    const page = parseHistoryPage(
      JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              message_id: 'om_synthetic_text',
              chat_id: 'oc_synthetic_chat',
              msg_type: 'text',
              create_time: '1792922400',
              update_time: '1792922401000',
              sender: {
                id: 'ou_synthetic_sender',
                sender_type: 'user',
                tenant_key: 'tenant_synthetic',
              },
              body: { content: '{"text":"hello @_user_1"}' },
              mentions: [
                {
                  key: '@_user_1',
                  id: 'ou_synthetic_mention',
                  name: 'Synthetic Mention',
                },
              ],
              parent_id: 'om_synthetic_parent',
              root_id: 'om_synthetic_root',
              thread_id: 'omt_synthetic_thread',
            },
            {
              message_id: 'om_synthetic_image',
              chat_id: 'oc_synthetic_chat',
              msg_type: 'image',
              create_time: '1792922401000',
              sender: { id: 'cli_synthetic_bot', sender_type: 'app' },
              body: { content: '{"image_key":"img_synthetic_key"}' },
            },
          ],
          has_more: true,
          page_token: 'synthetic-next-page',
        },
      }),
      'poll',
    );

    expect(page).toEqual({
      messages: [
        {
          platform: 'lark',
          messageId: 'om_synthetic_text',
          conversationId: 'oc_synthetic_chat',
          messageType: 'text',
          senderId: 'ou_synthetic_sender',
          senderIsBot: false,
          senderTenant: 'tenant_synthetic',
          text: 'hello @_user_1',
          mentions: [
            {
              key: '@_user_1',
              id: 'ou_synthetic_mention',
              name: 'Synthetic Mention',
            },
          ],
          parentId: 'om_synthetic_parent',
          rootId: 'om_synthetic_root',
          threadId: 'omt_synthetic_thread',
          timestamp: 1_792_922_400_000,
          editedAt: 1_792_922_401_000,
          recalledAt: null,
          via: 'poll',
        },
        {
          platform: 'lark',
          messageId: 'om_synthetic_image',
          conversationId: 'oc_synthetic_chat',
          messageType: 'image',
          senderId: 'cli_synthetic_bot',
          senderIsBot: true,
          senderTenant: null,
          text: null,
          mentions: [],
          parentId: null,
          rootId: null,
          threadId: null,
          image: { key: 'img_synthetic_key' },
          timestamp: 1_792_922_401_000,
          editedAt: null,
          recalledAt: null,
          via: 'poll',
        },
      ],
      rejectedCount: 0,
      hasMore: true,
      nextPageToken: 'synthetic-next-page',
    });
  });

  it('skips records with missing required fields and rejects unsafe pagination', () => {
    expect(
      parseHistoryPage(
        JSON.stringify({
          ok: true,
          data: {
            items: [
              { message_id: 'om_missing_everything' },
              null,
            ],
            has_more: false,
          },
        }),
        'poll',
      ),
    ).toMatchObject({ messages: [], rejectedCount: 2, hasMore: false });
    expect(() =>
      parseHistoryPage(
        '{"ok":true,"data":{"items":[],"has_more":true}}',
        'poll',
      ),
    ).toThrow('lark-cli pagination invalid');
  });

  it('does not echo malformed response bodies in errors', () => {
    expect(() => parseHistoryPage('not-json:SYNTHETIC BODY', 'poll')).toThrow(
      'lark-cli returned invalid JSON',
    );
    expect(() =>
      parseHistoryPage(
        '{"ok":false,"error":{"message":"SYNTHETIC BODY"}}',
        'poll',
      ),
    ).toThrow('lark-cli history request failed');
  });
});
