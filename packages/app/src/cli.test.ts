import { describe, expect, it } from 'vitest';

import { executeCli, type AppActions } from './cli.js';

function actions(calls: string[]): AppActions {
  return {
    async doctor() {
      calls.push('doctor');
      return { configValid: true, databaseReady: true, auditChainValid: true };
    },
    async migrate() {
      calls.push('migrate');
      return { appliedMigrations: 1 };
    },
    async selftest() {
      calls.push('selftest');
      return { passed: true as const, selftestId: 7 };
    },
    async runOnce() {
      calls.push('run-once');
      return { active: true, cycleCompleted: true };
    },
    async run() {
      calls.push('run');
      return { stopped: true };
    },
    async health() {
      calls.push('health');
      return { healthy: true, pendingApprovalCount: 0, overdueApprovalCount: 0, alerts: [] };
    },
    async cleanup() {
      calls.push('cleanup');
      return { deletedMessages: 0, rotatedLogs: 0, deletedLogs: 0 };
    },
    async killSwitch() {
      calls.push('kill-switch');
      return { cancelledTasks: 0, revokedGrants: 0 };
    },
    async launchAgentGenerate() {
      calls.push('launch-agent-generate');
      return {
        generated: true as const,
        plistSha256: 'a'.repeat(64),
        configSha256: 'b'.repeat(64),
      };
    },
    async launchAgentInstall(plistSha256, configSha256) {
      calls.push(`launch-agent-install:${plistSha256}:${configSha256}`);
      return { installed: true as const, loaded: true as const };
    },
    async launchAgentUninstall() {
      calls.push('launch-agent-uninstall');
      return { installed: false as const, loaded: false as const };
    },
    async launchAgentStatus() {
      calls.push('launch-agent-status');
      return { installed: false, loaded: false };
    },
    async shadowAcceptanceStart() {
      calls.push('shadow-acceptance-start');
      return { started: true as const, startedAt: 1_000 };
    },
    async shadowAcceptanceFinish() {
      calls.push('shadow-acceptance-finish');
      return {
        passed: true,
        durationMs: 10_000,
        sentReplies: 0,
        executedIntents: 0,
        nonShadowTasks: 0,
        plaintextLogViolations: 0,
        auditChainValid: true,
        operationalReady: true,
      };
    },
  };
}

describe('executeCli', () => {
  it('routes doctor, migrate, selftest, run --once and run', async () => {
    const calls: string[] = [];
    const output: string[] = [];
    const appActions = actions(calls);

    expect(await executeCli(['doctor'], appActions, output.push.bind(output))).toBe(0);
    expect(await executeCli(['migrate'], appActions, output.push.bind(output))).toBe(0);
    expect(await executeCli(['selftest'], appActions, output.push.bind(output))).toBe(0);
    expect(await executeCli(['run', '--once'], appActions, output.push.bind(output))).toBe(0);
    expect(await executeCli(['run'], appActions, output.push.bind(output))).toBe(0);
    expect(calls).toEqual(['doctor', 'migrate', 'selftest', 'run-once', 'run']);
    expect(output.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ ok: true, command: 'doctor' }),
      expect.objectContaining({ ok: true, command: 'migrate' }),
      expect.objectContaining({ ok: true, command: 'selftest' }),
      expect.objectContaining({ ok: true, command: 'run --once' }),
      expect.objectContaining({ ok: true, command: 'run' }),
    ]);
  });

  it('rejects unknown arguments without invoking an action', async () => {
    const calls: string[] = [];
    const output: string[] = [];
    expect(
      await executeCli(['run', '--unsafe'], actions(calls), output.push.bind(output)),
    ).toBe(2);
    expect(calls).toEqual([]);
    expect(JSON.parse(output[0] ?? '{}')).toEqual({
      ok: false,
      error: 'usage',
    });
  });

  it('accepts the package-manager argument separator', async () => {
    const calls: string[] = [];
    const output: string[] = [];
    expect(
      await executeCli(['--', 'doctor'], actions(calls), output.push.bind(output)),
    ).toBe(0);
    expect(calls).toEqual(['doctor']);
  });

  it('supports explicit shadow runs and all C09 owner operations', async () => {
    const calls: string[] = [];
    const output: string[] = [];
    const appActions = actions(calls);
    const plistHash = 'a'.repeat(64);
    const configHash = 'b'.repeat(64);

    for (const command of [
      ['run', '--shadow'],
      ['run', '--ask'],
      ['run', '--auto'],
      ['run', '--once', '--shadow'],
      ['run', '--once', '--ask'],
      ['run', '--once', '--auto'],
      ['health'],
      ['cleanup'],
      ['kill-switch'],
      ['launch-agent', 'generate'],
      ['launch-agent', 'status'],
      ['launch-agent', 'uninstall'],
      ['shadow-acceptance', 'start'],
      ['shadow-acceptance', 'finish'],
      [
        'launch-agent',
        'install',
        '--reviewed-plist-sha256',
        plistHash,
        '--reviewed-config-sha256',
        configHash,
      ],
    ]) {
      expect(await executeCli(command, appActions, output.push.bind(output))).toBe(0);
    }

    expect(calls).toEqual([
      'run',
      'run',
      'run',
      'run-once',
      'run-once',
      'run-once',
      'health',
      'cleanup',
      'kill-switch',
      'launch-agent-generate',
      'launch-agent-status',
      'launch-agent-uninstall',
      'shadow-acceptance-start',
      'shadow-acceptance-finish',
      `launch-agent-install:${plistHash}:${configHash}`,
    ]);
  });

  it('requires both review hashes before a LaunchAgent install', async () => {
    const calls: string[] = [];
    const output: string[] = [];
    expect(
      await executeCli(
        ['launch-agent', 'install', '--reviewed-plist-sha256', 'a'.repeat(64)],
        actions(calls),
        output.push.bind(output),
      ),
    ).toBe(2);
    expect(calls).toEqual([]);
  });

  it('does not expose thrown error messages', async () => {
    const output: string[] = [];
    const failing = actions([]);
    failing.doctor = async () => {
      throw new Error('synthetic secret must not be printed');
    };
    expect(await executeCli(['doctor'], failing, output.push.bind(output))).toBe(1);
    expect(output[0]).toBe('{"ok":false,"command":"doctor","error":"command_failed"}');
    expect(output[0]).not.toContain('synthetic secret');
  });
});
