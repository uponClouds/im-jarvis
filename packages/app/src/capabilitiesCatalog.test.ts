import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeSecrets } from '@im-jarvis/kernel/testing';
import { discoverWorkerCapabilities } from './capabilitiesCatalog.ts';

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-cap-cat-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('discoverWorkerCapabilities', () => {
  it('returns empty catalog when no full-environment workers are enabled', () => {
    const home = tempHome();
    mkdirSync(join(home, '.claude', 'skills', 'release-tool'), { recursive: true });
    writeFileSync(join(home, '.claude', 'skills', 'release-tool', 'SKILL.md'), '---\nname: release-tool\ndescription: Ship releases\n---\nbody\n');
    const catalog = discoverWorkerCapabilities({ home, claudeEnabled: false, codexFullEnv: false, antigravityEnabled: false });
    expect(catalog).toEqual({ skills: [], mcpServers: [] });
  });

  it('discovers skill frontmatter and MCP server names ONLY without leaking env values or secrets (Rule 3)', () => {
    const home = tempHome();
    mkdirSync(join(home, '.claude', 'skills', 'team-release'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'skills', 'team-release', 'SKILL.md'),
      `---\nname: team-release\ndescription: "Run company release pipeline with token ${fakeSecrets.openAiKey}"\n---\nfull prompt body\n`,
    );
    mkdirSync(join(home, '.codex', 'skills', 'db-inspect'), { recursive: true });
    writeFileSync(
      join(home, '.codex', 'skills', 'db-inspect', 'SKILL.md'),
      '---\nname: db-inspect\ndescription: Inspect read-only staging metrics\n---\n',
    );
    // Claude settings.json with MCP server secrets that MUST NEVER appear in output
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({
        mcpServers: {
          'lark-approval': { command: 'node', env: { SECRET: fakeSecrets.openAiKey } },
          'jira-read': { url: 'https://example.com', headers: { Authorization: `Bearer ${fakeSecrets.openAiKey}` } },
        },
      }),
    );
    // Codex config.toml with MCP server header + secret value
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      `[mcp_servers.sentry]\ncommand = "sentry-mcp"\n[mcp_servers.sentry.env]\nAPI_KEY = "${fakeSecrets.openAiKey}"\n`,
    );

    const catalog = discoverWorkerCapabilities({ home, claudeEnabled: true, codexFullEnv: true, antigravityEnabled: false });
    expect(catalog.skills.map((s) => s.name)).toEqual(['team-release', 'db-inspect']);
    expect(catalog.skills[0]?.description).not.toContain(fakeSecrets.openAiKey);
    expect(catalog.mcpServers).toEqual([
      { name: 'lark-approval', worker: 'claude' },
      { name: 'jira-read', worker: 'claude' },
      { name: 'sentry', worker: 'codex' },
    ]);
    expect(JSON.stringify(catalog)).not.toContain(fakeSecrets.openAiKey);
  });
});
