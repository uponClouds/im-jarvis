import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { appendAudit, verifyChain } from '../../core/src/audit/index.js';
import {
  openDatabase,
  runMigrations,
} from '../../core/src/store/index.js';
import {
  LaunchAgentManager,
  applyKillSwitch,
  buildLaunchAgentPlist,
  cleanupExpiredState,
  collectHealthSnapshot,
  rotateStructuredLogs,
  finishShadowAcceptance,
  startShadowAcceptance,
} from './operations.js';

const migrations = fileURLToPath(
  new URL('../../../db/migrations/', import.meta.url),
);
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'im-steward-operations-'));
  temporaryDirectories.push(directory);
  return directory;
}

describe('LaunchAgent operations', () => {
  it('renders a shadow-only plist without sudo or secret material', () => {
    const plist = buildLaunchAgentPlist({
      label: 'com.synthetic.im-steward',
      nodePath: '/synthetic/bin/node',
      mainPath: '/synthetic/app/main.js',
      workingDirectory: '/synthetic/app',
      configFile: '/synthetic/config/config.yaml',
      stateDirectory: '/synthetic/state',
      migrationsDirectory: '/synthetic/app/db/migrations',
      homeDirectory: '/synthetic/home',
    });

    expect(plist).toContain('<string>--shadow</string>');
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).not.toContain('sudo');
    expect(plist).not.toMatch(/token|password|authorization/iu);
    expect(plist).not.toContain('IM_STEWARD_CODEX_HOME');
    expect(plist).not.toContain('IM_STEWARD_LARK_PROFILE');
  });

  it('generates a draft only, then requires both reviewed hashes to install', async () => {
    const root = temporaryDirectory();
    const draftPath = join(root, 'state', 'launch-agent', 'draft.plist');
    const installedPath = join(root, 'Library', 'LaunchAgents', 'agent.plist');
    const configFile = join(root, 'config.yaml');
    writeFileSync(configFile, 'version: 4\nactive_profile: mac-local\n', 'utf8');
    const run = vi.fn(async () => ({ exitCode: 0 }));
    const manager = new LaunchAgentManager({
      draftPath,
      installedPath,
      configFile,
      label: 'com.synthetic.im-steward',
      uid: 501,
      run,
    });

    const generated = manager.generate('<plist>synthetic</plist>');
    expect(generated.generated).toBe(true);
    expect(existsSync(draftPath)).toBe(true);
    expect(existsSync(installedPath)).toBe(false);
    expect(statSync(draftPath).mode & 0o777).toBe(0o600);

    await expect(
      manager.install({
        reviewedPlistSha256: '0'.repeat(64),
        reviewedConfigSha256: generated.configSha256,
      }),
    ).rejects.toThrow('reviewed plist hash does not match');
    expect(run).not.toHaveBeenCalled();

    await expect(
      manager.install({
        reviewedPlistSha256: generated.plistSha256,
        reviewedConfigSha256: generated.configSha256,
      }),
    ).resolves.toEqual({ installed: true, loaded: true });
    expect(readFileSync(installedPath, 'utf8')).toBe('<plist>synthetic</plist>');
    expect(run).toHaveBeenCalledWith('launchctl', [
      'bootstrap',
      'gui/501',
      installedPath,
    ]);
    expect(JSON.stringify(run.mock.calls)).not.toContain('sudo');
  });

  it('reports status and uninstalls only the exact user agent path', async () => {
    const root = temporaryDirectory();
    const draftPath = join(root, 'draft.plist');
    const installedPath = join(root, 'Library', 'LaunchAgents', 'agent.plist');
    const configFile = join(root, 'config.yaml');
    mkdirSync(join(root, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(configFile, 'synthetic config', 'utf8');
    writeFileSync(installedPath, '<plist/>', 'utf8');
    const run = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 0 })
      .mockResolvedValueOnce({ exitCode: 0 });
    const manager = new LaunchAgentManager({
      draftPath,
      installedPath,
      configFile,
      label: 'com.synthetic.im-steward',
      uid: 501,
      run,
    });

    await expect(manager.status()).resolves.toEqual({ installed: true, loaded: true });
    await expect(manager.uninstall()).resolves.toEqual({ installed: false, loaded: false });
    expect(existsSync(installedPath)).toBe(false);
    expect(run).toHaveBeenLastCalledWith('launchctl', [
      'bootout',
      'gui/501',
      installedPath,
    ]);
  });
});

