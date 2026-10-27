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
    async runOnce() {
      calls.push('run-once');
      return { active: true, cycleCompleted: true };
    },
    async run() {
      calls.push('run');
      return { stopped: true };
    },
  };
}

describe('executeCli', () => {
  it('routes doctor, migrate, run --once and run', async () => {
    const calls: string[] = [];
    const output: string[] = [];
    const appActions = actions(calls);

    expect(await executeCli(['doctor'], appActions, output.push.bind(output))).toBe(0);
    expect(await executeCli(['migrate'], appActions, output.push.bind(output))).toBe(0);
    expect(await executeCli(['run', '--once'], appActions, output.push.bind(output))).toBe(0);
    expect(await executeCli(['run'], appActions, output.push.bind(output))).toBe(0);
    expect(calls).toEqual(['doctor', 'migrate', 'run-once', 'run']);
    expect(output.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ ok: true, command: 'doctor' }),
      expect.objectContaining({ ok: true, command: 'migrate' }),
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
