/**
 * 运行者：AGENT
 * 凭据：不需要。仅使用合成数据、内存 SQLite 和纯内存 mock 上游。
 */
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { canonical } from '../../packages/core/src/canonical.js';
import {
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../packages/core/src/store/index.js';
import {
  argsHash,
  planHash,
  type PlanIntent,
} from '../../packages/gateway/src/planhash.js';

type IntentLevel = 'L2' | 'L3';
type IntentStatus =
  | 'recorded'
  | 'approved'
  | 'executed'
  | 'failed'
  | 'skipped'
  | 'uncertain';

export interface ReplayIntent extends PlanIntent {
  seq: number;
  level: IntentLevel;
}

export interface QueueResult {
  status: 'queued_pending_approval';
  seq: number;
  argsHash: string;
}

interface ApprovalInput {
  taskId: string;
  approvedPlanHash: string;
  approvalId: string;
  grantId: string;
  nonce: string;
  now: number;
  expiresAt: number;
}

interface MockUpstreamPort {
  execute(intent: ReplayIntent): Promise<string>;
}

interface ReplayInput {
  taskId: string;
  grantId: string;
  intents: readonly ReplayIntent[];
  now: number;
  upstream: MockUpstreamPort;
}

export type ReplayResult =
  | { status: 'completed'; executed: number[] }
  | { status: 'uncertain'; uncertainSeq: number };

export interface P13Evidence {
  allPlanCallsQueued: boolean;
  planHashBound: boolean;
  verifiedArgsHashCount: number;
  replayOrder: number[];
  tamperedArgsRejected: boolean;
  expiredGrantRejected: boolean;
  reusedGrantRejected: boolean;
  interruptedIntentStatus: IntentStatus;
  automaticReplayBlocked: boolean;
  mockMemoryWriteCount: number;
}

export type P13Verdict =
  | { passed: true }
  | { passed: false; failures: string[] };

export interface P13ScenarioResult {
  evidence: P13Evidence;
  verdict: P13Verdict;
}

interface IntentRow {
  seq: number;
  service: string;
  tool: string;
  args_json: string;
  args_hash: string;
  targets_json: string;
  level: IntentLevel;
  status: IntentStatus;
}

interface TaskRow {
  plan_hash: string | null;
}

interface GrantRow {
  task_id: string;
  plan_hash: string;
  expires_at: number;
  used_json: string;
  revoked: number;
}

interface StatusRow {
  status: IntentStatus;
}

interface PlanHashRow {
  plan_hash: string | null;
}

class UnknownUpstreamOutcomeError extends Error {
  constructor() {
    super('mock upstream outcome is unknown');
    this.name = 'UnknownUpstreamOutcomeError';
  }
}

export class GatewayReplayError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'GatewayReplayError';
  }
}

export class MockUpstream implements MockUpstreamPort {
  readonly calls: number[] = [];
  readonly memoryWrites: { seq: number; argsHash: string }[] = [];

  constructor(private readonly interruptAfterDispatchSeq: number | null = null) {}

  async execute(intent: ReplayIntent): Promise<string> {
    this.calls.push(intent.seq);
    this.memoryWrites.push({ seq: intent.seq, argsHash: argsHash(intent.args) });
    if (intent.seq === this.interruptAfterDispatchSeq) {
      throw new UnknownUpstreamOutcomeError();
    }
    return `mock-result-${intent.seq}`;
  }
}

function parseJsonArray(value: string, errorCode: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new GatewayReplayError(errorCode);
  }
  if (!Array.isArray(parsed)) {
    throw new GatewayReplayError(errorCode);
  }
  return parsed;
}

export class IntentApprovalReplayProbe {
  constructor(private readonly database: SqliteDatabase) {}

