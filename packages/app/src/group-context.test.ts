import { describe, expect, it, vi } from 'vitest';

import type { IngestBatch } from '../../core/src/ingest/index.js';
import { openDatabase, runMigrations } from '../../core/src/store/index.js';
import { loadGroupContext } from './group-context.js';

const now = 1_800_000_000_000;
const day = 86_400_000;
function raw(id: string, text: string, extra: Record<string, unknown> = {}) {
  return { message_id: id, chat_id: 'oc_synthetic_group', msg_type: 'text',
    create_time: String(now - 1_000), sender: { id: 'ou_synthetic_colleague', sender_type: 'user' },
    body: { content: JSON.stringify({ text }) }, ...extra };
}
function batch(): IngestBatch {
  return { key: 'synthetic', openedAt: now, dueAt: now, messages: [{
    platform: 'lark', messageId: 'om_synthetic_current', conversationId: 'oc_synthetic_group',
    conversationType: 'group', senderId: 'ou_synthetic_requester', senderIsBot: false,
    senderTenant: 'synthetic', messageType: 'text', text: '弄完帮忙执行一下', mentions: [], timestamp: now,
    parentId: 'om_synthetic_quoted', rootId: 'om_synthetic_root', threadId: 'omt_synthetic_thread',
  }] };
}
function setup(recent: Record<string, unknown>[], references: Record<string, Record<string, unknown>> = {}, hasMore = false) {
  const database = openDatabase(':memory:');
  runMigrations(database, new URL('../../../db/migrations/', import.meta.url).pathname);
  const execute = vi.fn(async (args: readonly string[]) => {
    if (args.includes('/open-apis/im/v1/messages')) {
      return JSON.stringify({ ok: true, data: { items: recent, has_more: hasMore,
        ...(hasMore ? { page_token: 'synthetic-next' } : {}) } });
    }
    const id = decodeURIComponent(args[2]!.split('/').at(-1)!);
    return JSON.stringify({ ok: true, data: { items: references[id] === undefined ? [] : [references[id]] } });
  });
  const load = (input = batch()) => loadGroupContext({
    batch: input, database, ownerId: 'ou_synthetic_owner', profile: 'synthetic-profile',
    transport: { execute, stream: () => async function* () {}() },
    retentionMs: 7 * day, signal: new AbortController().signal,
  });
  return { database, execute, load };
}

