import { CapabilityUserError } from '@im-jarvis/kernel';
import type { CapabilityContext } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { SlackApiError } from './api.ts';
import type { SlackCalls } from './channel.ts';
import { slackWorkspaceCapabilities, slackWorkspaceCapabilityNames } from './workspace.ts';

const ctx: CapabilityContext = {
  taskId: 't-slack-1',
  conversationId: 'oc_owner',
  caller: 'brain',
  signal: new AbortController().signal,
};

function fakeApi(handler: (method: string, params: Record<string, string | number | boolean | undefined>) => Record<string, unknown>) {
  const seen: { method: string; params: Record<string, string | number | boolean | undefined> }[] = [];
  const api: Pick<SlackCalls, 'call'> = {
    async call(method, params) {
      seen.push({ method, params });
      return handler(method, params);
    },
  };
  return { api, seen };
}

describe('slackWorkspaceCapabilities', () => {
  it('registers all 3 read-only L0 tainting Slack workspace capabilities', () => {
    const { api } = fakeApi(() => ({ ok: true }));
    const caps = slackWorkspaceCapabilities({ api, timeZone: () => 'Asia/Shanghai' });
    expect(caps.map((c) => c.name)).toEqual([...slackWorkspaceCapabilityNames]);
    for (const cap of caps) {
      expect(cap.readOnly).toBe(true);
      expect(cap.taints).toBe(true);
      expect(cap.risk({}, ctx)).toBe(0);
    }
  });

  it('searches Slack messages, reads threads, and searches files across the workspace', async () => {
    const { api, seen } = fakeApi((method) => {
      if (method === 'search.messages') {
        return {
          ok: true,
          messages: {
            total: 1,
            matches: [{
              channel: { id: 'C0TEST1', name: 'eng-release' },
              username: 'alice',
              ts: '1765900000.000100',
              text: '发版已完成',
              permalink: 'https://example.slack.com/archives/C0TEST1/p1765900000000100',
            }],
          },
        };
      }
      if (method === 'conversations.replies') {
        return {
          ok: true,
          messages: [
            { user: 'U0TESTA', ts: '1765900000.000100', text: '根消息' },
            { user: 'U0TESTB', ts: '1765900060.000200', text: '已确认' },
          ],
        };
      }
      if (method === 'search.files') {
        return {
          ok: true,
          files: {
            total: 1,
            matches: [{
              id: 'F0TEST1',
              title: '发布手册',
              name: 'release.md',
              filetype: 'quip',
              username: 'bob',
              created: 1765900000,
              permalink: 'https://example.slack.com/files/F0TEST1',
            }],
          },
        };
      }
      return { ok: true };
    });

    const byName = new Map(slackWorkspaceCapabilities({ api, timeZone: () => 'UTC' }).map((c) => [c.name, c]));

    const msgRes = await byName.get('slack.messages.search')!.execute({ query: '发版', count: 5 }, ctx) as { total: number; matches: Record<string, unknown>[] };
    expect(msgRes.total).toBe(1);
    expect(msgRes.matches[0]).toMatchObject({
      channel: 'eng-release',
      channel_id: 'C0TEST1',
      sender: 'alice',
      text: '发版已完成',
    });
    expect(seen[0]).toEqual({ method: 'search.messages', params: { query: '发版', count: 5, sort: 'timestamp', sort_dir: 'desc' } });

    const threadRes = await byName.get('slack.thread.read')!.execute({ channel_id: 'C0TEST1', thread_ts: '1765900000.000100', limit: 20 }, ctx) as { messages: Record<string, unknown>[] };
    expect(threadRes.messages).toHaveLength(2);
    expect(threadRes.messages[1]).toMatchObject({ sender: 'U0TESTB', text: '已确认' });

    const fileRes = await byName.get('slack.files.search')!.execute({ query: '发布手册' }, ctx) as { total: number; matches: Record<string, unknown>[] };
    expect(fileRes.total).toBe(1);
    expect(fileRes.matches[0]).toMatchObject({ id: 'F0TEST1', title: '发布手册', filetype: 'quip' });
  });

  it('validates channel/thread IDs and surfaces missing_scope clearly as CapabilityUserError', async () => {
    const { api } = fakeApi(() => {
      throw new SlackApiError('search.messages', 'missing_scope');
    });
    const byName = new Map(slackWorkspaceCapabilities({ api, timeZone: () => 'UTC' }).map((c) => [c.name, c]));

    await expect(byName.get('slack.thread.read')!.execute({ channel_id: 'bad id', thread_ts: '123.456' }, ctx)).rejects.toBeInstanceOf(CapabilityUserError);
    await expect(byName.get('slack.messages.search')!.execute({ query: 'test' }, ctx)).rejects.toThrow(/search:read/u);
  });
});
