import { describe, expect, it } from 'vitest';
import type { JarvisConfig } from './config.ts';
import { parseConfig } from './config.ts';
import { ConfigReloader, configChanges } from './reload.ts';

const base = `
owner: { open_id: ou_test_owner, name: 主人 }
mode: ask
conversations:
  - { id: oc_test_group, kind: group, name: 测试群 }
`;

function reloader(initial: string) {
  let text = initial;
  let running = parseConfig(initial);
  const applied: JarvisConfig[] = [];
  const notices: { title: string; lines: string[]; tone: string }[] = [];
  const audits: { type: string; data: Record<string, unknown> }[] = [];
  const instance = new ConfigReloader({
    text: initial,
    read: () => text,
    running: () => running,
    apply: (next) => {
      running = next;
      applied.push(next);
    },
    notify: async (title, lines, tone) => { notices.push({ title, lines, tone }); },
    audit: (type, data) => audits.push({ type, data }),
    log: { info() {}, warn() {}, error() {} },
  });
  return { instance, applied, notices, audits, write: (next: string) => { text = next; }, running: () => running };
}

describe('configChanges', () => {
  it('separates settings that apply live from those that need a restart', () => {
    const before = parseConfig(base);
    const after = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人, aliases: [老板], profile: 后端负责人, time_zone: Asia/Tokyo }
mode: auto
reply: { mark: 助理代回, ack_reaction: true }
digest: { interval_minutes: 30 }
groups: { debounce_seconds: 10 }
log: { retention_days: 3 }
topics: [{ name: 发布 }]
probes: { interval_minutes: 5 }
lark: { poll_interval_seconds: 45 }
github: { repos: [example/app] }
conversations:
  - { id: oc_test_group, kind: group, name: 测试群 }
  - { id: oc_test_dm, kind: p2p, name: 与同事甲的私聊 }
`);
    expect(configChanges(before, after)).toEqual({
      live: ['owner.aliases', 'owner.profile', 'owner.time_zone', 'mode', 'conversations', 'reply.mark', 'reply.ack_reaction', 'slack.ack_emoji', 'groups', 'digest'],
      restart: ['lark', 'github', 'log', 'topics', 'probes'],
    });
    expect(configChanges(before, parseConfig(base))).toEqual({ live: [], restart: [] });
    // Changing slack.ack_emoji alone applies live without triggering a Slack restart.
    const withAckOn = parseConfig(`${base}\nreply: { ack_reaction: true }\n`);
    expect(configChanges(withAckOn, parseConfig(`${base}\nreply: { ack_reaction: true }\nslack: { ack_emoji: rocket }\n`))).toEqual({
      live: ['slack.ack_emoji'],
      restart: [],
    });
    // The file size limit applies at once.
    expect(configChanges(before, parseConfig(`${base}\nattachments: { max_mb: 10 }\n`))).toEqual({ live: ['attachments'], restart: [] });

    // Slack, Antigravity, default worker and update_check are all tracked as restart-only.
    const extras = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人, slack_user_id: U0TESTOWNER }
mode: ask
slack: { enabled: true }
workers:
  default: claude
  update_check: false
  antigravity: { enabled: true }
conversations:
  - { id: oc_test_group, kind: group, name: 测试群 }
`);
    expect(configChanges(before, extras)).toEqual({
      live: ['service'],
      restart: ['owner.slack_user_id', 'slack', 'workers.antigravity', 'workers.default', 'workers.update_check'],
    });
    expect(configChanges(before, parseConfig(`${base}\nmcp_servers:\n  - { id: s1, command: /bin/true, tools: { t1: { risk: 0 } } }\n`))).toEqual({
      live: ['mcp_servers'],
      restart: [],
    });
  });
});

