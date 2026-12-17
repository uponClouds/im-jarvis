import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createMcpTransport } from '@im-jarvis/hub';
import type { ExternalMcpServerConfig, McpToolTransport } from '@im-jarvis/hub';
import { looksLikeCredential, redact } from '@im-jarvis/kernel';
import { parseConfig } from './config.ts';
import { addKeychainEnvVars, addMcpServer, editConfigFile } from './configEdit.ts';
import { readKeychain, writeKeychain } from './service.ts';

/**
 * Owner-initiated local MCP discovery & import from Claude Code, Claude Desktop, and Codex CLI.
 *
 * Security boundaries:
 * - Runs ONLY when explicitly invoked by the owner (`jarvis mcp import` or Web panel action).
 * - Never reads agent login/credential files (`~/.codex/auth.json`, `~/.claude/.credentials.json`, etc.).
 * - Never modifies source Claude / Codex files (strictly read-only).
 * - Secret values found in `env` or HTTP `headers` stay server-side only: `toPublicScannedMcp`
 *   strips all values, and `importLocalMcps` writes them directly into the macOS Keychain under
 *   `service: im-jarvis` while writing only env var names into `config.yaml`.
 */

export type LocalMcpSource = 'claude-code' | 'claude-desktop' | 'claude-plugin' | 'codex' | 'cursor' | 'antigravity';

export interface InternalScannedMcp {
  sourceKey: string;
  source: LocalMcpSource;
  sourceLabel: string;
  rawName: string;
  suggestedId: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  disabled: boolean;
  /** Env var names referenced without literal secret values (e.g. Codex `env_vars` or `${VAR}`). */
  envRefs: string[];
  /** Literal env values from source config — server-side ONLY, never returned to clients. */
  secretEnv: Record<string, string>;
  /** Header name -> env var name (from Codex `env_http_headers`). */
  headersEnv: Record<string, string>;
  /** Literal HTTP header values from source config — server-side ONLY, never returned to clients. */
  secretHeaders: Record<string, string>;
  /** Codex `bearer_token_env_var`: env var holding a raw bearer token (needs `Bearer ` prefix). */
  bearerTokenEnvVar?: string;
  unsupportedReason?: string;
}

export type LocalMcpAuthNote = 'none' | 'env' | 'keychain-migrate' | 'possible-oauth';

export interface PublicScannedMcp {
  sourceKey: string;
  source: LocalMcpSource;
  sourceLabel: string;
  rawName: string;
  suggestedId: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  disabled: boolean;
  envKeys: string[];
  secretEnvKeys: string[];
  headerEnvMap: Record<string, string>;
  secretHeaderNames: string[];
  alreadyConfigured: boolean;
  authNote: LocalMcpAuthNote;
  unsupportedReason?: string;
}

const envVarNameRule = /^[A-Z][A-Z0-9_]{0,63}$/u;
const headerNameRule = /^[A-Za-z][A-Za-z0-9-]{0,63}$/u;
const mcpIdRule = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const mcpToolNameRule = /^[A-Za-z0-9_.:-]{1,64}$/u;
const envRefPlaceholder = /^\$\{([A-Z][A-Z0-9_]{0,63})\}$|^\$([A-Z][A-Z0-9_]{0,63})$/u;

/** Core Jarvis / OS variables that local MCP import must never overwrite in Keychain. */
const reservedKeychainNames = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SHELL',
  'DEEPSEEK_API_KEY',
  'SLACK_USER_TOKEN',
  'SLACK_APP_TOKEN',
]);

const mcpReadOnlyHint = /(?:^|[_.-])(get|list|search|read|query|fetch|describe|find|check|status|view|show|inspect|lookup|count|stats|detail|details|info|ping)(?:$|[_.-])/iu;
const mcpWriteHint = /(?:^|[_.-])(create|add|new|update|edit|modify|patch|set|put|post|delete|remove|drop|approve|reject|send|reply|merge|close|cancel|submit|write|run|exec|execute|trigger|deploy|publish|grant|revoke)(?:$|[_.-])/iu;

export function isLikelyReadOnlyMcpTool(name: string): boolean {
  return mcpReadOnlyHint.test(name) && !mcpWriteHint.test(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeMcpId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^[-_]+|[-_]+$/gu, '')
    .slice(0, 32);
  if (mcpIdRule.test(cleaned)) return cleaned;
  return 'mcp-server';
}

function headerToKeychainVar(serverId: string, headerName: string): string {
  const idPart = serverId.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 24) || 'SVC';
  const hdrPart = headerName.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 30) || 'HEADER';
  const candidate = `MCP_${idPart}_${hdrPart}`.slice(0, 64);
  return envVarNameRule.test(candidate) ? candidate : `MCP_${idPart}_SECRET`.slice(0, 64);
}

