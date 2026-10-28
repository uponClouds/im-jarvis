import { posix } from 'node:path';

import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import { parse } from 'yaml';

import policySchema from '../../../../schemas/policy.schema.json' with { type: 'json' };

export type Profile = 'mac-local' | 'linux-cloud';
export type Mode = 'shadow' | 'ask' | 'auto';

export interface LoadOptions {
  env: Record<string, string | undefined>;
  hostname: string;
  realpath: (path: string) => string | null;
  repositoryRoot?: string;
}

export interface ProductionRuntimeConfig {
  owner: {
    open_id: string;
    tenant_key: string;
    aliases: string[];
    responsibility_keywords: string[];
  };
  lark: {
    profile: string;
    initial_lookback_minutes: number;
    poll_interval_seconds: number;
    max_chats: number;
    bot_ids: string[];
    test_bot_allowlist?: Array<{
      conversation_id: string;
      bot_ids: string[];
    }>;
    blocked_conversation_ids: string[];
  };
  codex: {
    binary: string;
    auth_file: string;
    timeout_seconds: number;
    allow_fake_ip: boolean;
  };
  sandbox: {
    outside_read_canary: string;
    read_canaries: string[];
  };
  ingest: {
    debounce_ms: number;
    max_messages_per_batch: number;
    max_open_batches: number;
  };
}

