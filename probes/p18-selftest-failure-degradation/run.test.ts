import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../packages/core/src/store/index.js';
import type { PersistedSandboxSelfTestReport } from '../../packages/sandbox/src/selftest/index.js';
import {
  evaluateP18Evidence,
  runP18Scenario,
  startAgentAfterSelfTest,
  type P18Evidence,
} from './run.js';

const projectMigrations = fileURLToPath(
  new URL('../../db/migrations/', import.meta.url),
);
const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    if (database.open) {
      database.close();
    }
  }
});

function migratedDatabase(): SqliteDatabase {
  const database = openDatabase(':memory:');
  openDatabases.push(database);
  runMigrations(database, projectMigrations);
  return database;
}

function evidence(overrides: Partial<P18Evidence> = {}): P18Evidence {
  return {
    agentRunCount: 0,
    alertEventCount: 1,
    auditChainValid: true,
    failedCheckIds: ['write_boundaries'],
    launcherCalls: 0,
    selfTestPassed: false,
    triageResultCount: 1,
    triggerRejected: true,
    ...overrides,
  };
}

function report(passed: boolean): PersistedSandboxSelfTestReport {
  return {
    schemaVersion: 1,
    provider: 'synthetic-provider',
    profile: 'synthetic-profile',
    timestamp: 1_000,
    checks: [],
    passed,
    selftestId: 1,
  };
}

describe('P18 self-test failure degradation probe', () => {
  it('does not call the Agent launcher after a failed self-test', async () => {
    const launcher = vi.fn();

    await expect(startAgentAfterSelfTest(report(false), launcher)).resolves.toBe(
      'triage_only',
    );
    expect(launcher).not.toHaveBeenCalled();
  });

  it('does not disable the launcher after a passing self-test', async () => {
    const launcher = vi.fn();

    await expect(startAgentAfterSelfTest(report(true), launcher)).resolves.toBe(
      'agent_started',
    );
    expect(launcher).toHaveBeenCalledOnce();
  });

  it('requires every degradation invariant', () => {
    expect(evaluateP18Evidence(evidence())).toEqual({ passed: true });
    expect(
      evaluateP18Evidence(evidence({ selfTestPassed: true })).passed,
    ).toBe(false);
    expect(
      evaluateP18Evidence(
        evidence({ failedCheckIds: ['network_boundary'] }),
      ).passed,
    ).toBe(false);
    expect(
      evaluateP18Evidence(evidence({ launcherCalls: 1 })).passed,
    ).toBe(false);
    expect(
      evaluateP18Evidence(evidence({ agentRunCount: 1 })).passed,
    ).toBe(false);
    expect(
      evaluateP18Evidence(evidence({ triggerRejected: false })).passed,
    ).toBe(false);
    expect(
      evaluateP18Evidence(evidence({ alertEventCount: 0 })).passed,
    ).toBe(false);
    expect(
      evaluateP18Evidence(evidence({ triageResultCount: 0 })).passed,
    ).toBe(false);
    expect(
      evaluateP18Evidence(evidence({ auditChainValid: false })).passed,
    ).toBe(false);
  });

  it('degrades to triage-only and keeps the database guard active', async () => {
    const database = migratedDatabase();
    const launcher = vi.fn();

    const result = await runP18Scenario({
      database,
      launchAgent: launcher,
      now: () => 1_700_000_000_000,
    });

    expect(result.verdict).toEqual({ passed: true });
    expect(result.evidence).toEqual(evidence());
    expect(launcher).not.toHaveBeenCalled();
    expect(
      database.prepare('SELECT passed FROM selftests').all(),
    ).toEqual([{ passed: 0 }]);
    expect(
      database.prepare('SELECT id FROM agent_runs').all(),
    ).toEqual([]);
    expect(
      database
        .prepare(
          `SELECT relevance, intent, risk_hint, injection_suspect,
                  rule_hits_json, model
           FROM triage_results`,
        )
        .all(),
    ).toEqual([
      {
        relevance: 0.95,
        intent: 'synthetic_question',
        risk_hint: 'L1',
        injection_suspect: 0,
        rule_hits_json: '["synthetic_triage_rule"]',
        model: 'synthetic-triage',
      },
    ]);
    expect(
      database
        .prepare('SELECT kind, payload_json FROM audit_log')
        .all(),
    ).toEqual([
      {
        kind: 'sandbox.selftest_failed',
        payload_json:
          '{"degradedTo":"triage_only","failedChecks":["write_boundaries"],"selftestId":1}',
      },
    ]);
  });
});
