import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';
import { addMcpServer } from './configEdit.ts';
import { applySettingEdits, createPanelEditor, editableSettings, PanelEditError, versionOf } from './panelEdit.ts';

const config = `# 主人的配置
owner:
  open_id: ou_test_owner
  name: 测试主人
mode: ask # 先用 ask
conversations:
  - id: oc_test_dm
    kind: p2p
    name: 与测试同事的私聊
  - id: oc_test_group
    kind: group
    name: 测试群
    mode: auto
brain:
  model: test-model
`;

const fakeKey = ['sk', 'ABCDEFGHIJKLMNOPQRSTUV'].join('-');

describe('applySettingEdits', () => {
  it('edits live settings in place, keeping comments and the rest', () => {
    const next = applySettingEdits(config, [
      { path: 'mode', value: 'auto' },
      { path: 'reply.approval_ttl_minutes', value: 30 },
      { path: 'report_all_decisions', value: false },
      { path: 'owner.aliases', value: ['主人', '老板'] },
    ]);
    expect(next).toContain('# 主人的配置');
    expect(next).toContain('# 先用 ask');
    expect(next).toContain("aliases: [主人, 老板]");
    const parsed = parseConfig(next);
    expect(parsed.mode).toBe('auto');
    expect(parsed.reply.approvalTtlMs).toBe(30 * 60_000);
    expect(parsed.reportAllDecisions).toBe(false);
    expect(parsed.owner.aliases).toEqual(['主人', '老板']);
    expect(parsed.brain.model).toBe('test-model');
  });

  it('edits the delivered-file size limit in the reply group, live, within 1 to 1024 MB', () => {
    expect(parseConfig(applySettingEdits(config, [{ path: 'attachments.max_mb', value: 20 }])).attachments.maxBytes).toBe(20 * 1024 * 1024);
    expect(() => applySettingEdits(config, [{ path: 'attachments.max_mb', value: 5000 }])).toThrow();
    const item = editableSettings.find((setting) => setting.path === 'attachments.max_mb');
    expect(item).toMatchObject({ group: '回复', label: '附件大小上限', fallback: 50 });
    expect(item?.hint).toContain('30 MB');
  });

  it('sets or clears one conversation\'s mode', () => {
    const next = applySettingEdits(config, [
      { path: 'conversations.oc_test_dm.mode', value: 'auto' },
      { path: 'conversations.oc_test_group.mode', value: null },
    ]);
    const parsed = parseConfig(next);
    expect(parsed.conversations.listed.get('oc_test_dm')?.mode).toBe('auto');
    expect(parsed.conversations.listed.get('oc_test_group')?.mode).toBeUndefined();
    expect(() => applySettingEdits(config, [{ path: 'conversations.oc_test_none.mode', value: 'auto' }])).toThrow(PanelEditError);
  });

  it('clears optional settings back to their default with null', () => {
    const withZone = applySettingEdits(config, [{ path: 'owner.time_zone', value: 'Asia/Shanghai' }]);
    expect(parseConfig(withZone).owner.timeZone).toBe('Asia/Shanghai');
    expect(parseConfig(applySettingEdits(withZone, [{ path: 'owner.time_zone', value: null }])).owner.timeZone).toBeNull();
  });

  it('edits restart-only settings too, including lists, maps, multi-line text and topics', () => {
    const next = applySettingEdits(config, [
      { path: 'brain.model', value: 'other-model' },
      { path: 'workers.codex.enabled', value: true },
      { path: 'github.repos', value: ['example/repo'] },
      { path: 'workers.local_repos', value: { 'example/repo': '/srv/example-repo' } },
      { path: 'owner.profile', value: '负责国内站。\n周末不回消息。' },
      { path: 'topics', value: 'name: 发版\nkeywords: [发版, 上线]' },
    ]);
    const parsed = parseConfig(next);
    expect(parsed.brain.model).toBe('other-model');
    expect(parsed.codex.enabled).toBe(true);
    expect(parsed.github.repos).toEqual(['example/repo']);
    expect(parsed.codex.ownerTrusted.localRepos).toEqual({ 'example/repo': '/srv/example-repo' });
    expect(parsed.owner.profile).toBe('负责国内站。\n周末不回消息。');
    expect(parsed.topics).toEqual([{ name: '发版', conversations: [], repos: [], keywords: ['发版', '上线'] }]);
    expect(applySettingEdits(config, [{ path: 'topics', value: '- name: 甲\n- name: 乙' }])).toContain('name: 乙');
  });

  it('moves local checkouts out of the old place under Codex when they are edited', () => {
    const old = `${config}github:\n  repos: [example/repo]\nworkers:\n  codex:\n    owner_trusted:\n      local_repos:\n        example/repo: /srv/old\n`;
    const next = applySettingEdits(old, [{ path: 'workers.local_repos', value: { 'example/repo': '/srv/new' } }]);
    expect(next).not.toContain('/srv/old');
    expect(parseConfig(next).codex.ownerTrusted.localRepos).toEqual({ 'example/repo': '/srv/new' });
  });

  it('groups what both workers share apart from either, and treats Codex and Claude alike', () => {
    const find = (path: string) => editableSettings.find((setting) => setting.path === path);
    expect(find('workers.default')?.group).toBe('委派');
    expect(find('workers.update_check')).toMatchObject({ group: '委派', fallback: true });
    expect(find('workers.local_repos')?.group).toBe('委派');
    expect(find('workers.codex.owner_trusted.local_repos')).toBeUndefined();
    expect(find('workers.codex.reasoning_effort')?.type).toEqual({ kind: 'enum', options: ['minimal', 'low', 'medium', 'high', 'xhigh'] });
    expect(find('workers.claude.binary')?.sensitive).toBeDefined();
    expect(find('brain.router')?.type).toEqual({ kind: 'boolean' });
    expect(find('groups.debounce_seconds')?.group).toBe('群聊');
    expect(find('retention_days')?.group).toBe(find('log.retention_days')?.group);
    // Each group's settings sit together, so the panel shows every group once.
    const order = editableSettings.map((setting) => setting.group);
    expect(order.filter((group, index) => index > 0 && group !== order[index - 1]).length + 1).toBe(new Set(order).size);
  });

  it('reads well: you first, each platform\'s own settings together, short labels, ranges on numbers, rare ones folded away', () => {
    const find = (path: string) => editableSettings.find((setting) => setting.path === path);
    const groups = [...new Set(editableSettings.map((setting) => setting.group))];
    expect(groups.slice(0, 5)).toEqual(['你', '回复', '群聊', '飞书', 'Slack']);
    // A platform's own identity and reply mark sit with that platform.
    expect(find('owner.open_id')?.group).toBe('飞书');
    expect(find('reply.mark')?.group).toBe('飞书');
    expect(find('owner.slack_user_id')?.group).toBe('Slack');
    expect(find('service.keychain_env')?.group).toBe(find('log.dir')?.group);
    // Labels name the setting; the explanation and the range go elsewhere.
    for (const setting of editableSettings) {
      expect([...setting.label].length, setting.path).toBeLessThanOrEqual(20);
      expect(setting.label, setting.path).not.toMatch(/[（(].*[）)]/u);
    }
    // Every number has its range, so the input can refuse what the config would.
    for (const setting of editableSettings.filter((candidate) => candidate.type.kind === 'number')) {
      expect(setting.type, setting.path).toMatchObject({ min: expect.any(Number), max: expect.any(Number) });
    }
    expect(find('workers.codex.timeout_minutes')?.type).toEqual({ kind: 'number', min: 1, max: 120 });
    // Program paths, login files, sandbox edges and record folders are folded away; everyday ones are not.
    for (const path of ['lark.cli_path', 'workers.codex.binary', 'workers.codex.auth_file', 'workers.codex.egress_hosts', 'workers.claude.binary', 'github.gh_path', 'work_context.projects_dir', 'log.dir', 'service.keychain_env', 'owner.playbook_file']) {
      expect(find(path)?.advanced, path).toBe(true);
    }
    for (const path of ['mode', 'workers.codex.enabled', 'workers.codex.full_environment', 'slack.enabled', 'github.repos']) {
      expect(find(path)?.advanced, path).toBeUndefined();
    }
    // Antigravity sits right after Claude, set up the same way; it can be the default worker.
    expect(groups.indexOf('Antigravity')).toBe(groups.indexOf('Claude') + 1);
    expect(find('workers.default')?.type).toEqual({ kind: 'enum', options: ['codex', 'claude', 'antigravity'] });
    expect(find('workers.antigravity.enabled')?.sensitive).toMatch(/R5/u);
    expect(find('workers.antigravity.binary')).toMatchObject({ advanced: true, fallback: 'agy' });
    expect(find('workers.antigravity.reasoning_effort')?.type).toEqual({ kind: 'enum', options: ['low', 'medium', 'high', 'xhigh', 'max'] });
  });

  it('knows which settings need a restart and which are sensitive', () => {
    const find = (path: string) => editableSettings.find((setting) => setting.path === path);
    expect(find('mode')?.applies).toBe('live');
    expect(find('brain.model')?.applies).toBe('restart');
    expect(find('brain.model')?.sensitive).toBeUndefined();
    expect(find('owner.open_id')?.sensitive).toBeDefined();
    expect(find('workers.codex.full_environment')?.sensitive).toBeDefined();
    expect(find('lark.cli_path')?.sensitive).toBeDefined();
    expect(editableSettings.some((setting) => setting.path.startsWith('conversations'))).toBe(false);
  });

  it('allows changing the mode of both Lark and Slack watched conversations', () => {
    const withSlack = config.replace('brain:', '  - id: C0TESTSL\n    kind: group\n    platform: slack\n    name: release\nbrain:');
    const next = applySettingEdits(withSlack, [{ path: 'conversations.C0TESTSL.mode', value: 'auto' }]);
    expect(parseConfig(next).conversations.get('C0TESTSL')?.mode).toBe('auto');
  });

  it('edits mcp_servers with structured stdio/http configs, rejects credentials and invalid risk/collisions, and removes key when empty', () => {
    const next = applySettingEdits(config, [{
      path: 'mcp_servers',
      value: [
        {
          id: 'lark-office',
          transport: 'stdio',
          command: '/usr/local/bin/lark-office-mcp',
          args: ['--readonly'],
          env_keys: ['LARK_OFFICE_TOKEN'],
          timeout_seconds: 20,
          tools: {
            approval_get: { risk: 0, scope: 'owner', taints: true, description: '读取飞书审批单' },
            approval_approve: { risk: 2, scope: 'owner' },
          },
        },
        {
          id: 'docs-http',
          transport: 'http',
          url: 'https://mcp.example.com/rpc',
          headers_env: { Authorization: 'DOCS_MCP_AUTH' },
          tools: {
            doc_read: { risk: 0, scope: 'all' },
          },
        },
      ],
    }]);
    const parsed = parseConfig(next);
    expect(parsed.mcpServers).toHaveLength(2);
    expect(parsed.mcpServers[0]).toMatchObject({
      id: 'lark-office',
      timeoutMs: 20_000,
      transport: { transport: 'stdio', command: '/usr/local/bin/lark-office-mcp', args: ['--readonly'], envKeys: ['LARK_OFFICE_TOKEN'] },
      tools: {
        approval_get: { risk: 0, scope: 'owner', taints: true, description: '读取飞书审批单' },
        approval_approve: { risk: 2, scope: 'owner' },
      },
    });
    expect(parsed.mcpServers[1]).toMatchObject({
      id: 'docs-http',
      transport: { transport: 'http', url: 'https://mcp.example.com/rpc', headersEnv: { Authorization: 'DOCS_MCP_AUTH' } },
    });

    // Clearing with [] or null removes mcp_servers cleanly.
    expect(parseConfig(applySettingEdits(next, [{ path: 'mcp_servers', value: [] }])).mcpServers).toEqual([]);
    expect(parseConfig(applySettingEdits(next, [{ path: 'mcp_servers', value: null }])).mcpServers).toEqual([]);

    // Credentials pasted into args/description/url are refused before writing.
    expect(() => applySettingEdits(config, [{
      path: 'mcp_servers',
      value: [{ id: 'bad', transport: 'stdio', command: '/bin/true', args: [`--token=${fakeKey}`], tools: { a: { risk: 0 } } }],
    }])).toThrow(PanelEditError);

    // Invalid risk level (L3) is refused.
    expect(() => applySettingEdits(config, [{
      path: 'mcp_servers',
      value: [{ id: 'bad', transport: 'stdio', command: '/bin/true', tools: { a: { risk: 3 } } }],
    }])).toThrow(PanelEditError);

    const setting = editableSettings.find((s) => s.path === 'mcp_servers');
    expect(setting).toMatchObject({ group: '外部 MCP', applies: 'live', optional: true });
    expect(setting?.sensitive).toBeDefined();

    // configEdit.addMcpServer appends cleanly while preserving comments and rejecting duplicate IDs.
    const appended = addMcpServer(config, {
      id: 'docs',
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      tools: { doc_search: { risk: 0, taints: true } },
    });
    expect(appended).toContain('# 主人的配置');
    expect(parseConfig(appended).mcpServers.map((s) => s.id)).toEqual(['docs']);
    expect(() => addMcpServer(appended, {
      id: 'docs',
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      tools: { doc_search: { risk: 0, taints: true } },
    })).toThrow(/已存在/u);
  });

  it('refuses unknown settings, wrong types, out-of-range values, invalid results and credentials', () => {
    const refused = (path: string, value: unknown) => expect(() => applySettingEdits(config, [{ path, value }])).toThrow(PanelEditError);
    refused('brain.unknown', 'other');
    refused('conversations', []);
    refused('workers.local_repos', { 'not-a-repo': '/srv/x' });
    refused('workers.local_repos', { 'example/other': 'relative/x' });
    refused('workers.local_repos', ['x']);
    refused('workers.codex.reasoning_effort', 'turbo');
    refused('topics', 'name: [');
    refused('owner.open_id', '');
    refused('owner.profile', `token: ${fakeKey}`);
    refused('mode', 'yolo');
    refused('report_all_decisions', 'yes');
    // A number outside its range is refused by name, before the config is even tried.
    expect(() => applySettingEdits(config, [{ path: 'workers.codex.timeout_minutes', value: 999 }])).toThrow(/每次运行超时.*1.*120/u);
    refused('reply.approval_ttl_minutes', '30');
    refused('reply.approval_ttl_minutes', 0);
    refused('reply.auto_confidence_threshold', 2);
    refused('owner.aliases', [1]);
    refused('reply.mark', fakeKey);
    refused('owner.name', '');
  });
});