export interface Config {
  version: number;
  active_profile: string;
  mode: {
    global: Mode;
    overrides: unknown[];
  };
  reply: {
    enabled: boolean;
    identity?: 'owner' | 'bot' | 'auto_by_scope';
    mark?: string;
    approval_ttl_minutes?: number;
    auto_confidence_threshold?: number;
    owner_active_window_min?: number;
    loop_breaker?: {
      max_replies?: number;
      window_min?: number;
      pause_min?: number;
    };
    [key: string]: unknown;
  };
  sandbox: {
    self_test: 'required';
    profiles?: Record<string, unknown>;
    [key: string]: unknown;
  };
  agent?: {
    codex?: {
      version?: string;
      egress_allow_domains?: string[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  runtime?: ProductionRuntimeConfig;
  host: {
    write: 'deny_all';
    profiles: Record<string, { read_allow: string[] }>;
    read_deny_patterns: string[];
    net_allow_domains: string[];
  };
  mcp: {
    exposed_tools: string[];
    dormant?: string[];
  };
  defaults: {
    unclassified_tool: 'L2' | 'L3' | 'L4';
    expose_unclassified_to_agent: false;
    escalate_repeated_l1_writes: boolean;
  };
  retention?: { days?: number };
  watch: {
    dms: 'all' | 'none';
    groups: {
      mode: 'allowlist' | 'all' | 'none';
      allow: string[];
    };
  };
  triage_rules?: Array<{
    id: string;
    action: 'tag' | 'hold';
    when: {
      sender_tenant?: 'internal' | 'external' | 'unknown';
      text_matches?: string[];
      mentioned_owner?: boolean;
    };
  }>;
  [key: string]: unknown;
}

type MutableRecord = Record<string, unknown>;

const profileValues = new Set<Profile>(['mac-local', 'linux-cloud']);
const ajv = new Ajv({ allErrors: true, strict: false, useDefaults: true });
const validateSchema: ValidateFunction = ajv.compile(policySchema);

export class ConfigError extends Error {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.name = 'ConfigError';
    this.path = path;
  }
}

function isRecord(value: unknown): value is MutableRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function childRecord(parent: MutableRecord, key: string): MutableRecord | null {
  const current = parent[key];
  if (current === undefined) {
    const created: MutableRecord = {};
    parent[key] = created;
    return created;
  }
  return isRecord(current) ? current : null;
}

function setDefault(record: MutableRecord | null, key: string, value: unknown): void {
  if (record !== null && record[key] === undefined) {
    record[key] = value;
  }
}

function applySecureDefaults(raw: MutableRecord): void {
  setDefault(raw, 'active_profile', 'auto');

  const mode = childRecord(raw, 'mode');
  setDefault(mode, 'global', 'shadow');
  setDefault(mode, 'overrides', []);

  const reply = childRecord(raw, 'reply');
  setDefault(reply, 'enabled', false);

  const sandbox = childRecord(raw, 'sandbox');
  setDefault(sandbox, 'self_test', 'required');

  const host = childRecord(raw, 'host');
  setDefault(host, 'write', 'deny_all');
  setDefault(host, 'read_deny_patterns', []);
  setDefault(host, 'net_allow_domains', []);
  const profiles = host === null ? null : childRecord(host, 'profiles');
  for (const profile of profileValues) {
    const profileConfig = profiles === null ? null : childRecord(profiles, profile);
    setDefault(profileConfig, 'read_allow', []);
  }

  const mcp = childRecord(raw, 'mcp');
  setDefault(mcp, 'exposed_tools', []);

  const defaults = childRecord(raw, 'defaults');
  setDefault(defaults, 'unclassified_tool', 'L2');
  setDefault(defaults, 'expose_unclassified_to_agent', false);
  setDefault(defaults, 'escalate_repeated_l1_writes', true);

  const watch = childRecord(raw, 'watch');
  setDefault(watch, 'dms', 'none');
  const groups = watch === null ? null : childRecord(watch, 'groups');
  setDefault(groups, 'mode', 'none');
  setDefault(groups, 'allow', []);
}

function errorPath(error: ErrorObject): string {
  const base = error.instancePath || '';
  if (error.keyword === 'required') {
    const missing = String(error.params.missingProperty);
    return `${base}/${missing}` || '/';
  }
  if (error.keyword === 'additionalProperties') {
    const property = String(error.params.additionalProperty);
    return `${base}/${property}` || '/';
  }
  return base || '/';
}

function schemaError(errors: ErrorObject[] | null | undefined): ConfigError {
  const first = errors?.[0];
  if (first === undefined) {
    return new ConfigError('/', 'configuration does not match the policy schema');
  }
  return new ConfigError(errorPath(first), first.message ?? 'invalid value');
}

function asProfile(value: string, source: string): Profile {
  if (profileValues.has(value as Profile)) {
    return value as Profile;
  }
  throw new ConfigError(source, 'must be mac-local or linux-cloud');
}

export function resolveProfile(
  active: string,
  opts: Pick<LoadOptions, 'env' | 'hostname'>,
): Profile {
  if (active !== 'auto') {
    return asProfile(active, '/active_profile');
  }

  const override = opts.env.IM_STEWARD_PROFILE;
  if (override !== undefined && override.length > 0) {
    return asProfile(override, '/env/IM_STEWARD_PROFILE');
  }

  const platform = opts.env.IM_STEWARD_PLATFORM;
  if (platform === 'darwin') {
    return 'mac-local';
  }
  if (platform === 'linux') {
    return 'linux-cloud';
  }
  throw new ConfigError(
    '/env/IM_STEWARD_PLATFORM',
    'must be darwin or linux when active_profile is auto',
  );
}

function pathSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

function isWithin(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(`${parent}/`);
}

function pathsIntersect(first: string, second: string): boolean {
  return isWithin(first, second) || isWithin(second, first);
}

function escapeRegexCharacter(character: string): string {
  return /[\\^$.*+?()[\]{}|]/u.test(character) ? `\\${character}` : character;
}

function globToRegex(glob: string): RegExp {
  const normalized = glob.replaceAll('\\', '/');
  let expression = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index];
    if (character === '*') {
      if (normalized[index + 1] === '*') {
        if (normalized[index + 2] === '/') {
          expression += '(?:.*/)?';
          index += 2;
        } else {
          expression += '.*';
          index += 1;
        }
      } else {
        expression += '[^/]*';
      }
    } else if (character === '?') {
      expression += '[^/]';
    } else {
      expression += escapeRegexCharacter(character ?? '');
    }
  }
  return new RegExp(`${expression}$`, 'u');
}

function matchesDenyPattern(path: string, pattern: string): boolean {
  const regex = globToRegex(pattern);
  return regex.test(path) || regex.test(`${path}/_`);
}

function normalizedHome(env: LoadOptions['env']): string {
  const home = env.HOME;
  if (home === undefined || home.length === 0) {
    throw new ConfigError('/env/HOME', 'is required when read_allow is not empty');
  }
  if (!home.startsWith('/') || home.includes('\\') || home.includes('\0')) {
    throw new ConfigError('/env/HOME', 'must be an absolute POSIX path');
  }
  return posix.normalize(home);
}

function credentialPaths(home: string): string[] {
  return [
    posix.join(home, '.ssh'),
    posix.join(home, '.aws'),
    posix.join(home, '.config', 'gcloud'),
    posix.join(home, 'Library', 'Keychains'),
  ];
}

function hasCredentialDirectory(path: string): boolean {
  const segments = pathSegments(path);
  return segments.some((segment, index) => {
    if (segment === '.ssh' || segment === '.aws' || segment === 'Keychains') {
      return true;
    }
    return segment === '.config' && segments[index + 1] === 'gcloud';
  });
}