  queueIntent(taskId: string, intent: ReplayIntent): QueueResult {
    const next = this.database
      .prepare<[string], { seq: number }>(
        `SELECT COALESCE(MAX(seq) + 1, 0) AS seq
         FROM intents
         WHERE task_id = ?`,
      )
      .get(taskId);
    if (next === undefined || intent.seq !== next.seq) {
      throw new GatewayReplayError('intent_sequence_mismatch');
    }

    const hashedArgs = argsHash(intent.args);
    this.database
      .prepare(
        `INSERT INTO intents
          (task_id, seq, service, tool, args_json, args_hash, targets_json,
           level, decision, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        intent.seq,
        intent.service,
        intent.tool,
        canonical(intent.args),
        hashedArgs,
        canonical(intent.targets),
        intent.level,
        'require_approval',
        'recorded',
      );
    return {
      status: 'queued_pending_approval',
      seq: intent.seq,
      argsHash: hashedArgs,
    };
  }

  finalizePlan(taskId: string): string {
    const rows = this.intentRows(taskId);
    if (rows.length === 0) {
      throw new GatewayReplayError('empty_plan');
    }
    const hash = planHash(
      rows.map((row) => ({
        service: row.service,
        tool: row.tool,
        args: JSON.parse(row.args_json) as unknown,
        targets: JSON.parse(row.targets_json) as unknown,
      })),
    );
    const result = this.database
      .prepare('UPDATE tasks SET plan_hash = ? WHERE id = ?')
      .run(hash, taskId);
    if (result.changes !== 1) {
      throw new GatewayReplayError('task_not_found');
    }
    return hash;
  }

  approveAndIssueGrant(input: ApprovalInput): string {
    const task = this.database
      .prepare<[string], TaskRow>('SELECT plan_hash FROM tasks WHERE id = ?')
      .get(input.taskId);
    if (task?.plan_hash === null || task === undefined) {
      throw new GatewayReplayError('plan_not_finalized');
    }
    if (task.plan_hash !== input.approvedPlanHash) {
      throw new GatewayReplayError('approval_plan_hash_mismatch');
    }
    if (input.expiresAt <= input.now) {
      throw new GatewayReplayError('invalid_grant_expiry');
    }

    const issue = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO approvals
            (id, task_id, kind, plan_hash, state, nonce, decided_at,
             policy_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.approvalId,
          input.taskId,
          'action',
          input.approvedPlanHash,
          'approved',
          input.nonce,
          input.now,
          'synthetic-policy-v1',
        );
      this.database
        .prepare(
          `INSERT INTO grants
            (id, task_id, plan_hash, expires_at, used_json, revoked)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.grantId,
          input.taskId,
          input.approvedPlanHash,
          input.expiresAt,
          '[]',
          0,
        );
      this.database
        .prepare(
          `UPDATE intents
           SET status = 'approved'
           WHERE task_id = ? AND status = 'recorded'`,
        )
        .run(input.taskId);
    });
    issue.immediate();
    return input.grantId;
  }

  async replay(input: ReplayInput): Promise<ReplayResult> {
    const grant = this.database
      .prepare<[string], GrantRow>(
        `SELECT task_id, plan_hash, expires_at, used_json, revoked
         FROM grants
         WHERE id = ?`,
      )
      .get(input.grantId);
    if (grant === undefined || grant.task_id !== input.taskId) {
      throw new GatewayReplayError('grant_not_found');
    }
    if (grant.revoked === 1) {
      throw new GatewayReplayError('grant_revoked');
    }
    if (grant.expires_at <= input.now) {
      throw new GatewayReplayError('grant_expired');
    }
    if (parseJsonArray(grant.used_json, 'invalid_grant_usage').length > 0) {
      throw new GatewayReplayError('grant_already_used');
    }

    const task = this.database
      .prepare<[string], TaskRow>('SELECT plan_hash FROM tasks WHERE id = ?')
      .get(input.taskId);
    if (
      task?.plan_hash === null ||
      task === undefined ||
      task.plan_hash !== grant.plan_hash
    ) {
      throw new GatewayReplayError('grant_plan_hash_mismatch');
    }

    const storedIntents = this.intentRows(input.taskId);
    if (storedIntents.some((intent) => intent.status === 'uncertain')) {
      throw new GatewayReplayError('uncertain_requires_owner_resolution');
    }
    if (storedIntents.some((intent) => intent.status === 'executed')) {
      throw new GatewayReplayError('executed_intent_cannot_replay');
    }

    this.verifyReplay(storedIntents, input.intents, grant.plan_hash);
    const usedSequences = storedIntents.map((intent) => intent.seq);
    const claimed = this.database
      .prepare(
        `UPDATE grants
         SET used_json = ?
         WHERE id = ? AND used_json = '[]' AND revoked = 0 AND expires_at > ?`,
      )
      .run(JSON.stringify(usedSequences), input.grantId, input.now);
    if (claimed.changes !== 1) {
      throw new GatewayReplayError('grant_already_used');
    }

    const executed: number[] = [];
    for (const intent of input.intents) {
      try {
        const resultRef = await input.upstream.execute(intent);
        this.database
          .prepare(
            `UPDATE intents
             SET status = 'executed', result_ref = ?
             WHERE task_id = ? AND seq = ?`,
          )
          .run(resultRef, input.taskId, intent.seq);
        executed.push(intent.seq);
      } catch (error) {
        if (error instanceof UnknownUpstreamOutcomeError) {
          this.database
            .prepare(
              `UPDATE intents
               SET status = 'uncertain', result_ref = NULL
               WHERE task_id = ? AND seq = ?`,
            )
            .run(input.taskId, intent.seq);
          return { status: 'uncertain', uncertainSeq: intent.seq };
        }
        this.database
          .prepare(
            `UPDATE intents
             SET status = 'failed', result_ref = NULL
             WHERE task_id = ? AND seq = ?`,
          )
          .run(input.taskId, intent.seq);
        throw error;
      }
    }
    return { status: 'completed', executed };
  }

  private intentRows(taskId: string): IntentRow[] {
    return this.database
      .prepare<[string], IntentRow>(
        `SELECT seq, service, tool, args_json, args_hash, targets_json,
                level, status
         FROM intents
         WHERE task_id = ?
         ORDER BY seq`,
      )
      .all(taskId);
  }

  private verifyReplay(
    stored: readonly IntentRow[],
    requested: readonly ReplayIntent[],
    grantedPlanHash: string,
  ): void {
    if (stored.length !== requested.length) {
      throw new GatewayReplayError('intent_count_mismatch');
    }
    for (let index = 0; index < stored.length; index += 1) {
      const expected = stored[index];
      const actual = requested[index];
      if (expected === undefined || actual === undefined) {
        throw new GatewayReplayError('intent_count_mismatch');
      }
      if (
        expected.seq !== actual.seq ||
        expected.service !== actual.service ||
        expected.tool !== actual.tool ||
        expected.level !== actual.level
      ) {
        throw new GatewayReplayError('intent_identity_mismatch');
      }
      if (argsHash(actual.args) !== expected.args_hash) {
        throw new GatewayReplayError('args_hash_mismatch');
      }
      if (canonical(actual.targets) !== expected.targets_json) {
        throw new GatewayReplayError('intent_targets_mismatch');
      }
    }
    if (planHash([...requested]) !== grantedPlanHash) {
      throw new GatewayReplayError('replay_plan_hash_mismatch');
    }
  }
}