function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function extractEnvMap(
  raw: Record<string, unknown> | undefined,
): { envRefs: string[]; secretEnv: Record<string, string> } {
  const envRefs: string[] = [];
  const secretEnv: Record<string, string> = {};
  if (raw === undefined) return { envRefs, secretEnv };
  for (const [key, val] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (!envVarNameRule.test(trimmedKey)) continue;
    if (typeof val !== 'string') continue;
    const refMatch = envRefPlaceholder.exec(val.trim());
    if (refMatch !== null) {
      const refVar = refMatch[1] ?? refMatch[2];
      if (refVar !== undefined && !envRefs.includes(refVar)) envRefs.push(refVar);
      continue;
    }
    if (val.length > 0) secretEnv[trimmedKey] = val;
  }
  return { envRefs, secretEnv };
}

function extractHeadersMap(
  raw: Record<string, unknown> | undefined,
): { headersEnv: Record<string, string>; secretHeaders: Record<string, string> } {
  const headersEnv: Record<string, string> = {};
  const secretHeaders: Record<string, string> = {};
  if (raw === undefined) return { headersEnv, secretHeaders };
  for (const [key, val] of Object.entries(raw)) {
    const header = key.trim();
    if (!headerNameRule.test(header) || typeof val !== 'string') continue;
    const refMatch = envRefPlaceholder.exec(val.trim());
    if (refMatch !== null) {
      const refVar = refMatch[1] ?? refMatch[2];
      if (refVar !== undefined) headersEnv[header] = refVar;
      continue;
    }
    if (val.length > 0) secretHeaders[header] = val;
  }
  return { headersEnv, secretHeaders };
}

function substitutePluginRoot(value: unknown, pluginRoot: string | undefined): unknown {
  if (pluginRoot === undefined) return value;
  if (typeof value === 'string') return value.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot);
  if (Array.isArray(value)) return value.map((v) => substitutePluginRoot(v, pluginRoot));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = substitutePluginRoot(v, pluginRoot);
    return out;
  }
  return value;
}

function extractMcpServersMap(raw: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(raw.mcpServers)) return raw.mcpServers;
  const entries = Object.entries(raw).filter(([, v]) => isRecord(v) && (
    typeof v.command === 'string' || typeof v.url === 'string' || typeof v.serverUrl === 'string'
  ));
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function parseClaudeServerRecord(
  name: string,
  rawSpec: unknown,
  meta: { source: LocalMcpSource; sourceLabel: string; sourceKeyPrefix: string; pluginRoot?: string; forceDisabled?: boolean },
): InternalScannedMcp | null {
  const spec = substitutePluginRoot(rawSpec, meta.pluginRoot);
  if (!isRecord(spec)) return null;
  const typeRaw = typeof spec.type === 'string' ? spec.type.trim().toLowerCase() : '';
  const url = typeof spec.url === 'string'
    ? spec.url.trim()
    : typeof spec.serverUrl === 'string'
      ? spec.serverUrl.trim()
      : '';
  const command = typeof spec.command === 'string' ? spec.command.trim() : '';
  const disabled = meta.forceDisabled === true || spec.disabled === true || spec.enabled === false;
  const suggestedId = normalizeMcpId(name);
  const sourceKey = `${meta.sourceKeyPrefix}:${name}`;

  if (typeRaw === 'sse') {
    return {
      sourceKey,
      source: meta.source,
      sourceLabel: meta.sourceLabel,
      rawName: name,
      suggestedId,
      transport: 'http',
      ...(url === '' ? {} : { url }),
      disabled,
      envRefs: [],
      secretEnv: {},
      headersEnv: {},
      secretHeaders: {},
      unsupportedReason: '旧版 SSE 传输暂不支持（Jarvis 仅支持 Streamable HTTP 与 stdio）',
    };
  }

  if (typeRaw === 'http' || typeRaw === 'streamable-http' || (command === '' && url !== '')) {
    const { headersEnv, secretHeaders } = extractHeadersMap(isRecord(spec.headers) ? spec.headers : undefined);
    let unsupportedReason: string | undefined;
    try {
      const parsed = new URL(url);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
        unsupportedReason = 'URL 格式无效或包含账号密码';
      }
    } catch {
      unsupportedReason = '缺少有效的 HTTP(S) URL';
    }
    return {
      sourceKey,
      source: meta.source,
      sourceLabel: meta.sourceLabel,
      rawName: name,
      suggestedId,
      transport: 'http',
      ...(url === '' ? {} : { url }),
      disabled,
      envRefs: [],
      secretEnv: {},
      headersEnv,
      secretHeaders,
      ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
    };
  }

  if (command !== '') {
    const args = Array.isArray(spec.args)
      ? spec.args.filter((a): a is string => typeof a === 'string')
      : [];
    const { envRefs, secretEnv } = extractEnvMap(isRecord(spec.env) ? spec.env : undefined);
    return {
      sourceKey,
      source: meta.source,
      sourceLabel: meta.sourceLabel,
      rawName: name,
      suggestedId,
      transport: 'stdio',
      command,
      args,
      disabled,
      envRefs,
      secretEnv,
      headersEnv: {},
      secretHeaders: {},
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Minimal, zero-dependency TOML subset parser for Codex `[mcp_servers.*]`.
// Handles comments, quoted/bare keys, basic/literal strings, booleans,
// numbers, single- and multi-line string arrays, inline tables, and sub-tables.
// ---------------------------------------------------------------------------

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === '\'') inSingle = true;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function unquoteTomlString(raw: string): string | null {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('\'') && s.endsWith('\'')) {
    return s.slice(1, -1);
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  return null;
}

function splitTomlPath(header: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < header.length) {
    while (i < header.length && (header[i] === ' ' || header[i] === '\t' || header[i] === '.')) i += 1;
    if (i >= header.length) break;
    const ch = header[i]!;
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      let j = i + 1;
      let escaped = false;
      while (j < header.length) {
        const c = header[j]!;
        if (quote === '"' && escaped) {
          escaped = false;
        } else if (quote === '"' && c === '\\') {
          escaped = true;
        } else if (c === quote) {
          break;
        }
        j += 1;
      }
      const unquoted = unquoteTomlString(header.slice(i, j + 1));
      parts.push(unquoted ?? header.slice(i + 1, j));
      i = j + 1;
    } else {
      let j = i;
      while (j < header.length && header[j] !== '.' && header[j] !== ' ' && header[j] !== '\t') j += 1;
      parts.push(header.slice(i, j));
      i = j;
    }
  }
  return parts;
}