function validateReadAllow(
  config: Config,
  profile: Profile,
  opts: LoadOptions,
): string[] {
  const warnings: string[] = [];
  const profileConfig = config.host.profiles[profile];
  if (profileConfig === undefined || profileConfig.read_allow.length === 0) {
    return warnings;
  }
  const readAllow = profileConfig.read_allow;

  const home = normalizedHome(opts.env);
  const homeParent = posix.dirname(home);
  const credentials = credentialPaths(home);
  const denyPatterns = config.host.read_deny_patterns;

  for (const [index, rawPath] of readAllow.entries()) {
    const pointer = `/host/profiles/${profile}/read_allow/${index}`;
    if (!rawPath.startsWith('/') || rawPath.includes('\\') || rawPath.includes('\0')) {
      throw new ConfigError(pointer, 'must be an absolute POSIX path');
    }

    const normalized = posix.normalize(rawPath);
    if (normalized === '/' || pathSegments(normalized).length === 1) {
      throw new ConfigError(pointer, 'must not be a filesystem root or single-level root');
    }
    if (normalized === home || normalized === homeParent) {
      throw new ConfigError(pointer, 'must not be the user home directory or its parent');
    }
    if (
      hasCredentialDirectory(normalized) ||
      credentials.some((credentialPath) => pathsIntersect(normalized, credentialPath))
    ) {
      throw new ConfigError(pointer, 'must not be or contain a credential directory');
    }

    const deniedAt = denyPatterns.findIndex((pattern) => matchesDenyPattern(normalized, pattern));
    if (deniedAt >= 0) {
      throw new ConfigError(
        pointer,
        `intersects /host/read_deny_patterns/${deniedAt}`,
      );
    }

    const resolved = opts.realpath(normalized);
    if (resolved === null) {
      warnings.push(`${pointer}: path does not exist`);
      profileConfig.read_allow[index] = normalized;
      continue;
    }
    if (!resolved.startsWith('/') || resolved.includes('\\') || resolved.includes('\0')) {
      throw new ConfigError(pointer, 'realpath must return an absolute POSIX path or null');
    }
    const normalizedResolved = posix.normalize(resolved);
    if (!isWithin(normalized, normalizedResolved)) {
      throw new ConfigError(pointer, 'realpath escapes the configured root');
    }
    if (
      hasCredentialDirectory(normalizedResolved) ||
      credentials.some((credentialPath) => pathsIntersect(normalizedResolved, credentialPath))
    ) {
      throw new ConfigError(pointer, 'realpath resolves to a credential directory');
    }
    const resolvedDeniedAt = denyPatterns.findIndex((pattern) =>
      matchesDenyPattern(normalizedResolved, pattern),
    );
    if (resolvedDeniedAt >= 0) {
      throw new ConfigError(
        pointer,
        `realpath intersects /host/read_deny_patterns/${resolvedDeniedAt}`,
      );
    }
    profileConfig.read_allow[index] = normalized;
  }

  return warnings;
}

function normalizedExternalPath(
  rawPath: string,
  pointer: string,
  opts: LoadOptions,
): string {
  if (
    !rawPath.startsWith('/') ||
    rawPath.includes('\\') ||
    rawPath.includes('\0') ||
    posix.normalize(rawPath) !== rawPath
  ) {
    throw new ConfigError(pointer, 'must be an absolute normalized POSIX path');
  }
  const repositoryRoot = opts.repositoryRoot;
  if (repositoryRoot === undefined) {
    throw new ConfigError(pointer, 'requires a repository root safety boundary');
  }
  const normalizedRepository = posix.normalize(repositoryRoot);
  if (isWithin(normalizedRepository, rawPath)) {
    throw new ConfigError(pointer, 'must be outside the repository');
  }
  return rawPath;
}

function requiredRuntimeRealpath(
  rawPath: string,
  pointer: string,
  opts: LoadOptions,
): string {
  const resolved = opts.realpath(rawPath);
  if (resolved === null) {
    throw new ConfigError(pointer, 'does not exist');
  }
  return normalizedExternalPath(posix.normalize(resolved), pointer, opts);
}

