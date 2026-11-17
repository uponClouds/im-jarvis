import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '@im-jarvis/kernel';
import { configApplies, createPanelLoader, panelData } from './panel.ts';
import { versionOf } from './panelEdit.ts';

const fakeKey = ['sk', 'ABCDEFGHIJKLMNOPQRSTUV'].join('-');

const config = `
owner:
  open_id: ou_test_owner
  name: 测试主人
  aliases: [主人]
mode: ask
report_all_decisions: true
conversations:
  - id: oc_test_dm
    kind: p2p
    name: 与测试同事的私聊
  - id: oc_test_group
    kind: group
    name: 测试群
    mode: auto
reply:
  mark: Agent Reply
  approval_ttl_minutes: 60
brain:
  model: test-model
  # token: ${fakeKey}
`;

function seeded(): Store {
  const store = Store.open(':memory:');
  store.upsertMessage({ id: 'm1', conversationId: 'oc_test_dm', senderId: 'ou_test_colleague', senderName: '同事甲', senderIsBot: false, text: '机密正文', mentions: [], parentId: null, rootId: null, threadId: null, createdAt: 9_000, recalled: false }, 9_000);
  store.createTask('t1', 'oc_test_dm', 9_000);
  store.insertApproval({ id: 'a1', taskId: 't1', kind: 'reply', hash: 'h', nonce: 'n', payload: { draft: '草稿正文', replyToMessageId: null, level: 1, reasons: [], summary: '摘要' }, createdAt: 9_000, expiresAt: 99_000 });
  store.setSetting('read.grant.t1', JSON.stringify(['oc_test_group']));
  store.insertRule({ id: 'r1', text: '每天九点汇总', trigger: { kind: 'daily', at: '09:00' }, mode: 'confirm', createdAt: 1 });
  store.audit('reply.sent', 't1', { conversationId: 'oc_test_dm', text: '正文' }, 9_500);
  store.setSetting('playbook.proposals', JSON.stringify({ messageId: null, nonce: 'x', items: [{ edit: { id: null, text: '新条目' }, source: '测试群' }] }));
  return store;
}

const input = (store: Store, configText: string | null = config) => ({
  store,
  configFile: '/test/config.yaml',
  configText,
  playbook: { file: '/test/playbook.md', text: '# 去哪查\n- 指标看面板' },
  learned: { file: '/test/playbook.learned.md', notes: [{ id: 'n1', text: '日志在 test-cluster' }] },
  now: 10_000,
});

describe('panelData', () => {
  it('gathers settings, playbooks, conversations, rules, work and audit', () => {
    const data = panelData(input(seeded()));
    expect(data.overview).toMatchObject({ paused: false, mode: 'ask', pendingApprovals: 1 });
    expect(data.config.error).toBeNull();
    expect(data.config.settings).toContainEqual({ path: 'mode', value: 'ask', applies: 'live' });
    expect(data.config.settings).toContainEqual({ path: 'brain.model', value: 'test-model', applies: 'restart' });
    expect(data.playbook.text).toContain('指标看面板');
    expect(data.playbook.learned).toEqual([{ id: 'n1', text: '日志在 test-cluster', hidden: false }]);
    expect(data.playbook.editable).toBe(true);
    expect(data.config.editable).toContainEqual(expect.objectContaining({ path: 'mode', value: 'ask', fallback: 'ask' }));
    expect(data.config.editable).toContainEqual(expect.objectContaining({ path: 'retention_days', value: null, fallback: 7 }));
    // A setting that moved shows the value still written at its old place.
    const moved = panelData(input(seeded(), `${config}github:\n  repos: [example/app]\nworkers:\n  codex:\n    owner_trusted:\n      local_repos:\n        example/app: /srv/app\n`));
    expect(moved.config.editable).toContainEqual(expect.objectContaining({ path: 'workers.local_repos', value: { 'example/app': '/srv/app' } }));
    expect(data.playbook.proposals).toEqual([{ text: '新增：新条目', source: '测试群' }]);
    expect(data.conversations.listed).toContainEqual({ id: 'oc_test_dm', name: '与测试同事的私聊', kind: 'p2p', mode: 'ask', ownMode: null, messages: 1, requests: 1, lastAt: 9_000 });
    expect(data.conversations.listed).toContainEqual(expect.objectContaining({ id: 'oc_test_group', mode: 'auto', messages: 0 }));
    expect(data.rules[0]).toMatchObject({ text: '每天九点汇总', trigger: '每天 09:00', mode: 'confirm' });
    expect(data.work.approvals).toEqual([{ kind: 'reply', conversation: '与测试同事的私聊', taskId: 't1', createdAt: 9_000, expiresAt: 99_000 }]);
    expect(data.work.readGrants).toEqual([{ taskId: 't1', conversations: ['测试群'] }]);
    expect(data.audit.at(-1)).toMatchObject({ type: 'reply.sent', taskId: 't1' });
  });

  it('never carries message bodies, drafts or credentials', () => {
    const text = JSON.stringify(panelData(input(seeded())));
    expect(text).not.toContain('机密正文');
    expect(text).not.toContain('草稿正文');
    expect(text).not.toContain(fakeKey);
    expect(text).toContain('test-model\\n[疑似凭据，已隐藏]');
  });

  it('marks the playbook read-only on the panel when a line had to be hidden', () => {
    const data = panelData({ ...input(seeded()), playbook: { file: '/test/playbook.md', text: `- 指标看面板\n- token: ${fakeKey}` } });
    expect(data.playbook.editable).toBe(false);
  });

  it('still shows the rest when the config is missing or invalid', () => {
    const missing = panelData(input(seeded(), null));
    expect(missing.config.error).toMatch(/找不到/u);
    expect(missing.playbook.learned).toHaveLength(1);
    const broken = panelData(input(seeded(), 'mode: maybe\n'));
    expect(broken.config.error).not.toBeNull();
    expect(broken.config.raw).toBe('mode: maybe');
  });
});

describe('configApplies', () => {
  it('says which settings take effect without a restart', () => {
    expect(configApplies('mode')).toBe('live');
    expect(configApplies('reply.mark')).toBe('live');
    expect(configApplies('owner.aliases')).toBe('live');
    expect(configApplies('owner.open_id')).toBe('restart');
    expect(configApplies('owner.playbook_file')).toBe('restart');
    expect(configApplies('workers.codex.enabled')).toBe('restart');
    expect(configApplies('replyx')).toBe('restart');
  });
});

describe('createPanelLoader', () => {
  it('reads the config and both playbooks from next to the config, afresh each time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-panel-'));
    try {
      const configFile = join(dir, 'config.yaml');
      const load = createPanelLoader(Store.open(':memory:'), configFile, () => 10_000);
      expect(load().config.error).toMatch(/找不到/u);
      writeFileSync(configFile, config);
      writeFileSync(join(dir, 'playbook.md'), '- 指标看面板\n');
      writeFileSync(join(dir, 'playbook.learned.md'), '- [n4] 日志在 test-cluster\n<!-- jarvis-next: 5 -->\n');
      const data = load();
      expect(data.config.error).toBeNull();
      expect(data.playbook.file).toBe(join(dir, 'playbook.md'));
      expect(data.playbook.text).toBe('- 指标看面板');
      expect(data.versions?.playbook).toBe(versionOf('- 指标看面板\n'));
      expect(data.versions?.config).toBe(versionOf(config));
      expect(data.playbook.learned).toEqual([{ id: 'n4', text: '日志在 test-cluster', hidden: false }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