describe('bounded group context', () => {
  it('uses only confirmed owner-sent reply text to fill known card messages', async () => {
    const state = setup([
      raw('om_synthetic_sent', '', { msg_type: 'interactive', sender: { id: 'ou_synthetic_owner', sender_type: 'user' } }),
      raw('om_synthetic_uncertain', '', { msg_type: 'interactive', sender: { id: 'ou_synthetic_owner', sender_type: 'user' } }),
      raw('om_synthetic_foreign_card', '', { msg_type: 'interactive' }),
    ]);
    state.database.prepare(`INSERT INTO conversations (id,platform,type)
      VALUES ('oc_synthetic_group','lark','group')`).run();
    state.database.prepare(`INSERT INTO tasks (id,conv_id,request_ids_json,state,mode,created_at,idempotency_key)
      VALUES ('synthetic-task','oc_synthetic_group','[]','DONE','ask',1,'synthetic-key')`).run();
    for (const [id, status, draft] of [
      ['om_synthetic_sent', 'sent', 'Synthetic previously sent owner answer'],
      ['om_synthetic_uncertain', 'uncertain', 'UNCERTAIN_DRAFT_MUST_NOT_BE_CONTEXT'],
      ['om_synthetic_foreign_card', 'sent', 'OTHER_SENDER_MUST_NOT_USE_OWNER_LEDGER'],
    ]) {
      state.database.prepare(`INSERT INTO replies (id,task_id,draft,state,sent_as,sent_msg_id)
        VALUES (?,'synthetic-task',?,?,'owner',?)`).run(id, draft, status, id);
    }
    try {
      const result = await state.load();
      expect(result.messages.find((message) => message.messageId === 'om_synthetic_sent')?.text)
        .toBe('Synthetic previously sent owner answer');
      expect(JSON.stringify(result)).not.toContain('UNCERTAIN_DRAFT_MUST_NOT_BE_CONTEXT');
      expect(JSON.stringify(result)).not.toContain('OTHER_SENDER_MUST_NOT_USE_OWNER_LEDGER');
    } finally { state.database.close(); }
  });

  it('includes earlier discussion, the owner and quoted ancestors in time order without storing context', async () => {
    const state = setup([
      raw('om_synthetic_owner', 'Synthetic owner reply', {
        sender: { id: 'ou_synthetic_owner', sender_type: 'user' }, create_time: String(now - 2_000),
      }),
      raw('om_synthetic_discussion', 'Synthetic earlier discussion', { create_time: String(now - 3_000) }),
    ], {
      om_synthetic_quoted: raw('om_synthetic_quoted', 'Synthetic quoted request', {
        create_time: String(now - 2 * day), parent_id: 'om_synthetic_root',
      }),
      om_synthetic_root: raw('om_synthetic_root', 'Synthetic root', { create_time: String(now - 3 * day) }),
    });
    try {
      const result = await state.load();
      expect(result.messages.map((message) => message.text)).toEqual([
        'Synthetic root', 'Synthetic quoted request', 'Synthetic earlier discussion', 'Synthetic owner reply',
      ]);
      expect(result.incomplete).toBe(false);
      expect(state.execute).toHaveBeenCalledTimes(3);
      const args = state.execute.mock.calls[0]![0];
      expect(JSON.parse(args[args.indexOf('--params') + 1]!)).toMatchObject({
        sort_type: 'ByCreateTimeDesc', page_size: 50,
      });
      expect(state.database.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 0 });
      expect(state.database.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual({ count: 0 });
    } finally { state.database.close(); }
  });

  it('rejects cross-group, future, expired and recalled messages, including quoted targets', async () => {
    const state = setup([
      raw('om_synthetic_cross', 'Cross group', { chat_id: 'oc_synthetic_other' }),
      raw('om_synthetic_future', 'Future', { create_time: String(now + 1_000) }),
      raw('om_synthetic_deleted', 'Deleted', { deleted: true }),
      raw('om_synthetic_old', 'Old', { create_time: String(now - 8 * day) }),
      raw('om_synthetic_valid', 'Valid'),
    ], {
      om_synthetic_quoted: raw('om_synthetic_quoted', 'Cross group quote', { chat_id: 'oc_synthetic_other' }),
      om_synthetic_root: raw('om_synthetic_root', 'Expired quote', { create_time: String(now - 8 * day) }),
    });
    try {
      const result = await state.load();
      expect(result.messages.map((message) => message.text)).toEqual(['Valid']);
      expect(result.incomplete).toBe(true);
    } finally { state.database.close(); }
  });

  it('does not query history for DMs and reports unavailable history without leaking errors', async () => {
    const state = setup([]);
    try {
      const dm = batch();
      dm.messages[0]!.conversationType = 'p2p';
      expect((await state.load(dm)).messages).toEqual([]);
      expect(state.execute).not.toHaveBeenCalled();
      state.execute.mockRejectedValue(new Error('private synthetic upstream failure'));
      const result = await state.load();
      expect(result).toMatchObject({ messages: [], incomplete: true });
      expect(JSON.stringify(result)).not.toContain('private');
    } finally { state.database.close(); }
  });

  it('bounds reference fetching and marks truncated history', async () => {
    const state = setup([], {}, true);
    const input = batch();
    input.messages = Array.from({ length: 20 }, (_, index) => ({
      ...input.messages[0]!, messageId: `om_synthetic_current_${index}`,
      parentId: `om_synthetic_parent_${index}`, rootId: null,
    }));
    try {
      expect((await state.load(input)).incomplete).toBe(true);
      expect(state.execute.mock.calls.length).toBeLessThanOrEqual(9);
    } finally { state.database.close(); }
  });
});
