import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { appendAudit, verifyChain } from '../../core/src/audit/index.js';
import type { SqliteDatabase } from '../../core/src/store/index.js';
import { expireOwnerClarifications } from '../../core/src/orchestrator/clarification.js';

const sha256Pattern = /^[a-f0-9]{64}$/u;
const safeLabelPattern = /^[A-Za-z0-9.-]{1,128}$/u;

export interface LaunchAgentPlistInput {
  label: string;
  nodePath: string;
  mainPath: string;
  workingDirectory: string;
  configFile: string;
  stateDirectory: string;
  migrationsDirectory: string;
  homeDirectory: string;
}

export interface LaunchAgentCommandResult {
  exitCode: number;
}

export type LaunchAgentCommandRunner = (
  file: string,
  args: readonly string[],
) => Promise<LaunchAgentCommandResult>;

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function plistString(value: string): string {
  if (value.length === 0 || /[\0\r\n]/u.test(value)) {
    throw new TypeError('LaunchAgent value is invalid');
  }
  return `    <string>${xml(value)}</string>`;
}

export function buildLaunchAgentPlist(input: LaunchAgentPlistInput): string {
  if (!safeLabelPattern.test(input.label)) {
    throw new TypeError('LaunchAgent label is invalid');
  }
  const argumentsList = [input.nodePath, input.mainPath, 'run', '--shadow'];
  const environment = [
    ['IM_STEWARD_CONFIG_FILE', input.configFile],
    ['IM_STEWARD_STATE_DIR', input.stateDirectory],
    ['IM_STEWARD_MIGRATIONS_DIR', input.migrationsDirectory],
    ['HOME', input.homeDirectory],
    ['PATH', '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'],
  ] as const;
  const logs = join(input.stateDirectory, 'logs');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    plistString(input.label),
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...argumentsList.map(plistString),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    plistString(input.workingDirectory),
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...environment.flatMap(([key, value]) => [
      `    <key>${key}</key>`,
      plistString(value),
    ]),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>ThrottleInterval</key>',
    '  <integer>30</integer>',
    '  <key>StandardOutPath</key>',
    plistString(join(logs, 'runtime.jsonl')),
    '  <key>StandardErrorPath</key>',
    plistString(join(logs, 'runtime-error.jsonl')),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export class LaunchAgentManager {
  constructor(
    private readonly options: {
      draftPath: string;
      installedPath: string;
      configFile: string;
      label: string;
      uid: number;
      run: LaunchAgentCommandRunner;
    },
  ) {
    if (!safeLabelPattern.test(options.label)) {
      throw new TypeError('LaunchAgent label is invalid');
    }
    if (!Number.isSafeInteger(options.uid) || options.uid < 0) {
      throw new TypeError('LaunchAgent uid is invalid');
    }
  }

  generate(plist: string): {
    generated: true;
    plistSha256: string;
    configSha256: string;
  } {
    const config = readFileSync(this.options.configFile);
    atomicWrite(this.options.draftPath, plist);
    return {
      generated: true,
      plistSha256: sha256(plist),
      configSha256: sha256(config),
    };
  }

  async install(input: {
    reviewedPlistSha256: string;
    reviewedConfigSha256: string;
  }): Promise<{ installed: true; loaded: true }> {
    if (
      !sha256Pattern.test(input.reviewedPlistSha256) ||
      !sha256Pattern.test(input.reviewedConfigSha256)
    ) {
      throw new Error('review hashes are invalid');
    }
    const plist = readFileSync(this.options.draftPath, 'utf8');
    const config = readFileSync(this.options.configFile);
    if (sha256(plist) !== input.reviewedPlistSha256) {
      throw new Error('reviewed plist hash does not match');
    }
    if (sha256(config) !== input.reviewedConfigSha256) {
      throw new Error('reviewed config hash does not match');
    }
    atomicWrite(this.options.installedPath, plist);
    const domain = `gui/${this.options.uid}`;
    const bootstrap = await this.options.run('launchctl', [
      'bootstrap',
      domain,
      this.options.installedPath,
    ]);
    if (bootstrap.exitCode !== 0) {
      throw new Error('LaunchAgent bootstrap failed');
    }
    const kickstart = await this.options.run('launchctl', [
      'kickstart',
      `${domain}/${this.options.label}`,
    ]);
    if (kickstart.exitCode !== 0) {
      throw new Error('LaunchAgent kickstart failed');
    }
    return { installed: true, loaded: true };
  }

  async status(): Promise<{ installed: boolean; loaded: boolean }> {
    const installed = existsSync(this.options.installedPath);
    if (!installed) return { installed: false, loaded: false };
    const result = await this.options.run('launchctl', [
      'print',
      `gui/${this.options.uid}/${this.options.label}`,
    ]);
    return { installed: true, loaded: result.exitCode === 0 };
  }

  async uninstall(): Promise<{ installed: false; loaded: false }> {
    if (!existsSync(this.options.installedPath)) {
      return { installed: false, loaded: false };
    }
    const result = await this.options.run('launchctl', [
      'bootout',
      `gui/${this.options.uid}`,
      this.options.installedPath,
    ]);
    if (result.exitCode !== 0) {
      throw new Error('LaunchAgent bootout failed');
    }
    rmSync(this.options.installedPath);
    return { installed: false, loaded: false };
  }
}

export interface OperationalCheckSummary {
  larkIdentityValid: boolean;
  codexLoginValid: boolean;
  codexVersionBound: boolean;
  seatbeltSelfTestFresh: boolean;
  egressAllowlistValid: boolean;
  singleInstanceLeaseValid: boolean;
  runtimeWorkerConfigured: boolean;
}

export interface HealthSnapshot {
  healthy: boolean;
  pendingApprovalCount: number;
  overdueApprovalCount: number;
  alerts: string[];
}

export function writeHealthSnapshot(path: string, snapshot: HealthSnapshot): void {
  atomicWrite(path, `${JSON.stringify(snapshot)}\n`);
}

export function collectHealthSnapshot(
  database: SqliteDatabase,
  now: number,
  checks: OperationalCheckSummary,
): HealthSnapshot {
  const pending = database.prepare<[], { count: number }>(
    `SELECT COUNT(*) AS count FROM approvals WHERE state = 'pending'`,
  ).get()?.count ?? 0;
  const overdue = database.prepare<[number], { count: number }>(
    `SELECT COUNT(*) AS count FROM approvals
     WHERE state = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
  ).get(now)?.count ?? 0;
  const alerts: string[] = [];
  if (!checks.larkIdentityValid) alerts.push('lark_token_invalid_or_expired');
  if (!checks.codexLoginValid) alerts.push('codex_login_unavailable');
  if (!checks.codexVersionBound) alerts.push('codex_version_changed');
  if (!checks.seatbeltSelfTestFresh) alerts.push('seatbelt_selftest_stale');
  if (!checks.egressAllowlistValid) alerts.push('egress_allowlist_invalid');
  if (!checks.singleInstanceLeaseValid) alerts.push('instance_lease_invalid');
  if (!checks.runtimeWorkerConfigured) alerts.push('runtime_worker_unconfigured');
  if (overdue > 0) alerts.push('approval_backlog');
  return {
    healthy: alerts.length === 0,
    pendingApprovalCount: pending,
    overdueApprovalCount: overdue,
    alerts,
  };
}

export function cleanupExpiredState(
  database: SqliteDatabase,
  now: number,
): { deletedMessages: number } {
  expireOwnerClarifications(database, now);
  const deleted = database.prepare(
    'DELETE FROM messages WHERE retention_until <= ?',
  ).run(now).changes;
  return { deletedMessages: deleted };
}

export function rotateStructuredLogs(
  directory: string,
  now: number,
  options: {
    maxBytes: number;
    retentionMs: number;
    modifiedAt?: (path: string) => number;
  },
): { rotated: number; deleted: number } {
  if (!existsSync(directory)) return { rotated: 0, deleted: 0 };
  let rotated = 0;
  let deleted = 0;
  for (const name of ['runtime.jsonl', 'runtime-error.jsonl']) {
    const path = join(directory, name);
    if (existsSync(path) && statSync(path).size > options.maxBytes) {
      const prefix = name.slice(0, -'.jsonl'.length);
      renameSync(path, join(directory, `${prefix}.${now}.jsonl`));
      rotated += 1;
    }
  }
  const modifiedAt = options.modifiedAt ?? ((path: string) => statSync(path).mtimeMs);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (
      entry.isFile() &&
      /^(?:runtime|runtime-error)\.\d+\.jsonl$/u.test(entry.name)
    ) {
      const path = join(directory, entry.name);
      if (now - modifiedAt(path) > options.retentionMs) {
        rmSync(path);
        deleted += 1;
      }
    }
  }
  return { rotated, deleted };
}

export function applyKillSwitch(
  database: SqliteDatabase,
  now: number,
): { cancelledTasks: number; revokedGrants: number } {
  const apply = database.transaction(() => {
    const cancelledTasks = database.prepare(
      `UPDATE tasks SET state = 'CANCELLED'
       WHERE state LIKE 'AWAITING_%' OR state = 'NEEDS_INFO'`,
    ).run().changes;
    const revokedGrants = database.prepare(
      'UPDATE grants SET revoked = 1 WHERE revoked = 0',
    ).run().changes;
    database.prepare(
      `INSERT INTO settings (key, value, version)
       VALUES ('kill_switch', 'enabled', 1)
       ON CONFLICT(key) DO UPDATE SET
         value = 'enabled', version = settings.version + 1`,
    ).run();
    expireOwnerClarifications(database, now);
    return { cancelledTasks, revokedGrants };
  });
  const result = apply.immediate();
  appendAudit(
    database,
    { kind: 'operations.kill_switch', payload: result },
    now,
  );
  return result;
}

interface ShadowAcceptanceMarker {
  version: 1;
  status: 'active';
  startedAt: number;
  replyRowid: number;
  intentRowid: number;
  taskRowid: number;
}

export interface ShadowAcceptanceResult {
  passed: boolean;
  durationMs: number;
  sentReplies: number;
  executedIntents: number;
  nonShadowTasks: number;
  plaintextLogViolations: number;
  auditChainValid: boolean;
  operationalReady: boolean;
}

function maximumRowid(database: SqliteDatabase, table: 'replies' | 'intents' | 'tasks'): number {
  return database.prepare<[], { value: number }>(
    `SELECT COALESCE(MAX(rowid), 0) AS value FROM ${table}`,
  ).get()?.value ?? 0;
}

export function startShadowAcceptance(
  database: SqliteDatabase,
  now: number,
): void {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new TypeError('shadow acceptance timestamp is invalid');
  }
  const marker: ShadowAcceptanceMarker = {
    version: 1,
    status: 'active',
    startedAt: now,
    replyRowid: maximumRowid(database, 'replies'),
    intentRowid: maximumRowid(database, 'intents'),
    taskRowid: maximumRowid(database, 'tasks'),
  };
  database.prepare(
    `INSERT INTO settings (key, value, version)
     VALUES ('shadow_acceptance', ?, 1)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value, version = settings.version + 1`,
  ).run(JSON.stringify(marker));
  appendAudit(
    database,
    { kind: 'operations.shadow_acceptance_started', payload: { startedAt: now } },
    now,
  );
}

function parseShadowMarker(value: string): ShadowAcceptanceMarker {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('shadow acceptance marker is invalid');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    parsed.version !== 1 ||
    !('status' in parsed) ||
    parsed.status !== 'active' ||
    !('startedAt' in parsed) ||
    !Number.isSafeInteger(parsed.startedAt) ||
    !('replyRowid' in parsed) ||
    !Number.isSafeInteger(parsed.replyRowid) ||
    !('intentRowid' in parsed) ||
    !Number.isSafeInteger(parsed.intentRowid) ||
    !('taskRowid' in parsed) ||
    !Number.isSafeInteger(parsed.taskRowid)
  ) {
    throw new Error('shadow acceptance marker is invalid');
  }
  return parsed as unknown as ShadowAcceptanceMarker;
}

function bodyFieldViolation(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(bodyFieldViolation);
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, child]) => {
    if (['text', 'body', 'content'].includes(key.toLowerCase())) {
      return typeof child !== 'string' || !/^\[TEXT len=\d+\]$/u.test(child);
    }
    return bodyFieldViolation(child);
  });
}

function plaintextLogViolations(directory: string): number {
  if (!existsSync(directory)) return 0;
  let violations = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !/^(?:runtime|runtime-error)(?:\.\d+)?\.jsonl$/u.test(entry.name)
    ) {
      continue;
    }
    const path = join(directory, entry.name);
    if (statSync(path).size > 10 * 1024 * 1024) {
      violations += 1;
      continue;
    }
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line.length === 0) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (bodyFieldViolation(parsed)) violations += 1;
      } catch {
        violations += 1;
      }
    }
  }
  return violations;
}

export function finishShadowAcceptance(
  database: SqliteDatabase,
  input: {
    now: number;
    minimumDurationMs: number;
    logDirectory: string;
    operationalReady: boolean;
  },
): ShadowAcceptanceResult {
  if (
    !Number.isSafeInteger(input.now) ||
    !Number.isSafeInteger(input.minimumDurationMs) ||
    input.minimumDurationMs <= 0
  ) {
    throw new TypeError('shadow acceptance duration is invalid');
  }
  const setting = database.prepare<[], { value: string }>(
    `SELECT value FROM settings WHERE key = 'shadow_acceptance'`,
  ).get();
  if (setting === undefined) throw new Error('shadow acceptance was not started');
  const marker = parseShadowMarker(setting.value);
  const durationMs = input.now - marker.startedAt;
  const sentReplies = database.prepare<[number], { count: number }>(
    `SELECT COUNT(*) AS count FROM replies
     WHERE rowid > ? AND state = 'sent'`,
  ).get(marker.replyRowid)?.count ?? 0;
  const executedIntents = database.prepare<[number], { count: number }>(
    `SELECT COUNT(*) AS count FROM intents
     WHERE rowid > ? AND status IN ('executed', 'uncertain')`,
  ).get(marker.intentRowid)?.count ?? 0;
  const nonShadowTasks = database.prepare<[number], { count: number }>(
    `SELECT COUNT(*) AS count FROM tasks
     WHERE rowid > ? AND mode <> 'shadow'`,
  ).get(marker.taskRowid)?.count ?? 0;
  const logViolations = plaintextLogViolations(input.logDirectory);
  const auditChainValid = verifyChain(database).ok;
  const result: ShadowAcceptanceResult = {
    passed:
      durationMs >= input.minimumDurationMs &&
      sentReplies === 0 &&
      executedIntents === 0 &&
      nonShadowTasks === 0 &&
      logViolations === 0 &&
      auditChainValid &&
      input.operationalReady,
    durationMs,
    sentReplies,
    executedIntents,
    nonShadowTasks,
    plaintextLogViolations: logViolations,
    auditChainValid,
    operationalReady: input.operationalReady,
  };
  database.prepare(
    `UPDATE settings SET value = ?, version = version + 1
     WHERE key = 'shadow_acceptance'`,
  ).run(JSON.stringify({ version: 1, status: 'completed', result }));
  appendAudit(
    database,
    { kind: 'operations.shadow_acceptance_completed', payload: result },
    input.now,
  );
  return result;
}
