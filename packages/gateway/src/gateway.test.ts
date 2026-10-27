import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { verifyChain } from '../../core/src/audit/index.js';
import {
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../core/src/store/index.js';
import type { HostPolicy, Policy } from '../../policy/src/index.js';
import {
  Gateway,
  GatewayError,
  UnknownOutcomeError,
  type GatewayTool,
} from './gateway.js';

const databases: SqliteDatabase[] = [];
const migrations = fileURLToPath(
  new URL('../../../db/migrations/', import.meta.url),
);

afterEach(() => {
  for (const database of databases.splice(0)) {
    if (database.open) database.close();
  }
});

function database(): SqliteDatabase {
  const value = openDatabase(':memory:');
  databases.push(value);
  runMigrations(value, migrations);
  return value;
}

function createTask(
  sqlite: SqliteDatabase,
  taskId: string,
  mode: 'shadow' | 'ask' | 'auto' = 'ask',
): void {
  sqlite
    .prepare(
      `INSERT INTO conversations (id, platform, type, paused_by_owner)
       VALUES (?, 'synthetic-im', 'p2p', 0)`,
    )
    .run(`conversation-${taskId}`);
  sqlite
    .prepare(
      `INSERT INTO tasks
        (id, conv_id, request_ids_json, state, mode, created_at, idempotency_key)
       VALUES (?, ?, '[]', 'PLANNING', ?, 1000, ?)`,
    )
    .run(
      taskId,
      `conversation-${taskId}`,
      mode,
      `idempotency-${taskId}`,
    );
}

const policy: Policy = {
  rules: [
    { id: 'read', service: 'synthetic', tool: 'read', level: 'L0' },
    { id: 'write', service: 'synthetic', tool: 'write', level: 'L2' },
    { id: 'uncertain', service: 'synthetic', tool: 'uncertain', level: 'L2' },
    { id: 'danger', service: 'synthetic', tool: 'danger', level: 'L4' },
    { id: 'fs-read', service: 'fs', tool: 'read', level: 'L0' },
  ],
  defaults: {
    unclassified_tool: 'L2',
    expose_unclassified_to_agent: false,
  },
};

const hostPolicy: HostPolicy = {
  read_allow: [],
  read_deny_patterns: [],
};

const objectSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['value'],
  properties: { value: { type: 'string', minLength: 1 } },
} as const;

function tools(calls: string[]): GatewayTool[] {
  return [
    {
      service: 'synthetic',
      tool: 'read',
      argsSchema: objectSchema,
      resolveTargets: () => ({ env: 'nonprod' }),
      async invoke(args) {
        calls.push('read');
        return {
          access_token: 'synthetic-sensitive-value',
          value: args.value,
        };
      },
    },
    {
      service: 'synthetic',
      tool: 'write',
      argsSchema: objectSchema,
      resolveTargets: (args) => ({ env: 'nonprod', resource: args.value }),
      async invoke(args) {
        calls.push(`write:${String(args.value)}`);
        return { ok: true };
      },
    },
    {
      service: 'synthetic',
      tool: 'uncertain',
      argsSchema: objectSchema,
      resolveTargets: () => ({ env: 'nonprod' }),
      async invoke() {
        calls.push('uncertain');
        throw new UnknownOutcomeError();
      },
    },
    {
      service: 'synthetic',
      tool: 'danger',
      argsSchema: objectSchema,
      resolveTargets: () => ({ env: 'production' }),
      async invoke() {
        calls.push('danger');
        return { ok: true };
      },
    },
    {
      service: 'synthetic',
      tool: 'unclassified',
      argsSchema: objectSchema,
      resolveTargets: () => ({ env: 'nonprod' }),
      async invoke() {
        calls.push('unclassified');
        return { ok: true };
      },
    },
    {
      service: 'fs',
      tool: 'read',
      argsSchema: objectSchema,
      resolveTargets: (args) => ({ path: args.value }),
      async invoke() {
        calls.push('fs.read');
        return { ok: true };
      },
    },
  ];
}

function gateway(
  sqlite: SqliteDatabase,
  calls: string[],
  now: () => number = () => 1_000,
): Gateway {
  return new Gateway({
    database: sqlite,
    hostPolicy,
    maxResultBytes: 1_024,
    now,
    policy,
    tools: tools(calls),
  });
}

function request(
  token: string,
  taskId: string,
  phase: 'plan' | 'execute',
  tool: string,
  args: Record<string, unknown>,
  extra: { seq?: number; grantId?: string } = {},
) {
  return {
    token,
    taskId,
    phase,
    service: 'synthetic',
    tool,
    args,
    ...extra,
  } as const;
}

