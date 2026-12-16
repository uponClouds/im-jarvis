import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '@im-jarvis/kernel';
import type { WorkerCapabilityCatalog } from '@im-jarvis/kernel';

/**
 * Safe, credential-free discovery of local Worker Skills (Route 3).
 *
 * Strictly complies with AGENTS.md Rule 3: NEVER opens or reads credential-bearing
 * config files (`~/.claude.json`, `~/.codex/config.toml`, auth files, `.env`, etc.).
 * Reads ONLY `SKILL.md` frontmatter (`name` and `description`) from skill directories
 * and runs every extracted string through `redact()`.
 */

const maxSkills = 40;
const maxMcpServers = 40;
const maxDescChars = 140;
const maxSkillFileBytes = 64 * 1024;

function clip(value: string, max: number): string {
  const clean = String(redact(value)).replace(/\s+/gu, ' ').trim();
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : clean;
}

/** Extracts `name` and `description` from YAML frontmatter (supports single-line, quoted, and `|`/`>` block scalars). */
export function parseSkillFrontmatter(markdown: string): { name?: string; description?: string } {
  const normalized = markdown.replace(/\r\n/gu, '\n');
  if (!normalized.startsWith('---\n')) return {};
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return {};
  const lines = normalized.slice(4, end).split('\n');
  const out: { name?: string; description?: string } = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const match = /^(name|description)\s*:\s*(.*)$/u.exec(line);
    if (match === null) continue;
    const key = match[1] as 'name' | 'description';
    const rawVal = (match[2] ?? '').trim();
    if (/^[|>][+-]?$/u.test(rawVal)) {
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j] ?? '';
        if (next.trim() === '') {
          blockLines.push('');
          j += 1;
        } else if (/^[ \t]+/u.test(next)) {
          blockLines.push(next.trim());
          j += 1;
        } else {
          break;
        }
      }
      i = j - 1;
      const joined = blockLines.filter((l) => l.length > 0).join(' ').trim();
      if (joined.length > 0) out[key] = joined;
      continue;
    }
    const stripped = rawVal.replace(/^['"]|['"]$/gu, '').trim();
    if (stripped.length > 0) out[key] = stripped;
  }
  return out;
}

function scanSkillsDir(dir: string, source: string, out: WorkerCapabilityCatalog['skills'], seen: Set<string>): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries.sort()) {
    if (out.length >= maxSkills) return;
    if (entry.startsWith('.')) continue;
    const skillMd = join(dir, entry, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    try {
      const raw = readFileSync(skillMd, 'utf8').slice(0, maxSkillFileBytes);
      const fm = parseSkillFrontmatter(raw);
      const name = clip(fm.name ?? entry, 64);
      const description = clip(fm.description ?? '', maxDescChars);
      const key = name.toLowerCase();
      if (name === '' || seen.has(key)) continue;
      seen.add(key);
      out.push({ name, description: description || '（无描述）', source });
    } catch {
      // Ignore unreadable individual skill files.
    }
  }
}

export interface DiscoverWorkerCapabilitiesOptions {
  home: string;
  claudeEnabled: boolean;
  codexFullEnv: boolean;
  antigravityEnabled: boolean;
  /** Optional safe, credential-free MCP server names already declared in Jarvis config. */
  configuredMcpServers?: readonly { name: string; worker: string }[];
}

export function discoverWorkerCapabilities(options: DiscoverWorkerCapabilitiesOptions): WorkerCapabilityCatalog {
  const skills: WorkerCapabilityCatalog['skills'] = [];
  const seenSkills = new Set<string>();
  const mcpServers: WorkerCapabilityCatalog['mcpServers'] = [];
  const seenMcps = new Set<string>();

  if (options.claudeEnabled) {
    scanSkillsDir(join(options.home, '.claude', 'skills'), 'claude', skills, seenSkills);
  }
  if (options.codexFullEnv) {
    scanSkillsDir(join(options.home, '.codex', 'skills'), 'codex', skills, seenSkills);
  }
  if (options.claudeEnabled || options.codexFullEnv || options.antigravityEnabled) {
    scanSkillsDir(join(options.home, '.agents', 'skills'), 'agents', skills, seenSkills);
  }

  for (const entry of options.configuredMcpServers ?? []) {
    if (mcpServers.length >= maxMcpServers) break;
    const safeName = clip(entry.name, 64);
    const dedup = `${entry.worker}:${safeName.toLowerCase()}`;
    if (safeName === '' || seenMcps.has(dedup)) continue;
    seenMcps.add(dedup);
    mcpServers.push({ name: safeName, worker: entry.worker });
  }

  return { skills, mcpServers };
}

/** Returns a cached discovery callback refreshed at most once per `ttlMs` (default 5 min). */
export function cachedWorkerCapabilities(
  options: DiscoverWorkerCapabilitiesOptions | (() => DiscoverWorkerCapabilitiesOptions),
  ttlMs = 5 * 60_000,
  now: () => number = Date.now,
): () => WorkerCapabilityCatalog {
  let cached: { at: number; catalog: WorkerCapabilityCatalog } | null = null;
  return () => {
    const t = now();
    if (cached !== null && t - cached.at < ttlMs) return cached.catalog;
    const resolved = typeof options === 'function' ? options() : options;
    const catalog = discoverWorkerCapabilities(resolved);
    cached = { at: t, catalog };
    return catalog;
  };
}