function splitTopLevelCommas(inner: string): string[] {
  const items: string[] = [];
  let start = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === '\'') inSingle = true;
    else if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      const chunk = inner.slice(start, i).trim();
      if (chunk !== '') items.push(chunk);
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail !== '') items.push(tail);
  return items;
}

function splitKeyValue(segment: string): [string, string] | null {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === '\'') inSingle = true;
    else if (ch === '=') {
      const rawKey = segment.slice(0, i).trim();
      const key = unquoteTomlString(rawKey) ?? rawKey;
      const val = segment.slice(i + 1).trim();
      return key === '' ? null : [key, val];
    }
  }
  return null;
}

function parseTomlValue(raw: string): unknown {
  const s = raw.trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  const str = unquoteTomlString(s);
  if (str !== null) return str;
  if (/^-?\d+(?:\.\d+)?$/u.test(s)) return Number(s);
  if (s.startsWith('[') && s.endsWith(']')) {
    return splitTopLevelCommas(s.slice(1, -1)).map((item) => parseTomlValue(item));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const out: Record<string, unknown> = {};
    for (const pair of splitTopLevelCommas(s.slice(1, -1))) {
      const kv = splitKeyValue(pair);
      if (kv !== null) out[kv[0]] = parseTomlValue(kv[1]);
    }
    return out;
  }
  return s;
}

function isBalancedTomlValue(raw: string): boolean {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let brackets = 0;
  let braces = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === '\'') inSingle = true;
    else if (ch === '[') brackets += 1;
    else if (ch === ']') brackets -= 1;
    else if (ch === '{') braces += 1;
    else if (ch === '}') braces -= 1;
  }
  return !inDouble && !inSingle && brackets <= 0 && braces <= 0;
}