describe('ConfigReloader', () => {
  it('does nothing while the file is unchanged', async () => {
    const t = reloader(base);
    await t.instance.check();
    expect(t.applied).toEqual([]);
    expect(t.notices).toEqual([]);
  });

  it('applies live changes, keeps restart-only settings, and says which need a restart', async () => {
    const t = reloader(base);
    t.write(`${base}\nlark: { poll_interval_seconds: 45 }\n`.replace('mode: ask', 'mode: auto'));
    await t.instance.check();
    expect(t.applied).toHaveLength(1);
    expect(t.running().mode).toBe('auto');
    expect(t.running().lark.pollIntervalMs).toBe(30_000);
    expect(t.audits).toEqual([{ type: 'config.reloaded', data: { live: ['mode'], restart: ['lark'] } }]);
    expect(t.notices).toEqual([{ title: '配置已更新', lines: ['已生效：mode', '需重启 Jarvis 才生效：lark'], tone: 'warning' }]);
  });

  it('keeps newer restart-only settings (slack, work_context, claude, antigravity, defaultWorker, updateCheck) untouched during live reloads', async () => {
    const t = reloader(base);
    t.write(`
owner: { open_id: ou_test_owner, name: 主人, slack_user_id: U0TESTOWNER }
mode: auto
slack: { enabled: true }
work_context: { enabled: true }
workers:
  default: claude
  update_check: false
  claude: { enabled: true }
  antigravity: { enabled: true }
conversations:
  - { id: oc_test_group, kind: group, name: 测试群 }
`);
    await t.instance.check();
    expect(t.running().mode).toBe('auto');
    expect(t.running().owner.slackUserId).toBeNull();
    expect(t.running().slack.enabled).toBe(false);
    expect(t.running().workContext.enabled).toBe(false);
    expect(t.running().claude.enabled).toBe(false);
    expect(t.running().antigravity.enabled).toBe(false);
    expect(t.running().defaultWorker).toBe('codex');
    expect(t.running().updateCheck).toBe(true);
  });

  it('keeps looked-up conversation names across a reload', async () => {
    const unnamed = `owner: { open_id: ou_test_owner, name: 主人 }\nconversations:\n  - { id: oc_test_group, kind: group }\n`;
    const t = reloader(unnamed);
    t.running().conversations.name('oc_test_group', '测试群');
    t.write(`${unnamed}mode: auto\n`);
    await t.instance.check();
    expect(t.running().conversations.get('oc_test_group')?.name).toBe('测试群');
  });

  it('only notifies when nothing but restart-only settings changed', async () => {
    const t = reloader(base);
    t.write(`${base}\nbrain: { max_turns: 8 }\n`);
    await t.instance.check();
    expect(t.applied).toEqual([]);
    expect(t.notices).toEqual([{ title: '配置已更新', lines: ['需重启 Jarvis 才生效：brain'], tone: 'warning' }]);
  });

  it('keeps the running config when the new file is invalid, and reports each broken version once', async () => {
    const t = reloader(base);
    t.write(base.replace('mode: ask', 'mode: always'));
    await t.instance.check();
    await t.instance.check();
    expect(t.applied).toEqual([]);
    expect(t.running().mode).toBe('ask');
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0]).toMatchObject({ title: '配置未生效', tone: 'danger' });
    expect(t.notices[0]?.lines.join('\n')).toContain('mode 只能是 ask 或 auto');
    expect(t.audits).toEqual([{ type: 'config.rejected', data: {} }]);
  });

  it('warns once when the file cannot be read and recovers when it is back', async () => {
    const warnings: string[] = [];
    let readable = false;
    let running = parseConfig(base);
    const instance = new ConfigReloader({
      text: base,
      read: () => {
        if (!readable) throw new Error('ENOENT');
        return base.replace('mode: ask', 'mode: auto');
      },
      running: () => running,
      apply: (next) => { running = next; },
      notify: async () => {},
      audit: () => {},
      log: { info() {}, warn: (event) => warnings.push(event), error() {} },
    });
    await instance.check();
    await instance.check();
    expect(warnings).toEqual(['config.unreadable']);
    readable = true;
    await instance.check();
    expect(running.mode).toBe('auto');
  });
});
