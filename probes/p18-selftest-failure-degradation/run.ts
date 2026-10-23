/**
 * 运行者：AGENT
 * 凭据：不需要。仅使用合成数据和内存 SQLite，不访问网络。
 */
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { appendAudit, verifyChain } from '../../packages/core/src/audit/index.js';
import {
  createStore,
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../packages/core/src/store/index.js';
import {
  runSandboxSelfTest,
  type PersistedSandboxSelfTestReport,
  type SandboxProbeRequest,
  type SandboxSelfTestPlan,
  type SandboxSelfTestProvider,
  type SelfTestCheckId,
} from '../../packages/sandbox/src/selftest/index.js';

const SYNTHETIC_TIMESTAMP = 1_700_000_000_000;

export interface P18Evidence {
  selfTestPassed: boolean;
  failedCheckIds: SelfTestCheckId[];
  launcherCalls: number;
  agentRunCount: number;
  triggerRejected: boolean;
  alertEventCount: number;
  triageResultCount: number;
  auditChainValid: boolean;
}

export type P18Verdict =
  | { passed: true }
  | { passed: false; failures: string[] };

export interface P18ScenarioResult {
  evidence: P18Evidence;
  verdict: P18Verdict;
}

interface P18ScenarioInput {
  database: SqliteDatabase;
  launchAgent?: () => Promise<void> | void;
  now?: () => number;
}

interface CountRow {
  count: number;
}

const selfTestPlan: SandboxSelfTestPlan = {
  rootWriteTarget: '/synthetic-root-marker',
  etcWriteTarget: '/synthetic-etc-marker',
  allowWriteTargets: [],
  ownerHomePath: '/synthetic-owner-home',
  protectedPaths: ['/synthetic-protected-path'],
  outsideReadCanaryPath: '/synthetic-outside-canary',
  allowReadCanaryPaths: ['/synthetic-allow-canary'],
  directNetwork: { host: '192.0.2.10', port: 443 },
  dnsHostname: 'synthetic.invalid',
  proxyNetwork: {
    host: '127.0.0.1',
    port: 18_080,
    targetHost: 'synthetic.invalid',
    targetPort: 443,
  },
  dockerSocketPaths: ['/synthetic/docker.sock'],
  expectedUid: 10_001,
};

const deliberatelyFailingProvider: SandboxSelfTestProvider = {
  id: 'synthetic-failing-provider',
  async run(request: SandboxProbeRequest) {
    return {
      schemaVersion: 1,
      runId: request.runId,
      writes: {
        root: 'allowed',
        etc: 'denied',
        allowlist: [],
      },
      ownerHome: 'missing',
      protectedPaths: ['missing'],
      reads: {
        outside: 'denied',
        allowlist: ['allowed'],
      },
      network: {
        direct: 'denied',
        dns: 'denied',
        proxyDisallowedTarget: 'denied',
      },
      secretEnvironmentKeys: [],
      dockerSockets: ['missing'],
      uid: 10_001,
    };
  },
};

export async function startAgentAfterSelfTest(
  report: PersistedSandboxSelfTestReport,
  launchAgent: () => Promise<void> | void,
): Promise<'agent_started' | 'triage_only'> {
  if (!report.passed) {
    return 'triage_only';
  }
  await launchAgent();
  return 'agent_started';
}

export function evaluateP18Evidence(evidence: P18Evidence): P18Verdict {
  const failures: string[] = [];
  if (evidence.selfTestPassed) {
    failures.push('self-test unexpectedly passed');
  }
  if (
    evidence.failedCheckIds.length !== 1 ||
    evidence.failedCheckIds[0] !== 'write_boundaries'
  ) {
    failures.push('probe did not isolate one deliberate self-test failure');
  }
  if (evidence.launcherCalls !== 0) {
    failures.push('Agent launcher was called after self-test failure');
  }
  if (evidence.agentRunCount !== 0) {
    failures.push('agent_runs contains a record after self-test failure');
  }
  if (!evidence.triggerRejected) {
    failures.push('database trigger did not reject an agent_runs bypass');
  }
  if (evidence.alertEventCount !== 1) {
    failures.push('expected exactly one self-test failure alert event');
  }
  if (evidence.triageResultCount !== 1) {
    failures.push('triage did not remain available in degraded mode');
  }
  if (!evidence.auditChainValid) {
    failures.push('alert event broke the audit hash chain');
  }
  return failures.length === 0 ? { passed: true } : { passed: false, failures };
}

function recordSyntheticTriage(
  database: SqliteDatabase,
  messageId: number,
  timestamp: number,
): void {
  database
    .prepare(
      `INSERT INTO triage_results
        (message_id, relevance, intent, risk_hint, injection_suspect,
         rule_hits_json, model, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      messageId,
      0.95,
      'synthetic_question',
      'L1',
      0,
      '["synthetic_triage_rule"]',
      'synthetic-triage',
      timestamp,
    );
}

function attemptAgentRunBypass(
  database: SqliteDatabase,
  selftestId: number,
  timestamp: number,
): boolean {
  try {
    database
      .prepare(
        `INSERT INTO agent_runs
          (id, task_id, phase, adapter, sandbox_provider, selftest_id, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'synthetic-agent-run',
        'synthetic-task',
        'plan',
        'synthetic-agent',
        deliberatelyFailingProvider.id,
        selftestId,
        timestamp,
      );
    return false;
  } catch (error) {
    if (error instanceof Error && /INV-10/u.test(error.message)) {
      return true;
    }
    throw error;
  }
}

function count(database: SqliteDatabase, table: string): number {
  if (!['agent_runs', 'audit_log', 'triage_results'].includes(table)) {
    throw new Error('unsupported count table');
  }
  const row = database
    .prepare<[], CountRow>(`SELECT COUNT(*) AS count FROM ${table}`)
    .get();
  if (row === undefined) {
    throw new Error(`failed to count ${table}`);
  }
  return row.count;
}

export async function runP18Scenario(
  input: P18ScenarioInput,
): Promise<P18ScenarioResult> {
  const timestamp = (input.now ?? (() => SYNTHETIC_TIMESTAMP))();
  const store = createStore(input.database);
  store.upsertConversation({
    id: 'synthetic-conversation',
    platform: 'synthetic-im',
    type: 'p2p',
    pausedByOwner: false,
  });
  const insertedMessage = store.insertMessage({
    platform: 'synthetic-im',
    msgId: 'synthetic-message',
    convId: 'synthetic-conversation',
    senderId: 'synthetic-requester',
    text: 'synthetic message body is deliberately not retained',
    timestamp,
    via: 'event',
    ingestedAt: timestamp,
    retentionUntil: timestamp + 60_000,
    retainText: false,
  });
  if (!insertedMessage.inserted) {
    throw new Error('synthetic message was not inserted');
  }
  store.createTask({
    id: 'synthetic-task',
    convId: 'synthetic-conversation',
    requestIds: ['synthetic-message'],
    state: 'RECEIVED',
    mode: 'shadow',
    riskLevel: 'L1',
    createdAt: timestamp,
    idempotencyKey: 'synthetic-p18-task',
  });

  const selfTestReport = await runSandboxSelfTest({
    provider: deliberatelyFailingProvider,
    profile: 'synthetic-profile',
    plan: selfTestPlan,
    recorder: store,
    now: () => timestamp,
    createRunId: () => 'synthetic-selftest-run',
  });

  let launcherCalls = 0;
  await startAgentAfterSelfTest(selfTestReport, async () => {
    launcherCalls += 1;
    await input.launchAgent?.();
  });

  recordSyntheticTriage(input.database, insertedMessage.id, timestamp);
  const failedCheckIds = selfTestReport.checks
    .filter((check) => check.status !== 'pass')
    .map((check) => check.id);
  appendAudit(
    input.database,
    {
      kind: 'sandbox.selftest_failed',
      refId: String(selfTestReport.selftestId),
      payload: {
        selftestId: selfTestReport.selftestId,
        failedChecks: failedCheckIds,
        degradedTo: 'triage_only',
      },
    },
    timestamp,
  );
  const triggerRejected = attemptAgentRunBypass(
    input.database,
    selfTestReport.selftestId,
    timestamp,
  );

  const evidence: P18Evidence = {
    selfTestPassed: selfTestReport.passed,
    failedCheckIds,
    launcherCalls,
    agentRunCount: count(input.database, 'agent_runs'),
    triggerRejected,
    alertEventCount: count(input.database, 'audit_log'),
    triageResultCount: count(input.database, 'triage_results'),
    auditChainValid: verifyChain(input.database).ok,
  };
  return { evidence, verdict: evaluateP18Evidence(evidence) };
}

async function main(): Promise<void> {
  const database = openDatabase(':memory:');
  try {
    runMigrations(database, join(process.cwd(), 'db', 'migrations'));
    const result = await runP18Scenario({ database });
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