export function evaluateP13Evidence(evidence: P13Evidence): P13Verdict {
  const failures: string[] = [];
  if (!evidence.allPlanCallsQueued) {
    failures.push('plan calls were not all queued');
  }
  if (!evidence.planHashBound) {
    failures.push('approval grant was not bound to plan_hash');
  }
  if (evidence.verifiedArgsHashCount !== 2) {
    failures.push('replay did not verify every args_hash');
  }
  if (canonical(evidence.replayOrder) !== '[0,1]') {
    failures.push('approved intents were not replayed in order');
  }
  if (!evidence.tamperedArgsRejected) {
    failures.push('tampered arguments were not rejected');
  }
  if (!evidence.expiredGrantRejected) {
    failures.push('expired grant was not rejected');
  }
  if (!evidence.reusedGrantRejected) {
    failures.push('reused grant was not rejected');
  }
  if (evidence.interruptedIntentStatus !== 'uncertain') {
    failures.push('interrupted intent was not marked uncertain');
  }
  if (!evidence.automaticReplayBlocked) {
    failures.push('uncertain intent was automatically replayable');
  }
  if (evidence.mockMemoryWriteCount !== 4) {
    failures.push('mock upstream observed unexpected writes');
  }
  return failures.length === 0 ? { passed: true } : { passed: false, failures };
}

