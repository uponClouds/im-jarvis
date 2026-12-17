import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExternalMcpServerConfig, McpToolTransport } from '@im-jarvis/hub';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';
import {
  importLocalMcps,
  isLikelyReadOnlyMcpTool,
  migrateLocalMcpEnv,
  parseCodexTomlMcps,
  scanLocalAgentMcps,
  toPublicScannedMcp,
} from './mcpImport.ts';

const bearer = (value: string) => ['Bearer', value].join(' ');

describe('parseCodexTomlMcps', () => {
  it('parses stdio, http, sub-tables, inline tables, quoted keys, comments, and multiline arrays', () => {
    const toml = `
# Top-level setting unrelated to MCP
model = "gpt-5"

[mcp_servers.docs]
command = "npx"
args = [
  "-y",
  "@example/docs-mcp", # inline comment
]
env_vars = ["EXISTING_DOC_KEY"]
env = { DOC_API_KEY = "synthetic-doc-secret" }

[mcp_servers."my-linear"]
url = "https://mcp.linear.app/mcp"
bearer_token_env_var = "LINEAR_TOKEN"
enabled = true

[mcp_servers.internal_api]
url = "https://internal.example.com/mcp"
env_http_headers = { "X-Team" = "TEAM_ID" }

[mcp_servers.internal_api.http_headers]
Authorization = "${bearer('synthetic-internal-token')}"

[mcp_servers.disabled_svc]
command = "/bin/true"
enabled = false
`;
    const found = parseCodexTomlMcps(toml);
    expect(found.map((s) => s.rawName)).toEqual(['docs', 'my-linear', 'internal_api', 'disabled_svc']);

    const docs = found[0]!;
    expect(docs).toMatchObject({
      source: 'codex',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@example/docs-mcp'],
      envRefs: ['EXISTING_DOC_KEY'],
      secretEnv: { DOC_API_KEY: 'synthetic-doc-secret' },
      disabled: false,
    });

    const linear = found[1]!;
    expect(linear).toMatchObject({
      source: 'codex',
      suggestedId: 'my-linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      bearerTokenEnvVar: 'LINEAR_TOKEN',
      disabled: false,
    });

    const internal = found[2]!;
    expect(internal).toMatchObject({
      transport: 'http',
      url: 'https://internal.example.com/mcp',
      headersEnv: { 'X-Team': 'TEAM_ID' },
      secretHeaders: { Authorization: bearer('synthetic-internal-token') },
    });

    expect(found[3]?.disabled).toBe(true);
  });
});

describe('scanLocalAgentMcps & redaction', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'jarvis-mcp-import-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('scans Claude Code, Claude Desktop, and Codex configs without ever exposing secret values in public output', () => {
    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      mcpServers: {
        context7: {
          command: 'npx',
          args: ['-y', '@example/context7'],
          env: {
            CONTEXT7_KEY: 'synthetic-claude-secret-1',
            REF_ONLY: '${EXISTING_VAR}',
          },
        },
        linear: {
          type: 'http',
          url: 'https://mcp.linear.app/mcp',
        },
        legacy_sse: {
          type: 'sse',
          url: 'https://legacy.example.com/sse',
        },
      },
      projects: {
        '/tmp/demo-project': {
          mcpServers: {
            proj_db: {
              command: '/usr/local/bin/db-mcp',
              args: ['--readonly'],
            },
          },
        },
      },
    }));

    mkdirSync(join(home, 'Library', 'Application Support', 'Claude'), { recursive: true });
    writeFileSync(join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), JSON.stringify({
      mcpServers: {
        desktop_http: {
          url: 'https://api.example.com/mcp',
          headers: { Authorization: bearer('synthetic-desktop-secret-2') },
        },
      },
    }));

    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), `
[mcp_servers.codex_tool]
command = "node"
args = ["tool.js"]
[mcp_servers.codex_tool.env]
API_TOKEN = "synthetic-codex-secret-3"
`);

    const scanned = scanLocalAgentMcps({ home });
    expect(scanned.map((s) => s.rawName)).toEqual([
      'context7',
      'linear',
      'legacy_sse',
      'proj_db',
      'desktop_http',
      'codex_tool',
    ]);

    const pub = scanned.map((item) => toPublicScannedMcp(item, new Set(['context7'])));
    const serialized = JSON.stringify(pub);
    expect(serialized).not.toContain('synthetic-claude-secret-1');
    expect(serialized).not.toContain('synthetic-desktop-secret-2');
    expect(serialized).not.toContain('synthetic-codex-secret-3');

    const ctx7 = pub.find((p) => p.rawName === 'context7')!;
    expect(ctx7.alreadyConfigured).toBe(true);
    expect(ctx7.envKeys).toEqual(['EXISTING_VAR']);
    expect(ctx7.secretEnvKeys).toEqual(['CONTEXT7_KEY']);
    expect(ctx7.authNote).toBe('keychain-migrate');

    const linear = pub.find((p) => p.rawName === 'linear')!;
    expect(linear.authNote).toBe('possible-oauth');

    const sse = pub.find((p) => p.rawName === 'legacy_sse')!;
    expect(sse.unsupportedReason).toMatch(/SSE/u);

    const proj = pub.find((p) => p.rawName === 'proj_db')!;
    expect(proj.sourceLabel).toContain('demo-project');
  });
});