export function parseCodexTomlMcps(text: string): InternalScannedMcp[] {
  const servers = new Map<string, Record<string, unknown>>();
  let currentPath: string[] = [];

  const ensureServer = (id: string): Record<string, unknown> => {
    let record = servers.get(id);
    if (record === undefined) {
      record = {};
      servers.set(id, record);
    }
    return record;
  };

  const lines = text.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = stripTomlComment(lines[i] ?? '').trim();
    if (cleaned === '') continue;
    if (cleaned.startsWith('[[') && cleaned.endsWith(']]')) {
      currentPath = splitTomlPath(cleaned.slice(2, -2));
      continue;
    }
    if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
      currentPath = splitTomlPath(cleaned.slice(1, -1));
      if (currentPath[0] === 'mcp_servers' && currentPath[1] !== undefined) {
        ensureServer(currentPath[1]);
      }
      continue;
    }
    if (currentPath[0] !== 'mcp_servers' || currentPath[1] === undefined) continue;

    let combined = cleaned;
    while (!isBalancedTomlValue(combined) && i + 1 < lines.length) {
      i += 1;
      const nextCleaned = stripTomlComment(lines[i] ?? '').trim();
      if (nextCleaned !== '') combined += ` ${nextCleaned}`;
    }

    const kv = splitKeyValue(combined);
    if (kv === null) continue;
    const [key, rawVal] = kv;
    const value = parseTomlValue(rawVal);
    const server = ensureServer(currentPath[1]);

    if (currentPath.length === 2) {
      server[key] = value;
    } else if (currentPath.length === 3 && currentPath[2] !== undefined) {
      const subName = currentPath[2];
      const existingSub = isRecord(server[subName]) ? server[subName] : {};
      existingSub[key] = value;
      server[subName] = existingSub;
    }
  }

  const results: InternalScannedMcp[] = [];
  for (const [name, spec] of servers) {
    const url = typeof spec.url === 'string' ? spec.url.trim() : '';
    const command = typeof spec.command === 'string' ? spec.command.trim() : '';
    const disabled = spec.enabled === false;
    const suggestedId = normalizeMcpId(name);
    const sourceKey = `codex:${name}`;

    if (url !== '') {
      const headersEnv: Record<string, string> = {};
      if (isRecord(spec.env_http_headers)) {
        for (const [hdr, envName] of Object.entries(spec.env_http_headers)) {
          if (headerNameRule.test(hdr.trim()) && typeof envName === 'string' && envVarNameRule.test(envName.trim())) {
            headersEnv[hdr.trim()] = envName.trim();
          }
        }
      }
      const fromHttpHeaders = extractHeadersMap(isRecord(spec.http_headers) ? spec.http_headers : undefined);
      for (const [hdr, envName] of Object.entries(fromHttpHeaders.headersEnv)) {
        if (!(hdr in headersEnv)) headersEnv[hdr] = envName;
      }
      const bearerTokenEnvVar = typeof spec.bearer_token_env_var === 'string' && envVarNameRule.test(spec.bearer_token_env_var.trim())
        ? spec.bearer_token_env_var.trim()
        : undefined;
      let unsupportedReason: string | undefined;
      try {
        const parsed = new URL(url);
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
          unsupportedReason = 'URL 格式无效或包含账号密码';
        }
      } catch {
        unsupportedReason = '缺少有效的 HTTP(S) URL';
      }
      results.push({
        sourceKey,
        source: 'codex',
        sourceLabel: 'Codex CLI',
        rawName: name,
        suggestedId,
        transport: 'http',
        url,
        disabled,
        envRefs: [],
        secretEnv: {},
        headersEnv,
        secretHeaders: fromHttpHeaders.secretHeaders,
        ...(bearerTokenEnvVar === undefined ? {} : { bearerTokenEnvVar }),
        ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
      });
    } else if (command !== '') {
      const args = Array.isArray(spec.args)
        ? spec.args.filter((a): a is string => typeof a === 'string')
        : [];
      const envRefs: string[] = [];
      if (Array.isArray(spec.env_vars)) {
        for (const v of spec.env_vars) {
          if (typeof v === 'string' && envVarNameRule.test(v.trim()) && !envRefs.includes(v.trim())) {
            envRefs.push(v.trim());
          }
        }
      }
      const fromEnv = extractEnvMap(isRecord(spec.env) ? spec.env : undefined);
      for (const ref of fromEnv.envRefs) {
        if (!envRefs.includes(ref)) envRefs.push(ref);
      }
      results.push({
        sourceKey,
        source: 'codex',
        sourceLabel: 'Codex CLI',
        rawName: name,
        suggestedId,
        transport: 'stdio',
        command,
        args,
        disabled,
        envRefs,
        secretEnv: fromEnv.secretEnv,
        headersEnv: {},
        secretHeaders: {},
      });
    }
  }
  return results;
}

