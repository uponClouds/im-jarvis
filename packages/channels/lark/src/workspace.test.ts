import { CapabilityUserError } from '@im-jarvis/kernel';
import type { CapabilityContext } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { LarkCli } from './cli.ts';
import { larkWorkspaceCapabilities, larkWorkspaceCapabilityNames } from './workspace.ts';

const ctx: CapabilityContext = {
  taskId: 't-1',
  conversationId: 'oc_owner',
  caller: 'brain',
  signal: new AbortController().signal,
};

function makeCli(handler: (args: readonly string[]) => { stdout: string; stderr?: string; failed?: boolean; reason?: string }) {
  const seen: string[][] = [];
  const cli = new LarkCli({
    path: '/usr/local/bin/lark-cli',
    exec: async (_file, args) => {
      seen.push([...args]);
      const res = handler(args);
      return { stdout: res.stdout, stderr: res.stderr ?? '', failed: res.failed ?? false, reason: res.reason ?? '' };
    },
  });
  return { cli, seen };
}

describe('larkWorkspaceCapabilities', () => {
  it('registers all 6 read-only L0 tainting Lark workspace capabilities', () => {
    const { cli } = makeCli(() => ({ stdout: '{"ok":true,"data":{}}' }));
    const caps = larkWorkspaceCapabilities(cli);
    expect(caps.map((c) => c.name)).toEqual([...larkWorkspaceCapabilityNames]);
    for (const cap of caps) {
      expect(cap.readOnly).toBe(true);
      expect(cap.taints).toBe(true);
      expect(cap.risk({}, ctx)).toBe(0);
    }
  });

  it('invokes lark-cli read-only shortcuts with --as user and flag-injection-safe arguments', async () => {
    const { cli, seen } = makeCli((args) => {
      if (args[0] === 'docs' && args[1] === '+search') {
        return { stdout: JSON.stringify({ ok: true, data: { items: [{ title: '架构文档', token: 'doc_1' }] } }) };
      }
      if (args[0] === 'docs' && args[1] === '+fetch') {
        return { stdout: '# 标题\n正文内容' };
      }
      if (args[0] === 'calendar' && args[1] === '+agenda') {
        return { stdout: JSON.stringify({ ok: true, data: { events: [{ summary: '周会' }] } }) };
      }
      if (args[0] === 'minutes' && args[1] === '+search') {
        return { stdout: JSON.stringify({ ok: true, data: { minutes: [{ token: 'min_1', title: '评审会' }] } }) };
      }
      if (args[0] === 'minutes' && args[1] === '+detail') {
        return { stdout: JSON.stringify({ ok: true, data: { summary: '讨论了架构方案' } }) };
      }
      if (args[0] === 'task' && args[1] === '+get-my-tasks') {
        return { stdout: JSON.stringify({ ok: true, data: { tasks: [{ summary: '跟进发布' }] } }) };
      }
      return { stdout: '{"ok":true,"data":{}}' };
    });

    const byName = new Map(larkWorkspaceCapabilities(cli).map((c) => [c.name, c]));

    const docsRes = await byName.get('lark.docs.search')!.execute({ query: '-weird-flag', page_size: 10 }, ctx);
    expect(docsRes).toEqual({ items: [{ title: '架构文档', token: 'doc_1' }] });
    expect(seen[0]).toEqual(['docs', '+search', '--as', 'user', '--format', 'json', '--query=-weird-flag', '--page-size=10']);

    const fetchRes = await byName.get('lark.docs.fetch')!.execute({ doc: 'https://example.feishu.cn/docx/abc123', scope: 'outline' }, ctx);
    expect(fetchRes).toEqual({ content: '# 标题\n正文内容' });
    expect(seen[1]).toEqual(['docs', '+fetch', '--as', 'user', '--doc=https://example.feishu.cn/docx/abc123', '--doc-format=markdown', '--scope=outline']);

    const calRes = await byName.get('lark.calendar.agenda')!.execute({ start: '2026-12-17T00:00:00+08:00' }, ctx);
    expect(calRes).toEqual({ events: [{ summary: '周会' }] });
    expect(seen[2]).toEqual(['calendar', '+agenda', '--as', 'user', '--format', 'json', '--start=2026-12-17T00:00:00+08:00']);

    const minSearch = await byName.get('lark.minutes.search')!.execute({ query: '评审' }, ctx);
    expect(minSearch).toEqual({ minutes: [{ token: 'min_1', title: '评审会' }] });

    const minDetail = await byName.get('lark.minutes.detail')!.execute({ minute_tokens: 'min_1,min_2' }, ctx);
    expect(minDetail).toEqual({ summary: '讨论了架构方案' });
    expect(seen[4]).toEqual(['minutes', '+detail', '--as', 'user', '--format', 'json', '--minute-tokens=min_1,min_2', '--summary', '--todo', '--chapter']);

    const tasks = await byName.get('lark.tasks.list')!.execute({ complete: false, query: '发布' }, ctx);
    expect(tasks).toEqual({ tasks: [{ summary: '跟进发布' }] });
    expect(seen[5]).toEqual(['task', '+get-my-tasks', '--as', 'user', '--format', 'json', '--complete=false', '--query=发布']);
  });

  it('rejects malformed minute tokens / timestamps and surfaces LarkApiError as CapabilityUserError', async () => {
    const { cli } = makeCli(() => ({
      stdout: JSON.stringify({ ok: false, error: { type: 'api', code: 99991672, message: 'Access denied. missing scope: calendar:calendar:readonly' } }),
      failed: true,
      reason: 'exit 1',
    }));
    const byName = new Map(larkWorkspaceCapabilities(cli).map((c) => [c.name, c]));

    await expect(byName.get('lark.minutes.detail')!.execute({ minute_tokens: '../etc/passwd' }, ctx)).rejects.toBeInstanceOf(CapabilityUserError);
    await expect(byName.get('lark.calendar.agenda')!.execute({ start: 'not a date; rm -rf' }, ctx)).rejects.toBeInstanceOf(CapabilityUserError);
    await expect(byName.get('lark.calendar.agenda')!.execute({}, ctx)).rejects.toBeInstanceOf(CapabilityUserError);
  });
});
