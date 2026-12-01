import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';
import { addConversation, editConfigFile, fileConfigEditor, removeConversation } from './configEdit.ts';

const base = `# 主人的配置
owner: { open_id: ou_test_owner, name: 主人 }
mode: ask
conversations:
  # 私聊
  - id: oc_test_dm
    kind: p2p
    name: 与同事甲的私聊   # 行尾注释
  - { id: oc_test_group, kind: group, name: 测试群 }
reply: { mark: Agent Reply }
`;

describe('addConversation / removeConversation', () => {
  it('appends a group to the list and keeps comments, other settings and the rest of the list', () => {
    const next = addConversation(base, { id: 'oc_test_new', kind: 'group', name: '新项目群' });
    expect(next).toContain('# 主人的配置');
    expect(next).toContain('# 私聊');
    expect(next).toContain('# 行尾注释');
    expect(next).toContain('reply: { mark: Agent Reply }');
    const config = parseConfig(next);
    expect([...config.conversations.listed.keys()]).toEqual(['oc_test_dm', 'oc_test_group', 'oc_test_new']);
    expect(config.conversations.get('oc_test_new')).toMatchObject({ kind: 'group', name: '新项目群' });
  });

  it('writes the platform of a Slack channel, and leaves Lark groups as they were written', () => {
    const next = addConversation(base, { id: 'C0TESTNEW', kind: 'group', name: 'dev-multi-agent', platform: 'slack' });
    expect(parseConfig(next).conversations.get('C0TESTNEW')).toMatchObject({ kind: 'group', name: 'dev-multi-agent', platform: 'slack' });
    expect(addConversation(base, { id: 'oc_test_new', kind: 'group', name: '新群', platform: 'lark' })).not.toContain('platform');
  });

  it('starts a conversations list when there is none, and refuses one already listed', () => {
    const bare = 'owner: { open_id: ou_test_owner, name: 主人 }\n';
    expect([...parseConfig(addConversation(bare, { id: 'oc_test_new', kind: 'group', name: '新群' })).conversations.listed.keys()]).toEqual(['oc_test_new']);
    expect(() => addConversation(base, { id: 'oc_test_group', kind: 'group', name: '测试群' })).toThrow(/已在监听/u);
  });

  it('removes one listed conversation and nothing else, and refuses unknown ones', () => {
    const next = removeConversation(base, 'oc_test_group');
    expect([...parseConfig(next).conversations.listed.keys()]).toEqual(['oc_test_dm']);
    expect(next).toContain('# 行尾注释');
    expect(() => removeConversation(base, 'oc_test_other')).toThrow(/不在配置/u);
  });

  it('refuses a name that would break the YAML or the config', () => {
    const next = addConversation(base, { id: 'oc_test_new', kind: 'group', name: '群: "引号" #井号' });
    expect(parseConfig(next).conversations.get('oc_test_new')?.name).toBe('群: "引号" #井号');
    expect(() => addConversation(base, { id: 'not-a-chat', kind: 'group', name: 'x' })).toThrow();
  });
});

describe('editConfigFile', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'jarvis-config-edit-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('backs the kernel\'s config editor with the file', async () => {
    const file = join(dir, 'config.yaml');
    writeFileSync(file, base);
    const editor = fileConfigEditor(file);
    await editor.addConversation({ id: 'oc_test_new', kind: 'group', name: '新项目群' });
    await editor.removeConversation('oc_test_group');
    expect([...parseConfig(readFileSync(file, 'utf8')).conversations.listed.keys()]).toEqual(['oc_test_dm', 'oc_test_new']);
  });

  it('rewrites the file in place, keeping its permissions, and leaves it untouched when the edit fails', async () => {
    const file = join(dir, 'config.yaml');
    writeFileSync(file, base, { mode: 0o600 });
    await editConfigFile(file, (text) => addConversation(text, { id: 'oc_test_new', kind: 'group', name: '新项目群' }));
    expect(readFileSync(file, 'utf8')).toContain('oc_test_new');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const before = readFileSync(file, 'utf8');
    await expect(editConfigFile(file, (text) => removeConversation(text, 'oc_test_missing'))).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});