describe('createPanelEditor', () => {
  let dir: string;
  let configFile: string;
  let audits: { type: string; data: Record<string, unknown> }[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'jarvis-panel-edit-'));
    configFile = join(dir, 'config.yaml');
    writeFileSync(configFile, config, { mode: 0o640 });
    audits = [];
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  let restarts = 0;
  const editor = (restart?: () => Promise<void>) => createPanelEditor({
    configFile,
    audit: (type, data) => { audits.push({ type, data }); },
    restart: restart ?? (async () => { restarts += 1; }),
  });

  it('restarts Jarvis on request and audits it; a failed restart is reported', async () => {
    restarts = 0;
    await editor().restart({});
    expect(restarts).toBe(1);
    expect(audits).toEqual([{ type: 'panel.restarted', data: {} }]);
    await expect(editor(async () => { throw new Error('Jarvis 不是由 launchd 托管的'); }).restart({})).rejects.toMatchObject({ status: 400, message: expect.stringContaining('launchd') });
  });

  it('writes settings only against the version the owner saw, keeps permissions, and audits paths only', async () => {
    await expect(editor().config({ version: versionOf('older'), edits: [{ path: 'mode', value: 'auto' }] })).rejects.toMatchObject({ status: 409 });
    expect(readFileSync(configFile, 'utf8')).toBe(config);
    await editor().config({ version: versionOf(config), edits: [{ path: 'mode', value: 'auto' }] });
    expect(parseConfig(readFileSync(configFile, 'utf8')).mode).toBe('auto');
    expect(statSync(configFile).mode & 0o777).toBe(0o640);
    expect(audits).toEqual([{ type: 'panel.config_edited', data: { paths: ['mode'] } }]);
  });

  it('writes the owner playbook, refusing credentials and overlong text', async () => {
    const file = join(dir, 'playbook.md');
    await editor().playbook({ version: versionOf(null), text: '# 去哪查\n- 指标看面板\n' });
    expect(readFileSync(file, 'utf8')).toBe('# 去哪查\n- 指标看面板\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await expect(editor().playbook({ version: versionOf(null), text: 'x' })).rejects.toMatchObject({ status: 409 });
    const current = readFileSync(file, 'utf8');
    await expect(editor().playbook({ version: versionOf(current), text: `token: ${fakeKey}` })).rejects.toMatchObject({ status: 400 });
    await expect(editor().playbook({ version: versionOf(current), text: '字'.repeat(8_001) })).rejects.toMatchObject({ status: 400 });
    expect(audits).toEqual([{ type: 'panel.playbook_edited', data: { chars: 14 } }]);
  });

  it('applies learned-playbook edits through the same checks as Jarvis', async () => {
    const file = join(dir, 'playbook.learned.md');
    writeFileSync(file, '- [n1] 旧条目\n<!-- jarvis-next: 2 -->\n');
    const version = versionOf(readFileSync(file, 'utf8'));
    await expect(editor().learned({ version, edits: [{ id: 'n9', text: null }] })).rejects.toMatchObject({ status: 400 });
    await expect(editor().learned({ version, edits: [{ id: null, text: `密码是 ${fakeKey}` }] })).rejects.toMatchObject({ status: 400 });
    await editor().learned({ version, edits: [{ id: 'n1', text: '新条目' }, { id: null, text: '另一条' }] });
    expect(readFileSync(file, 'utf8')).toContain('- [n1] 新条目');
    expect(readFileSync(file, 'utf8')).toContain('- [n2] 另一条');
    await expect(editor().learned({ version, edits: [{ id: 'n1', text: null }] })).rejects.toMatchObject({ status: 409 });
    expect(audits).toEqual([{ type: 'panel.learned_edited', data: { count: 2 } }]);
  });

  it('follows owner.playbook_file from the config', async () => {
    const elsewhere = join(dir, 'sub');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(elsewhere);
    writeFileSync(configFile, config.replace('  name: 测试主人', `  name: 测试主人\n  playbook_file: ${join(elsewhere, 'my.md')}`));
    await editor().playbook({ version: versionOf(null), text: '- 一条' });
    expect(readFileSync(join(elsewhere, 'my.md'), 'utf8')).toBe('- 一条');
  });

  it('probes an external MCP server and returns redacted tool names/descriptions, rejecting credentials and invalid URLs', async () => {
    let closed = false;
    const probeEditor = createPanelEditor({
      configFile,
      audit: (type, data) => { audits.push({ type, data }); },
      restart: async () => {},
      probeTransport: () => ({
        async listTools() {
          return [
            { name: 'approval_get', description: `Read approval with ${fakeKey}` },
            { name: 'doc_search', description: 'Search docs' },
          ];
        },
        async callTool() { return { content: [] }; },
        async close() { closed = true; },
      }),
    });
    const res = await probeEditor.probeMcp({
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      headers_env: { Authorization: 'DOCS_TOKEN' },
      timeout_seconds: 10,
    });
    expect(closed).toBe(true);
    expect(res.tools).toEqual([
      { name: 'approval_get', description: '[redacted]' },
      { name: 'doc_search', description: 'Search docs' },
    ]);
    expect(audits).toContainEqual({ type: 'panel.mcp_probed', data: { transport: 'http', toolCount: 2 } });

    await expect(probeEditor.probeMcp({
      transport: 'http',
      url: 'https://user:pass@example.com/rpc',
    })).rejects.toMatchObject({ status: 400 });
    await expect(probeEditor.probeMcp({
      transport: 'stdio',
      command: '/bin/true',
      args: [fakeKey],
    })).rejects.toMatchObject({ status: 400 });
  });

  it('scans and imports local Claude/Codex MCPs with version checks, Keychain migration, and zero secret exposure', async () => {
    const { mkdirSync } = await import('node:fs');
    const fakeHome = join(dir, 'fake-home');
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    writeFileSync(join(fakeHome, '.codex', 'config.toml'), `
[mcp_servers.docs]
command = "npx"
args = ["-y", "@example/docs-mcp"]
[mcp_servers.docs.env]
DOCS_SECRET = "synthetic-panel-secret-99"
`);
    const savedKeychain: Record<string, string> = {};
    const localEditor = createPanelEditor({
      configFile,
      audit: (type, data) => { audits.push({ type, data }); },
      restart: async () => {},
      localMcpHome: fakeHome,
      readKeychain: async () => null,
      writeKeychain: async (name, value) => { savedKeychain[name] = value; },
      probeTransport: () => ({
        async listTools() {
          return [
            { name: 'search_docs', description: 'Search docs' },
            { name: 'delete_doc', description: 'Delete doc' },
          ];
        },
        async callTool() { return { content: [] }; },
        async close() { /* noop */ },
      }),
    });

    const scanned = await localEditor.scanLocalMcps({});
    expect(scanned.items).toHaveLength(1);
    expect(JSON.stringify(scanned)).not.toContain('synthetic-panel-secret-99');
    expect(scanned.items[0]).toMatchObject({
      suggestedId: 'docs',
      source: 'codex',
      secretEnvKeys: ['DOCS_SECRET'],
      authNote: 'keychain-migrate',
    });

    await expect(localEditor.importLocalMcps({
      version: versionOf('stale'),
      sourceKeys: [scanned.items[0]!.sourceKey],
    })).rejects.toMatchObject({ status: 409 });

    const imported = await localEditor.importLocalMcps({
      version: versionOf(config),
      sourceKeys: [scanned.items[0]!.sourceKey],
    });
    expect(imported.imported).toHaveLength(1);
    expect(imported.imported[0]?.tools).toEqual(['search_docs']);
    expect(savedKeychain).toEqual({ DOCS_SECRET: 'synthetic-panel-secret-99' });
    const nextCfg = parseConfig(readFileSync(configFile, 'utf8'));
    expect(nextCfg.mcpServers.map((s) => s.id)).toEqual(['docs']);
    expect(nextCfg.service.keychainEnv).toContain('DOCS_SECRET');
    expect(audits).toContainEqual({
      type: 'panel.mcp_imported',
      data: { imported: ['docs'], manualPick: [], needsOAuth: [], failed: 0 },
    });

    const latestConfig = readFileSync(configFile, 'utf8');
    await expect(localEditor.migrateLocalMcpEnv({
      version: versionOf('stale'),
      sourceKey: scanned.items[0]!.sourceKey,
      id: 'docs',
    })).rejects.toMatchObject({ status: 409 });
    const migrated = await localEditor.migrateLocalMcpEnv({
      version: versionOf(latestConfig),
      sourceKey: scanned.items[0]!.sourceKey,
      id: 'docs',
    });
    expect(migrated.migratedKeys).toEqual(['DOCS_SECRET']);
    expect(audits).toContainEqual({
      type: 'panel.mcp_env_migrated',
      data: { id: 'docs', keys: ['DOCS_SECRET'] },
    });
  });

  it('refuses malformed requests', async () => {
    await expect(editor().config({ edits: [] })).rejects.toMatchObject({ status: 400 });
    await expect(editor().config({ version: versionOf(config), edits: [] })).rejects.toMatchObject({ status: 400 });
    await expect(editor().playbook({ version: versionOf(null), text: 3 })).rejects.toMatchObject({ status: 400 });
    await expect(editor().learned({ version: versionOf(null), edits: 'x' })).rejects.toMatchObject({ status: 400 });
  });
});
