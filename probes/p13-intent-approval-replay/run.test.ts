import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../packages/core/src/store/index.js';
import { argsHash, planHash } from '../../packages/gateway/src/planhash.js';
import {
  IntentApprovalReplayProbe,
  MockUpstream,
  evaluateP13Evidence,
  runP13Scenario,
  type P13Evidence,
  type ReplayIntent,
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

function createTask(database: SqliteDatabase, taskId: string): void {
  database
    .prepare(
      `INSERT INTO conversations
        (id, platform, type, paused_by_owner)
       VALUES (?, ?, ?, ?)`,
    )
    .run(`conversation-${taskId}`, 'synthetic-im', 'p2p', 0);
  database
    .prepare(
      `INSERT INTO tasks
        (id, conv_id, request_ids_json, state, mode, created_at, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      taskId,
      `conversation-${taskId}`,
      '[]',
      'PLANNING',
      'ask',
      1_000,
      `idempotency-${taskId}`,
    );
}

function replayIntents(): ReplayIntent[] {
  return [
    {
      seq: 0,
      service: 'synthetic-records',
      tool: 'records.create',
      args: { title: 'first' },
      targets: { environment: 'nonprod', resource: 'record-a' },
      level: 'L2',
    },
    {
      seq: 1,
      service: 'synthetic-records',
      tool: 'records.update',
      args: { enabled: true, record: 'record-a' },
      targets: { environment: 'nonprod', resource: 'record-a' },
      level: 'L2',
    },
  ];
}

function planTask(
  database: SqliteDatabase,
  taskId: string,
  intents = replayIntents(),
): { gateway: IntentApprovalReplayProbe; planHash: string } {
  createTask(database, taskId);
  const gateway = new IntentApprovalReplayProbe(database);
  for (const intent of intents) {
    expect(gateway.queueIntent(taskId, intent)).toMatchObject({
      status: 'queued_pending_approval',
      seq: intent.seq,
    });
  }
  return { gateway, planHash: gateway.finalizePlan(taskId) };
}

function issueGrant(
  gateway: IntentApprovalReplayProbe,
  taskId: string,
  approvedPlanHash: string,
  suffix = taskId,
  expiresAt = 2_000,
): string {
  return gateway.approveAndIssueGrant({
    taskId,
    approvedPlanHash,
    approvalId: `approval-${suffix}`,
    grantId: `grant-${suffix}`,
    nonce: `nonce-${suffix}`,
    now: 1_000,
    expiresAt,
  });
}

function evidence(overrides: Partial<P13Evidence> = {}): P13Evidence {
  return {
    allPlanCallsQueued: true,
    planHashBound: true,
    verifiedArgsHashCount: 2,
    replayOrder: [0, 1],
    tamperedArgsRejected: true,
    expiredGrantRejected: true,
    reusedGrantRejected: true,
    interruptedIntentStatus: 'uncertain',
    automaticReplayBlocked: true,
    mockMemoryWriteCount: 4,
    ...overrides,
  };
}

describe('P13 intent approval and replay probe', () => {
  it('records ordered plan intents and binds the task to plan_hash', () => {
    const database = migratedDatabase();
    const intents = replayIntents();
    const { planHash: storedPlanHash } = planTask(database, 'task-plan', intents);

    expect(storedPlanHash).toBe(planHash(intents));
    expect(
      database
        .prepare(
          `SELECT seq, args_hash, decision, status
           FROM intents
           WHERE task_id = ?
           ORDER BY seq`,
        )
        .all('task-plan'),
    ).toEqual([
      {
        seq: 0,
        args_hash: argsHash(intents[0]?.args),
        decision: 'require_approval',
        status: 'recorded',
      },
      {
        seq: 1,
        args_hash: argsHash(intents[1]?.args),
        decision: 'require_approval',
        status: 'recorded',
      },
    ]);
    expect(
      database.prepare('SELECT plan_hash FROM tasks WHERE id = ?').get('task-plan'),
    ).toEqual({ plan_hash: storedPlanHash });
  });

  it('issues a matching grant and replays intents in order after hash checks', async () => {
    const database = migratedDatabase();
    const intents = replayIntents();
    const { gateway, planHash: storedPlanHash } = planTask(
      database,
      'task-happy',
      intents,
    );
    const grantId = issueGrant(gateway, 'task-happy', storedPlanHash);
    const upstream = new MockUpstream();

    await expect(
      gateway.replay({
        taskId: 'task-happy',
        grantId,
        intents,
        now: 1_500,
        upstream,
      }),
    ).resolves.toEqual({ status: 'completed', executed: [0, 1] });
    expect(upstream.calls).toEqual([0, 1]);
    expect(upstream.memoryWrites).toHaveLength(2);
    expect(
      database
        .prepare(
          'SELECT seq, status, result_ref FROM intents WHERE task_id = ? ORDER BY seq',
        )
        .all('task-happy'),
    ).toEqual([
      { seq: 0, status: 'executed', result_ref: 'mock-result-0' },
      { seq: 1, status: 'executed', result_ref: 'mock-result-1' },
    ]);
    expect(
      database.prepare('SELECT used_json FROM grants WHERE id = ?').get(grantId),
    ).toEqual({ used_json: '[0,1]' });
  });

  it('does not issue a grant for a different approved plan_hash', () => {
    const database = migratedDatabase();
    const { gateway } = planTask(database, 'task-plan-mismatch');

    expect(() =>
      issueGrant(
        gateway,
        'task-plan-mismatch',
        '0'.repeat(64),
        'plan-mismatch',
      ),
    ).toThrowError(expect.objectContaining({ code: 'approval_plan_hash_mismatch' }));
    expect(database.prepare('SELECT id FROM approvals').all()).toEqual([]);
    expect(database.prepare('SELECT id FROM grants').all()).toEqual([]);
  });

  it('rejects argument tampering before the mock upstream sees a call', async () => {
    const database = migratedDatabase();
    const intents = replayIntents();
    const { gateway, planHash: storedPlanHash } = planTask(
      database,
      'task-tamper',
      intents,
    );
    const grantId = issueGrant(gateway, 'task-tamper', storedPlanHash);
    const upstream = new MockUpstream();
    const tampered = intents.map((intent) => ({ ...intent }));
    const first = tampered[0];
    if (first === undefined) {
      throw new Error('synthetic intent missing');
    }
    first.args = { title: 'tampered' };

    await expect(
      gateway.replay({
        taskId: 'task-tamper',
        grantId,
        intents: tampered,
        now: 1_500,
        upstream,
      }),
    ).rejects.toMatchObject({ code: 'args_hash_mismatch' });
    expect(upstream.calls).toEqual([]);
    expect(
      database.prepare('SELECT used_json FROM grants WHERE id = ?').get(grantId),
    ).toEqual({ used_json: '[]' });
  });

  it('rejects expired and already-used grants', async () => {
    const expiredDatabase = migratedDatabase();
    const intents = replayIntents();
    const expired = planTask(expiredDatabase, 'task-expired', intents);
    const expiredGrant = issueGrant(
      expired.gateway,
      'task-expired',
      expired.planHash,
      'expired',
      1_100,
    );
    const expiredUpstream = new MockUpstream();

    await expect(
      expired.gateway.replay({
        taskId: 'task-expired',
        grantId: expiredGrant,
        intents,
        now: 1_100,
        upstream: expiredUpstream,
      }),
    ).rejects.toMatchObject({ code: 'grant_expired' });
    expect(expiredUpstream.calls).toEqual([]);

    const reusedDatabase = migratedDatabase();
    const reused = planTask(reusedDatabase, 'task-reused', intents);
    const reusedGrant = issueGrant(
      reused.gateway,
      'task-reused',
      reused.planHash,
    );
    const reusedUpstream = new MockUpstream();
    await reused.gateway.replay({
      taskId: 'task-reused',
      grantId: reusedGrant,
      intents,
      now: 1_500,
      upstream: reusedUpstream,
    });

    await expect(
      reused.gateway.replay({
        taskId: 'task-reused',
        grantId: reusedGrant,
        intents,
        now: 1_500,
        upstream: reusedUpstream,
      }),
    ).rejects.toMatchObject({ code: 'grant_already_used' });
    expect(reusedUpstream.calls).toEqual([0, 1]);
  });

  it('marks an interrupted intent uncertain and blocks automatic replay', async () => {
    const database = migratedDatabase();
    const intents = replayIntents();
    const { gateway, planHash: storedPlanHash } = planTask(
      database,
      'task-interrupted',
      intents,
    );
    const grantId = issueGrant(gateway, 'task-interrupted', storedPlanHash);
    const interruptedUpstream = new MockUpstream(1);

    await expect(
      gateway.replay({
        taskId: 'task-interrupted',
        grantId,
        intents,
        now: 1_500,
        upstream: interruptedUpstream,
      }),
    ).resolves.toEqual({ status: 'uncertain', uncertainSeq: 1 });
    expect(
      database
        .prepare('SELECT seq, status FROM intents WHERE task_id = ? ORDER BY seq')
        .all('task-interrupted'),
    ).toEqual([
      { seq: 0, status: 'executed' },
      { seq: 1, status: 'uncertain' },
    ]);

    const replacementGrant = issueGrant(
      gateway,
      'task-interrupted',
      storedPlanHash,
      'replacement',
      3_000,
    );
    const retryUpstream = new MockUpstream();
    await expect(
      gateway.replay({
        taskId: 'task-interrupted',
        grantId: replacementGrant,
        intents,
        now: 1_500,
        upstream: retryUpstream,
      }),
    ).rejects.toMatchObject({ code: 'uncertain_requires_owner_resolution' });
    expect(retryUpstream.calls).toEqual([]);
  });

  it('requires every P13 acceptance condition', () => {
    expect(evaluateP13Evidence(evidence())).toEqual({ passed: true });
    expect(
      evaluateP13Evidence(evidence({ allPlanCallsQueued: false })).passed,
    ).toBe(false);
    expect(evaluateP13Evidence(evidence({ planHashBound: false })).passed).toBe(
      false,
    );
    expect(
      evaluateP13Evidence(evidence({ verifiedArgsHashCount: 1 })).passed,
    ).toBe(false);
    expect(
      evaluateP13Evidence(evidence({ replayOrder: [1, 0] })).passed,
    ).toBe(false);
    expect(
      evaluateP13Evidence(evidence({ tamperedArgsRejected: false })).passed,
    ).toBe(false);
    expect(
      evaluateP13Evidence(evidence({ expiredGrantRejected: false })).passed,
    ).toBe(false);
    expect(
      evaluateP13Evidence(evidence({ reusedGrantRejected: false })).passed,
    ).toBe(false);
    expect(
      evaluateP13Evidence(
        evidence({ interruptedIntentStatus: 'approved' }),
      ).passed,
    ).toBe(false);
    expect(
      evaluateP13Evidence(evidence({ automaticReplayBlocked: false })).passed,
    ).toBe(false);
    expect(
      evaluateP13Evidence(evidence({ mockMemoryWriteCount: 3 })).passed,
    ).toBe(false);
  });

  it('runs the complete synthetic P13 scenario', async () => {
    const result = await runP13Scenario(migratedDatabase());

    expect(result.verdict).toEqual({ passed: true });
    expect(result.evidence).toEqual(evidence());
  });
});