function readJsonOrNull(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readTextOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function scanLocalAgentMcps(options: { home?: string } = {}): InternalScannedMcp[] {
  const home = options.home ?? process.env.HOME ?? homedir();
  const items: InternalScannedMcp[] = [];
  const seenKeys = new Set<string>();
  const push = (item: InternalScannedMcp | null) => {
    if (item === null || seenKeys.has(item.sourceKey)) return;
    seenKeys.add(item.sourceKey);
    items.push(item);
  };

  // 1) Claude Code: ~/.claude.json (top-level mcpServers + project-scoped mcpServers)
  const claudeJson = readJsonOrNull(join(home, '.claude.json'));
  if (claudeJson !== null) {
    if (isRecord(claudeJson.mcpServers)) {
      for (const [name, spec] of Object.entries(claudeJson.mcpServers)) {
        push(parseClaudeServerRecord(name, spec, {
          source: 'claude-code',
          sourceLabel: 'Claude Code',
          sourceKeyPrefix: 'claude-code',
        }));
      }
    }
    if (isRecord(claudeJson.projects)) {
      for (const [projectPath, projectCfg] of Object.entries(claudeJson.projects)) {
        if (!isRecord(projectCfg) || !isRecord(projectCfg.mcpServers)) continue;
        const projName = basename(projectPath) || 'project';
        for (const [name, spec] of Object.entries(projectCfg.mcpServers)) {
          push(parseClaudeServerRecord(name, spec, {
            source: 'claude-code',
            sourceLabel: `Claude Code (${projName})`,
            sourceKeyPrefix: `claude-code-proj:${projName}`,
          }));
        }
      }
    }
  }

  // 2) Claude Code settings: ~/.claude/settings.json
  const claudeSettings = readJsonOrNull(join(home, '.claude', 'settings.json'));
  const enabledPlugins = claudeSettings !== null && isRecord(claudeSettings.enabledPlugins) ? claudeSettings.enabledPlugins : {};
  if (claudeSettings !== null && isRecord(claudeSettings.mcpServers)) {
    for (const [name, spec] of Object.entries(claudeSettings.mcpServers)) {
      push(parseClaudeServerRecord(name, spec, {
        source: 'claude-code',
        sourceLabel: 'Claude Code (settings)',
        sourceKeyPrefix: 'claude-settings',
      }));
    }
  }

  // 2b) Claude Code plugins: ~/.claude/plugins/installed_plugins.json -> .mcp.json / plugin.json
  const installedPlugins = readJsonOrNull(join(home, '.claude', 'plugins', 'installed_plugins.json'));
  if (installedPlugins !== null && isRecord(installedPlugins.plugins)) {
    for (const [pluginKey, rawEntry] of Object.entries(installedPlugins.plugins)) {
      const installs = Array.isArray(rawEntry) ? rawEntry : [rawEntry];
      const pluginShortName = pluginKey.split('@')[0] || pluginKey;
      const forceDisabled = enabledPlugins[pluginKey] === false;
      for (const install of installs) {
        if (!isRecord(install) || typeof install.installPath !== 'string' || install.installPath.trim() === '') continue;
        const installPath = install.installPath.trim();
        const addPluginServers = (serversObj: Record<string, unknown> | null) => {
          if (serversObj === null) return;
          for (const [name, spec] of Object.entries(serversObj)) {
            push(parseClaudeServerRecord(name, spec, {
              source: 'claude-plugin',
              sourceLabel: `Claude 插件 (${pluginShortName})`,
              sourceKeyPrefix: `claude-plugin:${pluginShortName}`,
              pluginRoot: installPath,
              forceDisabled,
            }));
          }
        };
        const dotMcp = readJsonOrNull(join(installPath, '.mcp.json'));
        if (dotMcp !== null) addPluginServers(extractMcpServersMap(dotMcp));
        const pluginManifest = readJsonOrNull(join(installPath, '.claude-plugin', 'plugin.json'));
        if (pluginManifest !== null && pluginManifest.mcpServers !== undefined) {
          if (isRecord(pluginManifest.mcpServers)) {
            addPluginServers(extractMcpServersMap(pluginManifest.mcpServers));
          } else if (typeof pluginManifest.mcpServers === 'string') {
            const relFile = readJsonOrNull(join(installPath, pluginManifest.mcpServers));
            if (relFile !== null) addPluginServers(extractMcpServersMap(relFile));
          }
        }
      }
    }
  }

  // 3) Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json
  const claudeDesktop = readJsonOrNull(join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  if (claudeDesktop !== null && isRecord(claudeDesktop.mcpServers)) {
    for (const [name, spec] of Object.entries(claudeDesktop.mcpServers)) {
      push(parseClaudeServerRecord(name, spec, {
        source: 'claude-desktop',
        sourceLabel: 'Claude Desktop',
        sourceKeyPrefix: 'claude-desktop',
      }));
    }
  }

  // 4) Codex CLI: ~/.codex/config.toml
  const codexToml = readTextOrNull(join(home, '.codex', 'config.toml'));
  if (codexToml !== null) {
    for (const item of parseCodexTomlMcps(codexToml)) {
      push(item);
    }
  }

  // 5) Cursor: ~/.cursor/mcp.json
  const cursorJson = readJsonOrNull(join(home, '.cursor', 'mcp.json'));
  if (cursorJson !== null) {
    const serversObj = extractMcpServersMap(cursorJson);
    if (serversObj !== null) {
      for (const [name, spec] of Object.entries(serversObj)) {
        push(parseClaudeServerRecord(name, spec, {
          source: 'cursor',
          sourceLabel: 'Cursor',
          sourceKeyPrefix: 'cursor',
        }));
      }
    }
  }

  // 6) Antigravity: ~/.gemini/antigravity/mcp_config.json
  const agyJson = readJsonOrNull(join(home, '.gemini', 'antigravity', 'mcp_config.json'));
  if (agyJson !== null) {
    const serversObj = extractMcpServersMap(agyJson);
    if (serversObj !== null) {
      for (const [name, spec] of Object.entries(serversObj)) {
        push(parseClaudeServerRecord(name, spec, {
          source: 'antigravity',
          sourceLabel: 'Antigravity',
          sourceKeyPrefix: 'antigravity',
        }));
      }
    }
  }

  return items;
}

export function toPublicScannedMcp(item: InternalScannedMcp, configuredIds: ReadonlySet<string>): PublicScannedMcp {
  const secretEnvKeys = Object.keys(item.secretEnv);
  const secretHeaderNames = Object.keys(item.secretHeaders);
  const headerEnvMap: Record<string, string> = { ...item.headersEnv };
  if (item.bearerTokenEnvVar !== undefined && !('Authorization' in headerEnvMap)) {
    headerEnvMap.Authorization = item.bearerTokenEnvVar;
  }
  const hasSecretsToMigrate = secretEnvKeys.length > 0 || secretHeaderNames.length > 0;
  const hasEnvRefs = item.envRefs.length > 0 || Object.keys(headerEnvMap).length > 0;
  let authNote: LocalMcpAuthNote = 'none';
  if (hasSecretsToMigrate) {
    authNote = 'keychain-migrate';
  } else if (hasEnvRefs) {
    authNote = 'env';
  } else if (item.transport === 'http' && item.url !== undefined && !isLocalhostUrl(item.url)) {
    authNote = 'possible-oauth';
  }
  return {
    sourceKey: item.sourceKey,
    source: item.source,
    sourceLabel: item.sourceLabel,
    rawName: item.rawName,
    suggestedId: item.suggestedId,
    transport: item.transport,
    ...(item.command === undefined ? {} : { command: item.command }),
    ...(item.args === undefined ? {} : { args: item.args }),
    ...(item.url === undefined ? {} : { url: item.url }),
    disabled: item.disabled,
    envKeys: [...item.envRefs],
    secretEnvKeys,
    headerEnvMap,
    secretHeaderNames,
    alreadyConfigured: configuredIds.has(item.suggestedId),
    authNote,
    ...(item.unsupportedReason === undefined ? {} : { unsupportedReason: item.unsupportedReason }),
  };
}

export interface ImportedMcpSummary {
  sourceKey: string;
  id: string;
  tools: string[];
  totalDiscovered: number;
  migratedKeys: string[];
  warnings: string[];
}

export interface OAuthNeededMcpSummary {
  sourceKey: string;
  id: string;
  url: string;
  reason: string;
}

export interface ManualPickDraftServer {
  id: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env_keys?: string[];
  url?: string;
  headers_env?: Record<string, string>;
  timeout_seconds?: number;
  tools: Record<string, never>;
}

export interface ManualPickMcpSummary {
  sourceKey: string;
  id: string;
  draftServer: ManualPickDraftServer;
  discoveredTools: { name: string; description: string }[];
  hasSecretsToMigrate: boolean;
  reason: string;
}

export interface FailedMcpSummary {
  sourceKey: string;
  id: string;
  reason: string;
}

export interface ImportLocalMcpsResult {
  imported: ImportedMcpSummary[];
  manualPick: ManualPickMcpSummary[];
  needsOAuth: OAuthNeededMcpSummary[];
  failed: FailedMcpSummary[];
}

function uniqueId(preferred: string, used: Set<string>): string {
  const base = normalizeMcpId(preferred);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let i = 2; i < 100; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  throw new Error(`无法为 ${preferred} 分配唯一的 MCP ID`);
}

function looksLikeAuthFailure(message: string): boolean {
  return /\b401\b|unauthorized|oauth|authentication required|invalid_token/iu.test(message);
}

function clipSafe(text: string, max = 120): string {
  const clean = String(redact(text)).replace(/\s+/gu, ' ').trim();
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : clean;
}

function prepareServerMigration(
  item: InternalScannedMcp,
  id: string,
  probeEnv: NodeJS.ProcessEnv,
): {
  entry: Record<string, unknown>;
  draftServer: ManualPickDraftServer;
  transportCfg: ExternalMcpServerConfig['transport'];
  secretsToPersist: { envName: string; value: string }[];
  allKeychainVars: string[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const secretsToPersist: { envName: string; value: string }[] = [];
  if (item.transport === 'stdio') {
    const envKeys = [...item.envRefs];
    for (const [envName, secretVal] of Object.entries(item.secretEnv)) {
      if (reservedKeychainNames.has(envName)) {
        warnings.push(`跳过保留环境变量 ${envName}，请确认该服务是否需要它`);
        continue;
      }
      secretsToPersist.push({ envName, value: secretVal });
      probeEnv[envName] = secretVal;
      if (!envKeys.includes(envName)) envKeys.push(envName);
    }
    const transportCfg: ExternalMcpServerConfig['transport'] = {
      transport: 'stdio',
      command: item.command ?? '',
      args: item.args ?? [],
      envKeys,
    };
    const entry: Record<string, unknown> = {
      id,
      command: item.command ?? '',
      ...(item.args !== undefined && item.args.length > 0 ? { args: item.args } : {}),
      ...(envKeys.length > 0 ? { env_keys: envKeys } : {}),
    };
    const draftServer: ManualPickDraftServer = {
      id,
      transport: 'stdio',
      command: item.command ?? '',
      ...(item.args !== undefined && item.args.length > 0 ? { args: item.args } : {}),
      ...(envKeys.length > 0 ? { env_keys: envKeys } : {}),
      tools: {},
    };
    return {
      entry,
      draftServer,
      transportCfg,
      secretsToPersist,
      allKeychainVars: [...new Set([...secretsToPersist.map((s) => s.envName), ...item.envRefs])],
      warnings,
    };
  }

  const headersEnv: Record<string, string> = { ...item.headersEnv };
  for (const [headerName, headerVal] of Object.entries(item.secretHeaders)) {
    const envName = headerToKeychainVar(id, headerName);
    secretsToPersist.push({ envName, value: headerVal });
    probeEnv[envName] = headerVal;
    headersEnv[headerName] = envName;
  }
  if (item.bearerTokenEnvVar !== undefined && !('Authorization' in headersEnv)) {
    const rawToken = probeEnv[item.bearerTokenEnvVar];
    if (rawToken !== undefined && rawToken.trim() !== '') {
      const authVal = /^Bearer\s+/iu.test(rawToken.trim()) ? rawToken.trim() : `Bearer ${rawToken.trim()}`;
      const envName = headerToKeychainVar(id, 'Authorization');
      secretsToPersist.push({ envName, value: authVal });
      probeEnv[envName] = authVal;
      headersEnv.Authorization = envName;
    } else {
      warnings.push(`未在当前环境中找到 ${item.bearerTokenEnvVar}，请确认该服务是否需要 Bearer Token`);
    }
  }
  const transportCfg: ExternalMcpServerConfig['transport'] = {
    transport: 'http',
    url: item.url ?? '',
    headersEnv,
  };
  const entry: Record<string, unknown> = {
    id,
    url: item.url ?? '',
    ...(Object.keys(headersEnv).length > 0 ? { headers_env: headersEnv } : {}),
  };
  const draftServer: ManualPickDraftServer = {
    id,
    transport: 'http',
    url: item.url ?? '',
    ...(Object.keys(headersEnv).length > 0 ? { headers_env: headersEnv } : {}),
    tools: {},
  };
  return {
    entry,
    draftServer,
    transportCfg,
    secretsToPersist,
    allKeychainVars: [...new Set([...secretsToPersist.map((s) => s.envName), ...Object.values(item.headersEnv)])],
    warnings,
  };
}

/**
 * Migrates a single local MCP's env/headers into macOS Keychain and adds the var names
 * to `service.keychain_env` in config.yaml, used when the owner explicitly loads a
 * write-only (`manualPick`) MCP into the panel for manual tool selection.
 */
export async function migrateLocalMcpEnv(options: {
  configFile: string;
  item: InternalScannedMcp;
  id: string;
  baseEnv?: NodeJS.ProcessEnv;
  readKeychain?: (name: string) => Promise<string | null>;
  writeKeychain?: (name: string, value: string) => Promise<void>;
}): Promise<{ migratedKeys: string[]; warnings: string[] }> {
  const loadKeychain = options.readKeychain ?? readKeychain;
  const saveKeychain = options.writeKeychain ?? writeKeychain;
  const probeEnv: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };
  if (options.item.bearerTokenEnvVar !== undefined && (probeEnv[options.item.bearerTokenEnvVar] === undefined || probeEnv[options.item.bearerTokenEnvVar] === '')) {
    const val = await loadKeychain(options.item.bearerTokenEnvVar);
    if (val !== null) probeEnv[options.item.bearerTokenEnvVar] = val;
  }
  const prepared = prepareServerMigration(options.item, normalizeMcpId(options.id), probeEnv);
  const migratedKeys: string[] = [];
  for (const secret of prepared.secretsToPersist) {
    await saveKeychain(secret.envName, secret.value);
    migratedKeys.push(secret.envName);
  }
  if (prepared.allKeychainVars.length > 0) {
    await editConfigFile(options.configFile, (text) => addKeychainEnvVars(text, prepared.allKeychainVars));
  }
  return { migratedKeys, warnings: prepared.warnings };
}

export async function importLocalMcps(options: {
  configFile: string;
  items: readonly InternalScannedMcp[];
  sourceKeys: readonly string[];
  idOverrides?: Readonly<Record<string, string>>;
  baseEnv?: NodeJS.ProcessEnv;
  readKeychain?: (name: string) => Promise<string | null>;
  writeKeychain?: (name: string, value: string) => Promise<void>;
  probeTransport?: (cfg: ExternalMcpServerConfig, sourceEnv?: NodeJS.ProcessEnv) => McpToolTransport;
  timeoutMs?: number;
}): Promise<ImportLocalMcpsResult> {
  const byKey = new Map(options.items.map((item) => [item.sourceKey, item]));
  const existingConfig = parseConfig(readFileSync(options.configFile, 'utf8'));
  const usedIds = new Set(existingConfig.mcpServers.map((s) => s.id));
  const loadKeychain = options.readKeychain ?? readKeychain;
  const saveKeychain = options.writeKeychain ?? writeKeychain;
  const makeTransport = options.probeTransport ?? createMcpTransport;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const baseEnv = options.baseEnv ?? process.env;

  const imported: ImportedMcpSummary[] = [];
  const manualPick: ManualPickMcpSummary[] = [];
  const needsOAuth: OAuthNeededMcpSummary[] = [];
  const failed: FailedMcpSummary[] = [];

  for (const key of options.sourceKeys) {
    const item = byKey.get(key);
    if (item === undefined) {
      failed.push({ sourceKey: key, id: key, reason: '未在本地配置中找到该项（可能已被删除）' });
      continue;
    }
    if (item.unsupportedReason !== undefined) {
      failed.push({ sourceKey: item.sourceKey, id: item.suggestedId, reason: item.unsupportedReason });
      continue;
    }
    const rawCommandParts = item.transport === 'stdio'
      ? [item.command ?? '', ...(item.args ?? [])]
      : [item.url ?? ''];
    if (rawCommandParts.some((part) => looksLikeCredential(part))) {
      failed.push({
        sourceKey: item.sourceKey,
        id: item.suggestedId,
        reason: '命令参数或 URL 中疑似包含明文密钥，已拒绝写入 config.yaml；请改用环境变量后再导入',
      });
      continue;
    }

    const preferredId = options.idOverrides?.[item.sourceKey]?.trim() || item.suggestedId;
    const id = uniqueId(preferredId, usedIds);
    const probeEnv: NodeJS.ProcessEnv = { ...baseEnv };

    // Fill referenced env vars from Keychain if absent in baseEnv (e.g. under `jarvis ui`).
    const refCandidates = [
      ...item.envRefs,
      ...Object.values(item.headersEnv),
      ...(item.bearerTokenEnvVar === undefined ? [] : [item.bearerTokenEnvVar]),
    ];
    for (const refName of refCandidates) {
      if (probeEnv[refName] === undefined || probeEnv[refName] === '') {
        const fromKeychain = await loadKeychain(refName);
        if (fromKeychain !== null) probeEnv[refName] = fromKeychain;
      }
    }

    const { entry, draftServer, transportCfg, secretsToPersist, allKeychainVars, warnings } = prepareServerMigration(item, id, probeEnv);

    // Probe tools using in-memory env overlay BEFORE writing Keychain or config.yaml.
    const probeCfg: ExternalMcpServerConfig = { id, transport: transportCfg, tools: {}, timeoutMs };
    const transport = makeTransport(probeCfg, probeEnv);
    let discovered: { name: string; description?: string }[] = [];
    try {
      discovered = await transport.listTools(AbortSignal.timeout(timeoutMs));
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = [...String(redact(rawMsg))].slice(0, 180).join('');
      if (item.transport === 'http' && looksLikeAuthFailure(rawMsg)) {
        needsOAuth.push({
          sourceKey: item.sourceKey,
          id,
          url: item.url ?? '',
          reason: '服务端返回 401（需要独立 OAuth 授权，无法直接复用 Claude/Codex 的登录态）',
        });
      } else {
        failed.push({ sourceKey: item.sourceKey, id, reason: `试探连接失败：${safeMsg}` });
      }
      usedIds.delete(id);
      continue;
    } finally {
      await transport.close().catch(() => undefined);
    }

    const seenNormalized = new Set<string>();
    const readOnlyTools: string[] = [];
    for (const tool of discovered) {
      const name = tool.name;
      if (!isLikelyReadOnlyMcpTool(name)) continue;
      if (!mcpToolNameRule.test(name)) continue;
      const mapped = `mcp.${id}.${name}`.replace(/\./gu, '_');
      if (mapped.length > 64 || seenNormalized.has(mapped)) continue;
      seenNormalized.add(mapped);
      readOnlyTools.push(name);
    }

    if (readOnlyTools.length === 0) {
      if (discovered.length === 0) {
        failed.push({ sourceKey: item.sourceKey, id, reason: '该 MCP 未返回任何工具' });
      } else {
        manualPick.push({
          sourceKey: item.sourceKey,
          id,
          draftServer,
          discoveredTools: discovered.slice(0, 100).map((t) => ({
            name: clipSafe(t.name, 64),
            description: t.description ? clipSafe(t.description, 120) : '',
          })),
          hasSecretsToMigrate: secretsToPersist.length > 0,
          reason: `连接成功，发现 ${discovered.length} 个非只读工具（出于安全未自动启用，可点下方按钮载入后手动勾选）`,
        });
      }
      usedIds.delete(id);
      continue;
    }

    // Persist secrets to macOS Keychain (never to config.yaml).
    const migratedKeys: string[] = [];
    try {
      for (const secret of secretsToPersist) {
        await saveKeychain(secret.envName, secret.value);
        migratedKeys.push(secret.envName);
      }
    } catch (error) {
      const safeMsg = [...String(redact(error instanceof Error ? error.message : String(error)))].slice(0, 180).join('');
      failed.push({ sourceKey: item.sourceKey, id, reason: `写入钥匙串失败：${safeMsg}` });
      usedIds.delete(id);
      continue;
    }

    const toolsMap: Record<string, { risk: 0 }> = {};
    for (const toolName of readOnlyTools) {
      toolsMap[toolName] = { risk: 0 };
    }
    entry.tools = toolsMap;

    try {
      await editConfigFile(options.configFile, (text) => {
        const withMcp = addMcpServer(text, entry);
        return addKeychainEnvVars(withMcp, allKeychainVars);
      });
    } catch (error) {
      const safeMsg = [...String(redact(error instanceof Error ? error.message : String(error)))].slice(0, 180).join('');
      failed.push({ sourceKey: item.sourceKey, id, reason: `写入配置失败：${safeMsg}` });
      usedIds.delete(id);
      continue;
    }

    imported.push({
      sourceKey: item.sourceKey,
      id,
      tools: readOnlyTools,
      totalDiscovered: discovered.length,
      migratedKeys,
      warnings,
    });
  }

  return { imported, manualPick, needsOAuth, failed };
}