describe('importLocalMcps', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'jarvis-mcp-import-apply-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('migrates plaintext secrets to Keychain, probes with them, selects read-only tools, updates config.yaml preserving comments, and flags 401 OAuth servers', async () => {
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const claudeFile = join(home, '.claude.json');
    const claudeOriginal = JSON.stringify({
      mcpServers: {
        docs: {
          command: 'npx',
          args: ['-y', '@example/docs'],
          env: { DOCS_API_KEY: 'synthetic-key-abc' },
        },
        internal: {
          type: 'http',
          url: 'https://internal.example.com/mcp',
          headers: { Authorization: bearer('synthetic-http-token') },
        },
        linear: {
          type: 'http',
          url: 'https://mcp.linear.app/mcp',
        },
      },
    }, null, 2);
    writeFileSync(claudeFile, claudeOriginal);

    const configFile = join(dir, 'config.yaml');
    writeFileSync(configFile, `# 主人配置注释\nowner: { open_id: ou_test_owner, name: 主人 }\nmode: ask\n`);

    const scanned = scanLocalAgentMcps({ home });
    const keychainSaved: Record<string, string> = {};
    const probedEnvs: Record<string, NodeJS.ProcessEnv | undefined> = {};

    const result = await importLocalMcps({
      configFile,
      items: scanned,
      sourceKeys: scanned.map((s) => s.sourceKey),
      writeKeychain: async (name, value) => { keychainSaved[name] = value; },
      probeTransport: (cfg: ExternalMcpServerConfig, sourceEnv?: NodeJS.ProcessEnv): McpToolTransport => {
        probedEnvs[cfg.id] = sourceEnv;
        return {
          async listTools() {
            if (cfg.transport.transport === 'http' && cfg.transport.url.includes('linear')) {
              throw new Error('MCP HTTP 401');
            }
            return [
              { name: 'search_docs', description: 'search' },
              { name: 'get_page', description: 'get' },
              { name: 'delete_page', description: 'delete' },
            ];
          },
          async callTool() { return { content: [] }; },
          async close() { /* noop */ },
        };
      },
    });

    expect(result.imported).toHaveLength(2);
    expect(result.imported[0]).toMatchObject({
      id: 'docs',
      tools: ['search_docs', 'get_page'],
      migratedKeys: ['DOCS_API_KEY'],
    });
    expect(result.imported[1]).toMatchObject({
      id: 'internal',
      tools: ['search_docs', 'get_page'],
      migratedKeys: ['MCP_INTERNAL_AUTHORIZATION'],
    });
    expect(result.needsOAuth).toHaveLength(1);
    expect(result.needsOAuth[0]?.id).toBe('linear');
    expect(result.failed).toEqual([]);

    // Plaintext secrets were migrated to Keychain and passed to probe, NEVER written to config.yaml.
    expect(keychainSaved).toEqual({
      DOCS_API_KEY: 'synthetic-key-abc',
      MCP_INTERNAL_AUTHORIZATION: bearer('synthetic-http-token'),
    });
    expect(probedEnvs.docs?.DOCS_API_KEY).toBe('synthetic-key-abc');
    expect(probedEnvs.internal?.MCP_INTERNAL_AUTHORIZATION).toBe(bearer('synthetic-http-token'));

    const updatedYaml = readFileSync(configFile, 'utf8');
    expect(updatedYaml).toContain('# 主人配置注释');
    expect(updatedYaml).not.toContain('synthetic-key-abc');
    expect(updatedYaml).not.toContain('synthetic-http-token');

    const parsed = parseConfig(updatedYaml);
    expect(parsed.service.keychainEnv).toEqual(expect.arrayContaining(['DEEPSEEK_API_KEY', 'DOCS_API_KEY', 'MCP_INTERNAL_AUTHORIZATION']));
    expect(parsed.mcpServers).toHaveLength(2);
    expect(parsed.mcpServers[0]).toMatchObject({
      id: 'docs',
      transport: { transport: 'stdio', command: 'npx', args: ['-y', '@example/docs'], envKeys: ['DOCS_API_KEY'] },
    });
    expect(parsed.mcpServers[1]).toMatchObject({
      id: 'internal',
      transport: { transport: 'http', url: 'https://internal.example.com/mcp', headersEnv: { Authorization: 'MCP_INTERNAL_AUTHORIZATION' } },
    });
    expect(Object.keys(parsed.mcpServers[0]!.tools)).toEqual(['search_docs', 'get_page']);

    // Source Claude file is untouched.
    expect(readFileSync(claudeFile, 'utf8')).toBe(claudeOriginal);
  });

  it('classifies read-only vs write tool names accurately', () => {
    expect(isLikelyReadOnlyMcpTool('list_issues')).toBe(true);
    expect(isLikelyReadOnlyMcpTool('get_page')).toBe(true);
    expect(isLikelyReadOnlyMcpTool('search_docs')).toBe(true);
    expect(isLikelyReadOnlyMcpTool('create_issue')).toBe(false);
    expect(isLikelyReadOnlyMcpTool('delete_page')).toBe(false);
  });

  it('refuses servers whose command args embed plaintext credentials', async () => {
    const home = join(dir, 'home-cred');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      mcpServers: {
        leaky: {
          command: 'npx',
          args: ['-y', '@example/svc', '--token', ['sk', '1234567890abcdefghijklmnop'].join('-')],
        },
      },
    }));
    const configFile = join(dir, 'config-cred.yaml');
    writeFileSync(configFile, 'owner: { open_id: ou_test_owner, name: 主人 }\nmode: ask\n');
    const scanned = scanLocalAgentMcps({ home });
    const result = await importLocalMcps({
      configFile,
      items: scanned,
      sourceKeys: scanned.map((s) => s.sourceKey),
      readKeychain: async () => null,
      writeKeychain: async () => undefined,
      probeTransport: () => { throw new Error('should not probe credential-leaking server'); },
    });
    expect(result.imported).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.reason).toMatch(/明文密钥/u);
  });

  it('scans Claude Code plugins (expanding CLAUDE_PLUGIN_ROOT), Cursor, and Antigravity MCP configs', () => {
    const home = join(dir, 'home-extra');
    const pluginDir = join(home, '.claude', 'plugins', 'cache', 'demo-plugin');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: {
        'demo-plugin@market': [{ installPath: pluginDir, scope: 'user' }],
        'disabled-plugin@market': [{ installPath: join(home, '.claude', 'plugins', 'cache', 'disabled-plugin'), scope: 'user' }],
      },
    }));
    writeFileSync(join(pluginDir, '.mcp.json'), JSON.stringify({
      plugin_tool: {
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/dist/server.js'],
        env: { PLUGIN_TOKEN: 'synthetic-plugin-secret' },
      },
    }));
    const disabledPluginDir = join(home, '.claude', 'plugins', 'cache', 'disabled-plugin');
    mkdirSync(disabledPluginDir, { recursive: true });
    writeFileSync(join(disabledPluginDir, '.mcp.json'), JSON.stringify({
      mcpServers: {
        off_tool: { command: '/bin/true' },
      },
    }));
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
      enabledPlugins: { 'disabled-plugin@market': false },
    }));

    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        cursor_docs: { command: 'npx', args: ['-y', '@example/cursor-docs'] },
      },
    }));

    mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity', 'mcp_config.json'), JSON.stringify({
      mcpServers: {
        agy_remote: { serverUrl: 'https://mcp.example.com/agy' },
      },
    }));

    const scanned = scanLocalAgentMcps({ home });
    expect(scanned.map((s) => `${s.source}:${s.rawName}`)).toEqual([
      'claude-plugin:plugin_tool',
      'claude-plugin:off_tool',
      'cursor:cursor_docs',
      'antigravity:agy_remote',
    ]);
    expect(scanned[0]?.args).toEqual([`${pluginDir}/dist/server.js`]);
    expect(scanned[1]?.disabled).toBe(true);
    expect(scanned[3]).toMatchObject({ transport: 'http', url: 'https://mcp.example.com/agy' });
    expect(JSON.stringify(scanned.map((s) => toPublicScannedMcp(s, new Set())))).not.toContain('synthetic-plugin-secret');
  });

  it('returns write-only MCPs in manualPick without touching Keychain, and migrates env only on explicit migrateLocalMcpEnv', async () => {
    const home = join(dir, 'home-manual');
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), `
[mcp_servers.repl_svc]
command = "/usr/local/bin/repl"
[mcp_servers.repl_svc.env]
REPL_MODE = "interactive"
`);
    const configFile = join(dir, 'config-manual.yaml');
    writeFileSync(configFile, '# 注释保留\nowner: { open_id: ou_test_owner, name: 主人 }\nmode: ask\n');
    const scanned = scanLocalAgentMcps({ home });
    const keychainSaved: Record<string, string> = {};

    const result = await importLocalMcps({
      configFile,
      items: scanned,
      sourceKeys: scanned.map((s) => s.sourceKey),
      readKeychain: async () => null,
      writeKeychain: async (name, value) => { keychainSaved[name] = value; },
      probeTransport: () => ({
        async listTools() {
          return [
            { name: 'eval_js', description: 'Run JS snippet' },
            { name: 'reset_session', description: 'Reset REPL' },
          ];
        },
        async callTool() { return { content: [] }; },
        async close() { /* noop */ },
      }),
    });

    expect(result.imported).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.manualPick).toHaveLength(1);
    expect(result.manualPick[0]).toMatchObject({
      id: 'repl_svc',
      hasSecretsToMigrate: true,
      draftServer: {
        id: 'repl_svc',
        transport: 'stdio',
        command: '/usr/local/bin/repl',
        env_keys: ['REPL_MODE'],
        tools: {},
      },
      discoveredTools: [
        { name: 'eval_js', description: 'Run JS snippet' },
        { name: 'reset_session', description: 'Reset REPL' },
      ],
    });
    // Nothing written to Keychain or config.yaml until owner explicitly chooses to load it.
    expect(keychainSaved).toEqual({});
    expect(parseConfig(readFileSync(configFile, 'utf8')).service.keychainEnv).not.toContain('REPL_MODE');

    const migrated = await migrateLocalMcpEnv({
      configFile,
      item: scanned[0]!,
      id: 'repl_svc',
      writeKeychain: async (name, value) => { keychainSaved[name] = value; },
    });
    expect(migrated.migratedKeys).toEqual(['REPL_MODE']);
    expect(keychainSaved).toEqual({ REPL_MODE: 'interactive' });
    const updated = readFileSync(configFile, 'utf8');
    expect(updated).toContain('# 注释保留');
    expect(parseConfig(updated).service.keychainEnv).toContain('REPL_MODE');
  });
});
