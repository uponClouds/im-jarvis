import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '@im-jarvis/kernel';
import type { WorkerCapabilityCatalog } from '@im-jarvis/kernel';

/**
 * Discovers non-sensitive metadata (local skill names + frontmatter descriptions,
 * and MCP server names ONLY) for enabled full-environment workers so the Brain
 * knows what the owner's local workers can actually do without guessing.
 *
 * Security invariant (Rule 3): NEVER reads, stores, or returns env values,
 * tokens, headers, command arguments, or auth files.
 */

const maxSkills = 30;
const maxMcpServers = 30;
const maxDescChars = 100;
const maxSkillFileBytes = 4_096;

function clip(text: string, max: number): string {
  const safe = String(redact(text)).replace(/\s+/gu, ' ').trim();
  const chars = [...safe];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function parseFrontmatter(raw: string): { name?: string; description?: string } {
  if (!raw.startsWith('---')) return {};
  const end = raw.indexOf('\n---', 3);
  if (end === -1) return {};
  const block = raw.slice(3, end);
  let name: string | undefined;
  let description: string | undefined;
  for (const line of block.split('\n')) {
    const m = /^(name|description)\s*:\s*(.+)$/u.exec(line.trim());
    if (m === null) continue;
    const key = m[1];
    let val = (m[2] ?? '').trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === 'name' && val.length > 0) name = val;
    if (key === 'description' && val.length > 0) description = val;
  }
  return { ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }) };
}

function scanSkillDir(dir: string, source: string, out: { name: string; description: string; source: string }[], seen: Set<string>): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= maxSkills) return;
    if (entry.startsWith('.')) continue;
    const skillMd = join(dir, entry, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    let raw: string;
    try {
      raw = readFileSync(skillMd, 'utf8').slice(0, maxSkillFileBytes);
    } catch {
      continue;
    }
    const fm = parseFrontmatter(raw);
    const name = clip(fm.name ?? entry, 64);
    const key = name.toLowerCase();
    if (name === '' || seen.has(key)) continue;
    seen.add(key);
    out.push({ name, description: clip(fm.description ?? '本地已安装 Skill', maxDescChars), source });
  }
}

function readJsonMcpNames(filePath: string, worker: string, out: { name: string; worker: string }[], seen: Set<string>): void {
  if (!existsSync(filePath)) return;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { mcpServers?: unknown };
    if (typeof parsed.mcpServers !== 'object' || parsed.mcpServers === null || Array.isArray(parsed.mcpServers)) return;
    for (const key of Object.keys(parsed.mcpServers)) {
      if (out.length >= maxMcpServers) return;
      const safeName = clip(key, 64);
      const dedup = `${worker}:${safeName.toLowerCase()}`;
      if (safeName === '' || seen.has(dedup)) continue;
      seen.add(dedup);
      out.push({ name: safeName, worker });
    }
  } catch {
    // Ignore malformed or unreadable user config files.
  }
}

function readCodexTomlMcpNames(filePath: string, out: { name: string; worker: string }[], seen: Set<string>): void {
  if (!existsSync(filePath)) return;
  try {
    const raw = readFileSync(filePath, 'utf8');
    // Match ONLY top-level `[mcp_servers.<name>]` section headers (not `.env`/`.headers` subtables); never touch value lines.
    for (const match of raw.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$/gmu)) {
      if (out.length >= maxMcpServers) return;
      const safeName = clip(match[1] ?? '', 64);
      const dedup = `codex:${safeName.toLowerCase()}`;
      if (safeName === '' || seen.has(dedup)) continue;
      seen.add(dedup);
      out.push({ name: safeName, worker: 'codex' });
    }
  } catch {
    // Ignore unreadable config.
  }
}

export interface DiscoverWorkerCapabilitiesOptions {
  home: string;
  claudeEnabled: boolean;
  codexFullEnv: boolean;
  antigravityEnabled: boolean;
  extraSkillDirs?: readonly string[];
}

export function discoverWorkerCapabilities(options: DiscoverWorkerCapabilitiesOptions): WorkerCapabilityCatalog {
  const anyFull = options.claudeEnabled || options.codexFullEnv || options.antigravityEnabled;
  if (!anyFull) return { skills: [], mcpServers: [] };

  const skills: { name: string; description: string; source: string }[] = [];
  const seenSkills = new Set<string>();
  const mcpServers: { name: string; worker: string }[] = [];
  const seenMcp = new Set<string>();

  if (options.claudeEnabled) {
    scanSkillDir(join(options.home, '.claude', 'skills'), 'claude', skills, seenSkills);
    readJsonMcpNames(join(options.home, '.claude', 'settings.json'), 'claude', mcpServers, seenMcp);
    readJsonMcpNames(join(options.home, '.claude.json'), 'claude', mcpServers, seenMcp);
  }
  if (options.codexFullEnv) {
    scanSkillDir(join(options.home, '.codex', 'skills'), 'codex', skills, seenSkills);
    readCodexTomlMcpNames(join(options.home, '.codex', 'config.toml'), mcpServers, seenMcp);
  }
  if (options.antigravityEnabled || options.claudeEnabled || options.codexFullEnv) {
    scanSkillDir(join(options.home, '.agents', 'skills'), 'shared', skills, seenSkills);
  }
  for (const dir of options.extraSkillDirs ?? []) {
    scanSkillDir(dir, 'custom', skills, seenSkills);
  }

  return { skills, mcpServers };
}

/** Caches local capability catalog with a 5-minute TTL so turns pay zero filesystem cost. */
export function cachedWorkerCapabilities(
  options: () => DiscoverWorkerCapabilitiesOptions,
  now: () => number = Date.now,
  ttlMs = 5 * 60_000,
): () => WorkerCapabilityCatalog | null {
  let cached: { at: number; catalog: WorkerCapabilityCatalog } | null = null;
  return () => {
    const t = now();
    if (cached === null || t - cached.at >= ttlMs) {
      cached = { at: t, catalog: discoverWorkerCapabilities(options()) };
    }
    const { skills, mcpServers } = cached.catalog;
    return skills.length === 0 && mcpServers.length === 0 ? null : cached.catalog;
  };
}