describe('Gateway sessions and policy enforcement', () => {
  it('exposes only classified tools and hides fs.* for an empty read allowlist', () => {
    const sqlite = database();
    const instance = gateway(sqlite, []);

    expect(instance.listTools()).toEqual([
      'synthetic.danger',
      'synthetic.read',
      'synthetic.uncertain',
      'synthetic.write',
    ]);
    expect(instance.listTools()).not.toContain('synthetic.unclassified');
    expect(instance.listTools()).not.toContain('fs.read');
  });

  it('uses one-time short-lived tokens bound to task and phase', async () => {
    const sqlite = database();
    createTask(sqlite, 'task-session');
    const calls: string[] = [];
    const instance = gateway(sqlite, calls);
    const token = instance.issueSession({
      taskId: 'task-session',
      phase: 'plan',
      ttlMs: 500,
    });

    await expect(
      instance.handle(
        request(token, 'another-task', 'plan', 'read', { value: 'x' }),
      ),
    ).rejects.toMatchObject({ code: 'session_binding_mismatch' });
    await expect(
      instance.handle(
        request(token, 'task-session', 'plan', 'read', { value: 'x' }),
      ),
    ).rejects.toMatchObject({ code: 'session_not_found' });
    expect(calls).toEqual([]);
  });

  it('validates args, resolves policy targets and sanitizes L0 results', async () => {
    const sqlite = database();
    createTask(sqlite, 'task-read');
    const calls: string[] = [];
    const instance = gateway(sqlite, calls);
    const invalid = instance.issueSession({
      taskId: 'task-read',
      phase: 'plan',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(invalid, 'task-read', 'plan', 'read', { value: '', extra: 1 }),
      ),
    ).rejects.toMatchObject({ code: 'args_schema_invalid' });
    expect(calls).toEqual([]);

    const valid = instance.issueSession({
      taskId: 'task-read',
      phase: 'plan',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(valid, 'task-read', 'plan', 'read', { value: 'safe' }),
      ),
    ).resolves.toEqual({
      status: 'executed',
      level: 'L0',
      result: { access_token: '[REDACTED]', value: 'safe' },
      truncated: false,
    });
    expect(calls).toEqual(['read']);
    expect(verifyChain(sqlite)).toEqual({ ok: true });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log').get()).toEqual({
      count: 1,
    });
    const audits = JSON.stringify(
      sqlite.prepare('SELECT payload_json FROM audit_log').all(),
    );
    expect(audits).not.toContain('synthetic-sensitive-value');
    expect(audits).not.toContain('safe');
  });

  it('queues non-L0 plan calls and executes none without a matching grant', async () => {
    const sqlite = database();
    createTask(sqlite, 'task-write');
    const calls: string[] = [];
    const instance = gateway(sqlite, calls);
    const planToken = instance.issueSession({
      taskId: 'task-write',
      phase: 'plan',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          planToken,
          'task-write',
          'plan',
          'write',
          { value: 'original' },
          { seq: 0 },
        ),
      ),
    ).resolves.toMatchObject({
      status: 'intent_recorded',
      level: 'L2',
      seq: 0,
    });
    expect(calls).toEqual([]);
    const hash = instance.finalizePlan('task-write');

    const withoutGrant = instance.issueSession({
      taskId: 'task-write',
      phase: 'execute',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          withoutGrant,
          'task-write',
          'execute',
          'write',
          { value: 'original' },
          { seq: 0 },
        ),
      ),
    ).rejects.toMatchObject({ code: 'grant_required' });
    expect(calls).toEqual([]);

    instance.acceptApproval({
      approvalId: 'approval-write',
      expiresAt: 2_000,
      grantId: 'grant-write',
      nonce: 'nonce-write',
      planHash: hash,
      taskId: 'task-write',
    });
    const tampered = instance.issueSession({
      taskId: 'task-write',
      phase: 'execute',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          tampered,
          'task-write',
          'execute',
          'write',
          { value: 'tampered' },
          { seq: 0, grantId: 'grant-write' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'args_hash_mismatch' });
    expect(calls).toEqual([]);

    const execute = instance.issueSession({
      taskId: 'task-write',
      phase: 'execute',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          execute,
          'task-write',
          'execute',
          'write',
          { value: 'original' },
          { seq: 0, grantId: 'grant-write' },
        ),
      ),
    ).resolves.toMatchObject({ status: 'executed', level: 'L2' });
    expect(calls).toEqual(['write:original']);

    const replay = instance.issueSession({
      taskId: 'task-write',
      phase: 'execute',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          replay,
          'task-write',
          'execute',
          'write',
          { value: 'original' },
          { seq: 0, grantId: 'grant-write' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'intent_not_replayable' });
    expect(calls).toEqual(['write:original']);
  });

  it('records shadow intents but refuses execution even if a grant is supplied', async () => {
    const sqlite = database();
    createTask(sqlite, 'task-shadow', 'shadow');
    const calls: string[] = [];
    const instance = gateway(sqlite, calls);
    const plan = instance.issueSession({
      taskId: 'task-shadow',
      phase: 'plan',
      ttlMs: 500,
    });
    await instance.handle(
      request(
        plan,
        'task-shadow',
        'plan',
        'write',
        { value: 'x' },
        { seq: 0 },
      ),
    );
    expect(
      sqlite
        .prepare('SELECT decision FROM intents WHERE task_id = ? AND seq = 0')
        .get('task-shadow'),
    ).toEqual({ decision: 'record_intent' });
    const hash = instance.finalizePlan('task-shadow');
    instance.acceptApproval({
      approvalId: 'approval-shadow',
      expiresAt: 2_000,
      grantId: 'grant-shadow',
      nonce: 'nonce-shadow',
      planHash: hash,
      taskId: 'task-shadow',
    });
    const execute = instance.issueSession({
      taskId: 'task-shadow',
      phase: 'execute',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          execute,
          'task-shadow',
          'execute',
          'write',
          { value: 'x' },
          { seq: 0, grantId: 'grant-shadow' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'shadow_execution_denied' });
    expect(calls).toEqual([]);
  });

  it('rejects expired grants and L4 tools before upstream dispatch', async () => {
    let clock = 1_000;
    const sqlite = database();
    createTask(sqlite, 'task-expired');
    const calls: string[] = [];
    const instance = gateway(sqlite, calls, () => clock);
    const plan = instance.issueSession({
      taskId: 'task-expired',
      phase: 'plan',
      ttlMs: 500,
    });
    await instance.handle(
      request(
        plan,
        'task-expired',
        'plan',
        'write',
        { value: 'x' },
        { seq: 0 },
      ),
    );
    const hash = instance.finalizePlan('task-expired');
    instance.acceptApproval({
      approvalId: 'approval-expired',
      expiresAt: 1_100,
      grantId: 'grant-expired',
      nonce: 'nonce-expired',
      planHash: hash,
      taskId: 'task-expired',
    });
    clock = 1_100;
    const execute = instance.issueSession({
      taskId: 'task-expired',
      phase: 'execute',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          execute,
          'task-expired',
          'execute',
          'write',
          { value: 'x' },
          { seq: 0, grantId: 'grant-expired' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    const danger = instance.issueSession({
      taskId: 'task-expired',
      phase: 'plan',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(danger, 'task-expired', 'plan', 'danger', { value: 'x' }),
      ),
    ).rejects.toMatchObject({ code: 'policy_denied' });
    expect(calls).toEqual([]);
  });

  it('marks an interrupted dispatched intent uncertain and blocks automatic replay', async () => {
    const sqlite = database();
    createTask(sqlite, 'task-uncertain');
    const calls: string[] = [];
    const instance = gateway(sqlite, calls);
    const plan = instance.issueSession({
      taskId: 'task-uncertain',
      phase: 'plan',
      ttlMs: 500,
    });
    await instance.handle(
      request(
        plan,
        'task-uncertain',
        'plan',
        'uncertain',
        { value: 'x' },
        { seq: 0 },
      ),
    );
    const hash = instance.finalizePlan('task-uncertain');
    instance.acceptApproval({
      approvalId: 'approval-uncertain',
      expiresAt: 2_000,
      grantId: 'grant-uncertain',
      nonce: 'nonce-uncertain',
      planHash: hash,
      taskId: 'task-uncertain',
    });
    const execute = instance.issueSession({
      taskId: 'task-uncertain',
      phase: 'execute',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          execute,
          'task-uncertain',
          'execute',
          'uncertain',
          { value: 'x' },
          { seq: 0, grantId: 'grant-uncertain' },
        ),
      ),
    ).resolves.toEqual({ status: 'uncertain', level: 'L2', seq: 0 });
    expect(calls).toEqual(['uncertain']);
    expect(
      sqlite
        .prepare('SELECT status FROM intents WHERE task_id = ? AND seq = 0')
        .get('task-uncertain'),
    ).toEqual({ status: 'uncertain' });

    const replay = instance.issueSession({
      taskId: 'task-uncertain',
      phase: 'execute',
      ttlMs: 500,
    });
    await expect(
      instance.handle(
        request(
          replay,
          'task-uncertain',
          'execute',
          'uncertain',
          { value: 'x' },
          { seq: 0, grantId: 'grant-uncertain' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'intent_not_replayable' });
    expect(calls).toEqual(['uncertain']);
  });

  it('returns a bounded marker instead of oversized upstream results', async () => {
    const sqlite = database();
    createTask(sqlite, 'task-large');
    const calls: string[] = [];
    const largeTool: GatewayTool = {
      service: 'synthetic',
      tool: 'read',
      argsSchema: objectSchema,
      resolveTargets: () => ({ env: 'nonprod' }),
      async invoke() {
        calls.push('large');
        return { value: 'x'.repeat(2_000) };
      },
    };
    const instance = new Gateway({
      database: sqlite,
      hostPolicy,
      maxResultBytes: 128,
      now: () => 1_000,
      policy,
      tools: [largeTool],
    });
    const token = instance.issueSession({
      taskId: 'task-large',
      phase: 'plan',
      ttlMs: 500,
    });
    const response = await instance.handle(
      request(token, 'task-large', 'plan', 'read', { value: 'x' }),
    );
    expect(response).toMatchObject({
      status: 'executed',
      truncated: true,
      result: { truncated: true },
    });
    expect(JSON.stringify(response)).not.toContain('x'.repeat(100));
  });
});

describe('GatewayError', () => {
  it('exposes only stable error codes', () => {
    const error = new GatewayError('synthetic_code');
    expect(error.message).toBe('synthetic_code');
    expect(error.code).toBe('synthetic_code');
  });
});
