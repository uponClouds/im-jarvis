import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeSecrets } from '@im-jarvis/kernel/testing';
import { cachedWorkerCapabilities, discoverWorkerCapabilities, parseSkillFrontmatter } from './capabilitiesCatalog.ts';

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-cap-catalog-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('discoverWorkerCapabilities', () => {
  it('discovers skill names and descriptions (including multiline YAML) while NEVER reading credential-bearing config files (Rule 3)', () => {
    const home = tempHome();

    // Skill with multiline folded description + redacted secret pattern
    mkdirSync(join(home, '.claude', 'skills', 'release-check'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'skills', 'release-check', 'SKILL.md'),
      `---\nname: release-check\ndescription: >\n  Run company release checklist\n  with ${fakeSecrets.openAiKey}\n---\n# body\n`,
    );

    // Skill with literal block scalar `|-`
    mkdirSync(join(home, '.codex', 'skills', 'db-inspect'), { recursive: true });
    writeFileSync(
      join(home, '.codex', 'skills', 'db-inspect', 'SKILL.md'),
      `---\nname: db-inspect\ndescription: |-\n  Inspect read-only database\n  metrics and slow queries\n---\n`,
    );

    // Even if credential-bearing files exist under home, discoverWorkerCapabilities must NEVER read them.
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ primaryApiKey: fakeSecrets.openAiKey, mcpServers: { secret_server: { env: { TOKEN: fakeSecrets.openAiKey } } } }),
    );
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      `[mcp_servers.codex_secret_mcp]\ncommand = "node"\n[mcp_servers.codex_secret_mcp.env]\nTOKEN = "${fakeSecrets.openAiKey}"\n`,
    );

    const catalog = discoverWorkerCapabilities({
      home,
      claudeEnabled: true,
      codexFullEnv: true,
      antigravityEnabled: false,
      configuredMcpServers: [{ name: 'lark-office', worker: 'hub' }],
    });

    expect(catalog.skills).toHaveLength(2);
    const release = catalog.skills.find((s) => s.name === 'release-check');
    expect(release?.source).toBe('claude');
    expect(release?.description).toBe('[redacted]');
    expect(release?.description).not.toContain(fakeSecrets.openAiKey);

    const db = catalog.skills.find((s) => s.name === 'db-inspect');
    expect(db?.source).toBe('codex');
    expect(db?.description).toBe('Inspect read-only database metrics and slow queries');

    // Only explicit safe configured MCP names appear; nothing from .claude.json or .codex/config.toml.
    expect(catalog.mcpServers).toEqual([{ name: 'lark-office', worker: 'hub' }]);
  });

  it('parses single-line, quoted, and multiline block frontmatter cleanly', () => {
    expect(parseSkillFrontmatter('---\nname: "my-skill"\ndescription: \'Single line\'\n---\n')).toEqual({
      name: 'my-skill',
      description: 'Single line',
    });
    expect(parseSkillFrontmatter('---\nname: block\ndescription: |\n  Line one\n  Line two\n---\n')).toEqual({
      name: 'block',
      description: 'Line one Line two',
    });
  });

  it('respects worker enablement flags and TTL cache', () => {
    const home = tempHome();
    mkdirSync(join(home, '.claude', 'skills', 'only-claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'skills', 'only-claude', 'SKILL.md'), '---\nname: only-claude\ndescription: Claude only\n---\n');

    let now = 1_000;
    const read = cachedWorkerCapabilities(
      { home, claudeEnabled: false, codexFullEnv: false, antigravityEnabled: false },
      60_000,
      () => now,
    );
    expect(read()).toEqual({ skills: [], mcpServers: [] });

    mkdirSync(join(home, '.agents', 'skills', 'shared'), { recursive: true });
    writeFileSync(join(home, '.agents', 'skills', 'shared', 'SKILL.md'), '---\nname: shared\ndescription: Shared skill\n---\n');
    const readEnabled = cachedWorkerCapabilities(
      { home, claudeEnabled: false, codexFullEnv: false, antigravityEnabled: true },
      60_000,
      () => now,
    );
    expect(readEnabled().skills.map((s) => s.name)).toEqual(['shared']);

    mkdirSync(join(home, '.agents', 'skills', 'later'), { recursive: true });
    writeFileSync(join(home, '.agents', 'skills', 'later', 'SKILL.md'), '---\nname: later\ndescription: Added later\n---\n');
    expect(readEnabled().skills.map((s) => s.name)).toEqual(['shared']);
    now += 61_000;
    expect(readEnabled().skills.map((s) => s.name)).toEqual(['later', 'shared']);
  });
});