function validateProductionRuntime(
  config: Config,
  profile: Profile,
  opts: LoadOptions,
): void {
  const runtime = config.runtime;
  if (runtime === undefined) return;
  if (profile !== 'mac-local') {
    throw new ConfigError('/runtime', 'is currently supported only by mac-local');
  }
  const home = normalizedHome(opts.env);
  const authFile = normalizedExternalPath(
    runtime.codex.auth_file,
    '/runtime/codex/auth_file',
    opts,
  );
  const resolvedAuthFile = requiredRuntimeRealpath(
    authFile,
    '/runtime/codex/auth_file',
    opts,
  );
  const dailyAuth = posix.join(home, '.codex', 'auth.json');
  if (authFile === dailyAuth || resolvedAuthFile === dailyAuth) {
    throw new ConfigError(
      '/runtime/codex/auth_file',
      'must use a dedicated Codex login, not the daily Codex login',
    );
  }
  if (posix.basename(authFile) !== 'auth.json') {
    throw new ConfigError('/runtime/codex/auth_file', 'must end in auth.json');
  }
  const codexBinary = normalizedExternalPath(
    runtime.codex.binary,
    '/runtime/codex/binary',
    opts,
  );
  requiredRuntimeRealpath(codexBinary, '/runtime/codex/binary', opts);
  const outsideCanary = normalizedExternalPath(
    runtime.sandbox.outside_read_canary,
    '/runtime/sandbox/outside_read_canary',
    opts,
  );
  const resolvedOutsideCanary = requiredRuntimeRealpath(
    outsideCanary,
    '/runtime/sandbox/outside_read_canary',
    opts,
  );
  const unsafeCanary = (path: string): boolean =>
    path === authFile ||
    path === resolvedAuthFile ||
    path === dailyAuth ||
    isWithin(posix.dirname(authFile), path) ||
    isWithin(posix.dirname(resolvedAuthFile), path) ||
    hasCredentialDirectory(path) ||
    config.host.read_deny_patterns.some((pattern) =>
      matchesDenyPattern(path, pattern),
    );
  if (unsafeCanary(outsideCanary) || unsafeCanary(resolvedOutsideCanary)) {
    throw new ConfigError(
      '/runtime/sandbox/outside_read_canary',
      'must not be a credential or login file',
    );
  }
  const readAllow = config.host.profiles[profile]?.read_allow ?? [];
  if (runtime.sandbox.read_canaries.length !== readAllow.length) {
    throw new ConfigError(
      '/runtime/sandbox/read_canaries',
      'must contain exactly one canary for every read_allow root',
    );
  }
  if (readAllow.some(
    (root) => isWithin(root, outsideCanary) || isWithin(root, resolvedOutsideCanary),
  )) {
    throw new ConfigError(
      '/runtime/sandbox/outside_read_canary',
      'must be outside every read_allow root',
    );
  }
  for (const [index, canary] of runtime.sandbox.read_canaries.entries()) {
    const pointer = `/runtime/sandbox/read_canaries/${index}`;
    if (
      !canary.startsWith('/') ||
      canary.includes('\\') ||
      canary.includes('\0') ||
      posix.normalize(canary) !== canary ||
      !isWithin(readAllow[index]!, canary)
    ) {
      throw new ConfigError(
        pointer,
        'must be an absolute normalized path inside its read_allow root',
      );
    }
    const resolvedCanary = requiredRuntimeRealpath(canary, pointer, opts);
    if (!isWithin(readAllow[index]!, resolvedCanary)) {
      throw new ConfigError(pointer, 'realpath escapes its read_allow root');
    }
    if (unsafeCanary(canary) || unsafeCanary(resolvedCanary)) {
      throw new ConfigError(
        pointer,
        'must not be a credential or login file',
      );
    }
  }
}

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return value;
  }
  seen.add(value);
  for (const child of Object.values(value)) {
    deepFreeze(child, seen);
  }
  return Object.freeze(value);
}

export function loadConfig(
  yamlText: string,
  opts: LoadOptions,
): { config: Config; profile: Profile; warnings: string[] } {
  let parsed: unknown;
  try {
    parsed = parse(yamlText, { maxAliasCount: 50, uniqueKeys: true });
  } catch {
    throw new ConfigError('/', 'invalid YAML');
  }

  if (isRecord(parsed)) {
    applySecureDefaults(parsed);
  }
  if (!validateSchema(parsed)) {
    throw schemaError(validateSchema.errors);
  }

  const config = parsed as Config;
  const profile = resolveProfile(config.active_profile, opts);
  const warnings = validateReadAllow(config, profile, opts);
  validateProductionRuntime(config, profile, opts);
  return { config: deepFreeze(config), profile, warnings };
}