describe('operational health and retention', () => {
  it('reports only aggregate alerts and detects approval backlog/self-test failure', () => {
    const database = openDatabase(':memory:');
    runMigrations(database, migrations);
    database.prepare(
      `INSERT INTO conversations (id, platform, type, paused_by_owner)
       VALUES ('conversation-1', 'synthetic-im', 'p2p', 0)`,
    ).run();
    database.prepare(
      `INSERT INTO tasks
        (id, conv_id, request_ids_json, state, mode, created_at, idempotency_key)
       VALUES ('task-1', 'conversation-1', '[]', 'AWAITING_ACTION_APPROVAL',
               'shadow', 1000, 'task-key-1')`,
    ).run();
    database.prepare(
      `INSERT INTO approvals
        (id, task_id, kind, state, nonce, policy_version, expires_at)
       VALUES ('approval-1', 'task-1', 'action', 'pending', 'nonce-1',
               'policy-v1', 1500)`,
    ).run();
    database.prepare(
      `INSERT INTO selftests (ts, provider, profile, results_json, passed)
       VALUES (1000, 'seatbelt', 'profile-binding', '{}', 0)`,
    ).run();

    expect(collectHealthSnapshot(database, 2_000, {
      larkIdentityValid: false,
      codexLoginValid: true,
      codexVersionBound: true,
      seatbeltSelfTestFresh: false,
      egressAllowlistValid: true,
      singleInstanceLeaseValid: true,
      runtimeWorkerConfigured: true,
    })).toEqual({
      healthy: false,
      pendingApprovalCount: 1,
      overdueApprovalCount: 1,
      alerts: [
        'lark_token_invalid_or_expired',
        'seatbelt_selftest_stale',
        'approval_backlog',
      ],
    });
  });

  it('blocks release health when the production runtime worker is absent', () => {
    const database = openDatabase(':memory:');
    runMigrations(database, migrations);

    expect(collectHealthSnapshot(database, 2_000, {
      larkIdentityValid: true,
      codexLoginValid: true,
      codexVersionBound: true,
      seatbeltSelfTestFresh: true,
      egressAllowlistValid: true,
      singleInstanceLeaseValid: true,
      runtimeWorkerConfigured: false,
    })).toEqual({
      healthy: false,
      pendingApprovalCount: 0,
      overdueApprovalCount: 0,
      alerts: ['runtime_worker_unconfigured'],
    });
  });

  it('accepts a complete shadow window only with zero sends, writes and plaintext logs', () => {
    const database = openDatabase(':memory:');
    runMigrations(database, migrations);
    const logs = temporaryDirectory();
    writeFileSync(
      join(logs, 'runtime.jsonl'),
      `${JSON.stringify({ ok: true, command: 'run', result: { active: true } })}\n`,
      'utf8',
    );

    startShadowAcceptance(database, 1_000);
    expect(
      finishShadowAcceptance(database, {
        now: 9_000,
        minimumDurationMs: 8_000,
        logDirectory: logs,
        operationalReady: true,
      }),
    ).toEqual({
      passed: true,
      durationMs: 8_000,
      sentReplies: 0,
      executedIntents: 0,
      nonShadowTasks: 0,
      plaintextLogViolations: 0,
      auditChainValid: true,
      operationalReady: true,
    });
  });

  it('fails a shadow window for a send, an executed intent or a plaintext log line', () => {
    const database = openDatabase(':memory:');
    runMigrations(database, migrations);
    const logs = temporaryDirectory();
    writeFileSync(join(logs, 'runtime.jsonl'), 'unstructured private line\n', 'utf8');
    startShadowAcceptance(database, 1_000);
    database.prepare(
      `INSERT INTO conversations (id, platform, type, paused_by_owner)
       VALUES ('conversation-1', 'synthetic-im', 'p2p', 0)`,
    ).run();
    database.prepare(
      `INSERT INTO tasks
        (id, conv_id, request_ids_json, state, mode, created_at, idempotency_key)
       VALUES ('task-1', 'conversation-1', '[]', 'DONE', 'ask', 2000,
               'task-key-1')`,
    ).run();
    database.prepare(
      `INSERT INTO intents
        (task_id, seq, service, tool, args_json, args_hash, targets_json,
         level, decision, status)
       VALUES ('task-1', 0, 'synthetic', 'write', '{}', ?, '{}', 'L1',
               'allow', 'executed')`,
    ).run('a'.repeat(64));
    database.prepare(
      `INSERT INTO replies (id, task_id, state, sent_as, sent_msg_id)
       VALUES ('reply-1', 'task-1', 'sent', 'owner', 'message-1')`,
    ).run();

    expect(
      finishShadowAcceptance(database, {
        now: 9_000,
        minimumDurationMs: 8_000,
        logDirectory: logs,
        operationalReady: true,
      }),
    ).toMatchObject({
      passed: false,
      sentReplies: 1,
      executedIntents: 1,
      nonShadowTasks: 1,
      plaintextLogViolations: 1,
    });
  });

  it('cleans expired message data while preserving the audit hash chain', () => {
    const database = openDatabase(':memory:');
    runMigrations(database, migrations);
    database.prepare(
      `INSERT INTO messages
        (platform, msg_id, conv_id, sender_id, text, ts, via, ingested_at,
         retention_until)
       VALUES ('synthetic-im', 'message-1', 'conversation-1', 'sender-1',
               'synthetic body', 100, 'poll', 100, 900),
              ('synthetic-im', 'message-2', 'conversation-1', 'sender-2',
               'retained body', 200, 'poll', 200, 3000)`,
    ).run();
    database.exec(`INSERT INTO conversations (id,platform,type) VALUES ('conversation-1','lark','group');
      INSERT INTO tasks (id,conv_id,request_ids_json,state,mode,created_at,idempotency_key)
      VALUES ('task-info','conversation-1','[]','NEEDS_INFO','ask',100,'info-key');
      INSERT INTO owner_clarifications (id,task_id,nonce,request_json,question,request_hash,answer,state,created_at,expires_at,retention_until)
      VALUES ('info-1','task-info','nonce-info','{"messages":[]}','private-question','hash','private-answer','answered',100,800,900)`);
    appendAudit(database, { kind: 'synthetic.event', payload: { count: 2 } }, 500);

    expect(cleanupExpiredState(database, 1_000)).toEqual({ deletedMessages: 1 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({
      count: 1,
    });
    expect(verifyChain(database).ok).toBe(true);
    expect(database.prepare('SELECT request_json,question,answer,state FROM owner_clarifications').get())
      .toEqual({ request_json: '{}', question: '', answer: null, state: 'expired' });
  });

  it('rotates structured logs and removes only expired rotated files', () => {
    const directory = temporaryDirectory();
    const active = join(directory, 'runtime.jsonl');
    const old = join(directory, 'runtime.100.jsonl');
    writeFileSync(active, '{"ok":true}\n'.repeat(10), 'utf8');
    writeFileSync(old, '{"old":true}\n', 'utf8');

    const result = rotateStructuredLogs(directory, 10_000, {
      maxBytes: 10,
      retentionMs: 5_000,
      modifiedAt: (path) => path === old ? 1_000 : 10_000,
    });

    expect(result.rotated).toBe(1);
    expect(result.deleted).toBe(1);
    expect(existsSync(active)).toBe(false);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(directory, 'runtime.10000.jsonl'))).toBe(true);
  });

  it('atomically enables the kill switch without changing UNCERTAIN tasks', () => {
    const database = openDatabase(':memory:');
    runMigrations(database, migrations);
    database.prepare(
      `INSERT INTO conversations (id, platform, type, paused_by_owner)
       VALUES ('conversation-1', 'synthetic-im', 'p2p', 0)`,
    ).run();
    for (const [id, state] of [
      ['task-awaiting', 'AWAITING_ACTION_APPROVAL'],
      ['task-info', 'NEEDS_INFO'],
      ['task-uncertain', 'UNCERTAIN'],
    ] as const) {
      database.prepare(
        `INSERT INTO tasks
          (id, conv_id, request_ids_json, state, mode, created_at, idempotency_key)
         VALUES (?, 'conversation-1', '[]', ?, 'ask', 1000, ?)`,
      ).run(id, state, `${id}-key`);
    }
    database.prepare(
      `INSERT INTO grants (id, task_id, plan_hash, expires_at, used_json, revoked)
       VALUES ('grant-1', 'task-awaiting', ?, 9000, '[]', 0)`,
    ).run('a'.repeat(64));

    expect(applyKillSwitch(database, 2_000)).toEqual({
      cancelledTasks: 2,
      revokedGrants: 1,
    });
    expect(database.prepare('SELECT id, state FROM tasks ORDER BY id').all()).toEqual([
      { id: 'task-awaiting', state: 'CANCELLED' },
      { id: 'task-info', state: 'CANCELLED' },
      { id: 'task-uncertain', state: 'UNCERTAIN' },
    ]);
    expect(database.prepare(
      `SELECT value FROM settings WHERE key = 'kill_switch'`,
    ).get()).toEqual({ value: 'enabled' });
    expect(verifyChain(database).ok).toBe(true);
  });
});