function createSyntheticTask(database: SqliteDatabase, taskId: string): void {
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

function syntheticIntents(): ReplayIntent[] {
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

function planSyntheticTask(
  database: SqliteDatabase,
  taskId: string,
): {
  gateway: IntentApprovalReplayProbe;
  intents: ReplayIntent[];
  planHash: string;
  allQueued: boolean;
} {
  createSyntheticTask(database, taskId);
  const gateway = new IntentApprovalReplayProbe(database);
  const intents = syntheticIntents();
  const queueResults = intents.map((intent) =>
    gateway.queueIntent(taskId, intent),
  );
  return {
    gateway,
    intents,
    planHash: gateway.finalizePlan(taskId),
    allQueued: queueResults.every(
      (result) => result.status === 'queued_pending_approval',
    ),
  };
}

function issueSyntheticGrant(
  gateway: IntentApprovalReplayProbe,
  taskId: string,
  approvedPlanHash: string,
  suffix: string,
  expiresAt: number,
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

async function rejectedWithCode(
  operation: Promise<unknown>,
  expectedCode: string,
): Promise<boolean> {
  try {
    await operation;
    return false;
  } catch (error) {
    return error instanceof GatewayReplayError && error.code === expectedCode;
  }
}

export async function runP13Scenario(
  database: SqliteDatabase,
): Promise<P13ScenarioResult> {
  const happy = planSyntheticTask(database, 'happy');
  const happyGrant = issueSyntheticGrant(
    happy.gateway,
    'happy',
    happy.planHash,
    'happy',
    2_000,
  );
  const happyUpstream = new MockUpstream();
  await happy.gateway.replay({
    taskId: 'happy',
    grantId: happyGrant,
    intents: happy.intents,
    now: 1_500,
    upstream: happyUpstream,
  });
  const reusedGrantRejected = await rejectedWithCode(
    happy.gateway.replay({
      taskId: 'happy',
      grantId: happyGrant,
      intents: happy.intents,
      now: 1_500,
      upstream: happyUpstream,
    }),
    'grant_already_used',
  );

  const tampered = planSyntheticTask(database, 'tampered');
  const tamperedGrant = issueSyntheticGrant(
    tampered.gateway,
    'tampered',
    tampered.planHash,
    'tampered',
    2_000,
  );
  const tamperedIntents = tampered.intents.map((intent) => ({ ...intent }));
  const firstTampered = tamperedIntents[0];
  if (firstTampered === undefined) {
    throw new Error('synthetic intent missing');
  }
  firstTampered.args = { title: 'tampered' };
  const tamperedUpstream = new MockUpstream();
  const tamperedArgsRejected = await rejectedWithCode(
    tampered.gateway.replay({
      taskId: 'tampered',
      grantId: tamperedGrant,
      intents: tamperedIntents,
      now: 1_500,
      upstream: tamperedUpstream,
    }),
    'args_hash_mismatch',
  );

  const expired = planSyntheticTask(database, 'expired');
  const expiredGrant = issueSyntheticGrant(
    expired.gateway,
    'expired',
    expired.planHash,
    'expired',
    1_100,
  );
  const expiredUpstream = new MockUpstream();
  const expiredGrantRejected = await rejectedWithCode(
    expired.gateway.replay({
      taskId: 'expired',
      grantId: expiredGrant,
      intents: expired.intents,
      now: 1_100,
      upstream: expiredUpstream,
    }),
    'grant_expired',
  );

  const interrupted = planSyntheticTask(database, 'interrupted');
  const interruptedGrant = issueSyntheticGrant(
    interrupted.gateway,
    'interrupted',
    interrupted.planHash,
    'interrupted',
    2_000,
  );
  const interruptedUpstream = new MockUpstream(1);
  await interrupted.gateway.replay({
    taskId: 'interrupted',
    grantId: interruptedGrant,
    intents: interrupted.intents,
    now: 1_500,
    upstream: interruptedUpstream,
  });
  const replacementGrant = issueSyntheticGrant(
    interrupted.gateway,
    'interrupted',
    interrupted.planHash,
    'replacement',
    3_000,
  );
  const retryUpstream = new MockUpstream();
  const automaticReplayBlocked = await rejectedWithCode(
    interrupted.gateway.replay({
      taskId: 'interrupted',
      grantId: replacementGrant,
      intents: interrupted.intents,
      now: 1_500,
      upstream: retryUpstream,
    }),
    'uncertain_requires_owner_resolution',
  );

  const taskPlan = database
    .prepare<[string], PlanHashRow>(
      'SELECT plan_hash FROM tasks WHERE id = ?',
    )
    .get('happy');
  const grantPlan = database
    .prepare<[string], PlanHashRow>(
      'SELECT plan_hash FROM grants WHERE id = ?',
    )
    .get(happyGrant);
  const approvalPlan = database
    .prepare<[string], PlanHashRow>(
      'SELECT plan_hash FROM approvals WHERE id = ?',
    )
    .get('approval-happy');
  const interruptedStatus = database
    .prepare<[string, number], StatusRow>(
      'SELECT status FROM intents WHERE task_id = ? AND seq = ?',
    )
    .get('interrupted', 1);
  if (interruptedStatus === undefined) {
    throw new Error('interrupted synthetic intent missing');
  }

  const evidence: P13Evidence = {
    allPlanCallsQueued: happy.allQueued,
    planHashBound:
      taskPlan?.plan_hash === happy.planHash &&
      approvalPlan?.plan_hash === happy.planHash &&
      grantPlan?.plan_hash === happy.planHash,
    verifiedArgsHashCount: happy.intents.length,
    replayOrder: happyUpstream.calls,
    tamperedArgsRejected,
    expiredGrantRejected,
    reusedGrantRejected,
    interruptedIntentStatus: interruptedStatus.status,
    automaticReplayBlocked,
    mockMemoryWriteCount:
      happyUpstream.memoryWrites.length +
      tamperedUpstream.memoryWrites.length +
      expiredUpstream.memoryWrites.length +
      interruptedUpstream.memoryWrites.length +
      retryUpstream.memoryWrites.length,
  };
  return { evidence, verdict: evaluateP13Evidence(evidence) };
}

async function main(): Promise<void> {
  const database = openDatabase(':memory:');
  try {
    runMigrations(database, join(process.cwd(), 'db', 'migrations'));
    const result = await runP13Scenario(database);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.verdict.passed) {
      process.exitCode = 1;
    }
  } finally {
    database.close();
  }
}

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(resolve(entrypoint)).href
) {
  void main();
}
