import { createHash, randomBytes } from 'node:crypto';

import { Ajv, type ValidateFunction } from 'ajv';

import { appendAudit, redact } from '../../core/src/audit/index.js';
import { canonical } from '../../core/src/canonical.js';
import type { SqliteDatabase } from '../../core/src/store/index.js';
import {
  evaluate,
  type Decision,
  type HostPolicy,
  type Level,
  type Mode,
  type Policy,
} from '../../policy/src/index.js';
import { argsHash, planHash } from './planhash.js';

export interface GatewayToolContext {
  taskId: string;
  phase: 'plan' | 'execute';
  signal: AbortSignal;
  targets: Record<string, unknown>;
}

export interface GatewayTool {
  service: string;
  tool: string;
  argsSchema: object;
  resolveTargets(args: Record<string, unknown>): Record<string, unknown>;
  invoke(
    args: Record<string, unknown>,
    context: GatewayToolContext,
  ): Promise<unknown>;
}

export interface GatewayOptions {
  database: SqliteDatabase;
  hostPolicy: HostPolicy;
  maxResultBytes: number;
  now: () => number;
  policy: Policy;
  tools: readonly GatewayTool[];
}

export interface SessionInput {
  taskId: string;
  phase: 'plan' | 'execute';
  ttlMs: number;
}

export interface ApprovalInput {
  approvalId: string;
  expiresAt: number;
  grantId: string;
  nonce: string;
  planHash: string;
  taskId: string;
}

export interface GatewayRequest {
  token: string;
  taskId: string;
  phase: 'plan' | 'execute';
  service: string;
  tool: string;
  args: Record<string, unknown>;
  seq?: number;
  grantId?: string;
  signal?: AbortSignal;
}

export type GatewayResponse =
  | {
      status: 'intent_recorded';
      level: Level;
      seq: number;
      argsHash: string;
    }
  | {
      status: 'executed';
      level: Level;
      result: unknown;
      truncated: boolean;
    }
  | { status: 'uncertain'; level: Level; seq: number };

interface SessionRecord {
  taskId: string;
  phase: 'plan' | 'execute';
  expiresAt: number;
}

interface RegisteredTool {
  definition: GatewayTool;
  validate: ValidateFunction;
}

interface TaskRow {
  mode: Mode;
  plan_hash: string | null;
}

interface IntentRow {
  seq: number;
  service: string;
  tool: string;
  args_json: string;
  args_hash: string;
  targets_json: string;
  level: Level;
  status: string;
}

interface GrantRow {
  task_id: string;
  plan_hash: string;
  expires_at: number;
  used_json: string;
  revoked: number;
}

export class GatewayError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'GatewayError';
  }
}

export class UnknownOutcomeError extends Error {
  constructor() {
    super('upstream outcome is unknown');
    this.name = 'UnknownOutcomeError';
  }
}

function safeTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function toolKey(service: string, tool: string): string {
  return `${service}.${tool}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDirectlyClassified(
  policy: Policy,
  definition: GatewayTool,
): boolean {
  return (
    policy.rules?.some(
      (rule) =>
        rule.service === definition.service && rule.tool === definition.tool,
    ) === true
  );
}

function parseUsedSequences(value: string): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new GatewayError('grant_usage_invalid');
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item) => Number.isSafeInteger(item) && Number(item) >= 0)
  ) {
    throw new GatewayError('grant_usage_invalid');
  }
  return parsed as number[];
}

function sanitizedResult(
  value: unknown,
  maxBytes: number,
): { result: unknown; truncated: boolean } {
  const safe = redact(value);
  const serialized = JSON.stringify(safe ?? null);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength <= maxBytes) return { result: safe ?? null, truncated: false };
  return {
    result: { truncated: true, byteLength },
    truncated: true,
  };
}

export class Gateway {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly ajv = new Ajv({ allErrors: true, strict: false });

  constructor(private readonly options: GatewayOptions) {
    if (
      !Number.isSafeInteger(options.maxResultBytes) ||
      options.maxResultBytes < 64
    ) {
      throw new TypeError('gateway result bound is invalid');
    }
    for (const definition of options.tools) {
      if (!isDirectlyClassified(options.policy, definition)) continue;
      if (
        definition.service === 'fs' &&
        options.hostPolicy.read_allow.length === 0
      ) {
        continue;
      }
      const key = toolKey(definition.service, definition.tool);
      if (this.tools.has(key)) throw new TypeError('duplicate gateway tool');
      this.tools.set(key, {
        definition,
        validate: this.ajv.compile(definition.argsSchema),
      });
    }
  }

  listTools(): string[] {
    return [...this.tools.keys()].sort();
  }

  issueSession(input: SessionInput): string {
    const now = safeTimestamp(this.options.now(), 'session timestamp');
    if (
      !Number.isSafeInteger(input.ttlMs) ||
      input.ttlMs <= 0 ||
      input.ttlMs > 5 * 60_000
    ) {
      throw new TypeError('session TTL is invalid');
    }
    const expiresAt = now + input.ttlMs;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new RangeError('session expiry exceeds safe range');
    }
    const task = this.task(input.taskId);
    if (task === undefined) throw new GatewayError('task_not_found');
    const token = randomBytes(32).toString('hex');
    this.sessions.set(tokenHash(token), {
      taskId: input.taskId,
      phase: input.phase,
      expiresAt,
    });
    return token;
  }

  async handle(request: GatewayRequest): Promise<GatewayResponse> {
    const now = safeTimestamp(this.options.now(), 'gateway timestamp');
    this.consumeSession(request, now);
    const registered = this.tools.get(toolKey(request.service, request.tool));
    if (registered === undefined) throw new GatewayError('tool_not_exposed');
    if (!isRecord(request.args) || !registered.validate(request.args)) {
      throw new GatewayError('args_schema_invalid');
    }
    let targets: Record<string, unknown>;
    try {
      targets = registered.definition.resolveTargets(request.args);
      if (!isRecord(targets)) throw new Error('invalid targets');
      canonical(targets);
    } catch {
      throw new GatewayError('target_resolution_failed');
    }
    const task = this.task(request.taskId);
    if (task === undefined) throw new GatewayError('task_not_found');
    const evaluation = evaluate(this.options.policy, {
      service: request.service,
      tool: request.tool,
      args: request.args,
      targets,
      mode: task.mode,
      phase: request.phase,
    });
    if (evaluation.level === 'L4' || evaluation.decision === 'deny') {
      this.audit(request, evaluation.level, 'denied', now);
      throw new GatewayError('policy_denied');
    }

    if (request.phase === 'plan' && evaluation.level !== 'L0') {
      return this.recordIntent(
        request,
        targets,
        evaluation.level,
        evaluation.decision,
        now,
      );
    }
    if (request.phase === 'execute' && evaluation.level !== 'L0') {
      if (task.mode === 'shadow') {
        throw new GatewayError('shadow_execution_denied');
      }
      if (request.grantId === undefined) throw new GatewayError('grant_required');
      if (request.seq === undefined) throw new GatewayError('intent_sequence_required');
      this.claimIntent(
        request,
        targets,
        evaluation.level,
        request.grantId,
        request.seq,
        now,
      );
    }
    return await this.invoke(
      registered.definition,
      request,
      targets,
      evaluation.level,
      now,
    );
  }

  finalizePlan(taskId: string): string {
    const rows = this.intentRows(taskId);
    if (rows.length === 0) throw new GatewayError('empty_plan');
    const hash = planHash(
      rows.map((row) => ({
        service: row.service,
        tool: row.tool,
        args: JSON.parse(row.args_json) as unknown,
        targets: JSON.parse(row.targets_json) as unknown,
      })),
    );
    const finalize = this.options.database.transaction(() => {
      const updated = this.options.database
        .prepare('UPDATE tasks SET plan_hash = ? WHERE id = ?')
        .run(hash, taskId);
      if (updated.changes !== 1) throw new GatewayError('task_not_found');
      appendAudit(
        this.options.database,
        {
          kind: 'gateway.plan_finalized',
          refId: taskId,
          payload: { intentCount: rows.length, planHash: hash },
        },
        safeTimestamp(this.options.now(), 'gateway timestamp'),
      );
    });
    finalize.immediate();
    return hash;
  }

  acceptApproval(input: ApprovalInput): void {
    const now = safeTimestamp(this.options.now(), 'approval timestamp');
    safeTimestamp(input.expiresAt, 'grant expiry');
    if (input.expiresAt <= now) throw new GatewayError('grant_expired');
    const task = this.task(input.taskId);
    if (task?.plan_hash === null || task === undefined) {
      throw new GatewayError('plan_not_finalized');
    }
    if (task.plan_hash !== input.planHash) {
      throw new GatewayError('approval_plan_hash_mismatch');
    }
    const accept = this.options.database.transaction(() => {
      this.options.database
        .prepare(
          `INSERT INTO approvals
            (id, task_id, kind, plan_hash, state, nonce, decided_at,
             policy_version)
           VALUES (?, ?, 'action', ?, 'approved', ?, ?, 'gateway-v1')`,
        )
        .run(
          input.approvalId,
          input.taskId,
          input.planHash,
          input.nonce,
          now,
        );
      this.options.database
        .prepare(
          `INSERT INTO grants
            (id, task_id, plan_hash, expires_at, used_json, revoked)
           VALUES (?, ?, ?, ?, '[]', 0)`,
        )
        .run(input.grantId, input.taskId, input.planHash, input.expiresAt);
      this.options.database
        .prepare(
          `UPDATE intents SET status = 'approved'
           WHERE task_id = ? AND status = 'recorded'`,
        )
        .run(input.taskId);
      appendAudit(
        this.options.database,
        {
          kind: 'gateway.grant_accepted',
          refId: input.taskId,
          payload: {
            approvalId: input.approvalId,
            expiresAt: input.expiresAt,
            grantId: input.grantId,
            planHash: input.planHash,
          },
        },
        now,
      );
    });
    accept.immediate();
  }

  private consumeSession(request: GatewayRequest, now: number): void {
    const key = tokenHash(request.token);
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    if (session === undefined) throw new GatewayError('session_not_found');
    if (session.expiresAt <= now) throw new GatewayError('session_expired');
    if (session.taskId !== request.taskId || session.phase !== request.phase) {
      throw new GatewayError('session_binding_mismatch');
    }
  }

  private task(taskId: string): TaskRow | undefined {
    return this.options.database
      .prepare<[string], TaskRow>(
        'SELECT mode, plan_hash FROM tasks WHERE id = ?',
      )
      .get(taskId);
  }

  private recordIntent(
    request: GatewayRequest,
    targets: Record<string, unknown>,
    level: Level,
    evaluatedDecision: Decision,
    now: number,
  ): GatewayResponse {
    if (request.seq === undefined || !Number.isSafeInteger(request.seq) || request.seq < 0) {
      throw new GatewayError('intent_sequence_required');
    }
    const next = this.options.database
      .prepare<[string], { seq: number }>(
        `SELECT COALESCE(MAX(seq) + 1, 0) AS seq
         FROM intents WHERE task_id = ?`,
      )
      .get(request.taskId);
    if (next === undefined || next.seq !== request.seq) {
      throw new GatewayError('intent_sequence_mismatch');
    }
    if (this.task(request.taskId)?.plan_hash !== null) {
      throw new GatewayError('plan_already_finalized');
    }
    const hashedArgs = argsHash(request.args);
    const policyDecision =
      evaluatedDecision === 'record_intent' ? 'record_intent' : 'require_approval';
    const record = this.options.database.transaction(() => {
      this.options.database
        .prepare(
          `INSERT INTO intents
            (task_id, seq, service, tool, args_json, args_hash, targets_json,
             level, decision, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded')`,
        )
        .run(
          request.taskId,
          request.seq,
          request.service,
          request.tool,
          canonical(request.args),
          hashedArgs,
          canonical(targets),
          level,
          policyDecision,
        );
      this.audit(request, level, 'intent_recorded', now);
    });
    record.immediate();
    return {
      status: 'intent_recorded',
      level,
      seq: request.seq,
      argsHash: hashedArgs,
    };
  }

  private claimIntent(
    request: GatewayRequest,
    targets: Record<string, unknown>,
    level: Level,
    grantId: string,
    seq: number,
    now: number,
  ): void {
    const claim = this.options.database.transaction(() => {
      const intent = this.options.database
        .prepare<[string, number], IntentRow>(
          `SELECT seq, service, tool, args_json, args_hash, targets_json,
                  level, status
           FROM intents WHERE task_id = ? AND seq = ?`,
        )
        .get(request.taskId, seq);
      if (intent === undefined) throw new GatewayError('intent_not_found');
      if (intent.status !== 'approved') {
        throw new GatewayError('intent_not_replayable');
      }
      if (
        intent.service !== request.service ||
        intent.tool !== request.tool ||
        intent.level !== level
      ) {
        throw new GatewayError('intent_identity_mismatch');
      }
      if (intent.args_hash !== argsHash(request.args)) {
        throw new GatewayError('args_hash_mismatch');
      }
      if (intent.targets_json !== canonical(targets)) {
        throw new GatewayError('intent_targets_mismatch');
      }
      const grant = this.options.database
        .prepare<[string], GrantRow>(
          `SELECT task_id, plan_hash, expires_at, used_json, revoked
           FROM grants WHERE id = ?`,
        )
        .get(grantId);
      if (grant === undefined || grant.task_id !== request.taskId) {
        throw new GatewayError('grant_not_found');
      }
      if (grant.revoked === 1) throw new GatewayError('grant_revoked');
      if (grant.expires_at <= now) throw new GatewayError('grant_expired');
      const task = this.task(request.taskId);
      if (
        task?.plan_hash === null ||
        task === undefined ||
        task.plan_hash !== grant.plan_hash
      ) {
        throw new GatewayError('grant_plan_hash_mismatch');
      }
      const used = parseUsedSequences(grant.used_json);
      if (used.includes(seq)) throw new GatewayError('grant_item_already_used');
      const prior = this.options.database
        .prepare<[string, number], { count: number }>(
          `SELECT COUNT(*) AS count FROM intents
           WHERE task_id = ? AND seq < ? AND status != 'executed'`,
        )
        .get(request.taskId, seq);
      if ((prior?.count ?? 0) !== 0) {
        throw new GatewayError('intent_execution_out_of_order');
      }
      const updated = this.options.database
        .prepare(
          `UPDATE grants SET used_json = ?
           WHERE id = ? AND used_json = ? AND revoked = 0 AND expires_at > ?`,
        )
        .run(JSON.stringify([...used, seq]), grantId, grant.used_json, now);
      if (updated.changes !== 1) throw new GatewayError('grant_claim_conflict');
      const prepared = this.options.database
        .prepare(
          `UPDATE intents SET status = 'uncertain', result_ref = NULL
           WHERE task_id = ? AND seq = ? AND status = 'approved'`,
        )
        .run(request.taskId, seq);
      if (prepared.changes !== 1) {
        throw new GatewayError('intent_claim_conflict');
      }
      this.audit(request, level, 'dispatch_prepared', now);
    });
    claim.immediate();
  }

  private async invoke(
    tool: GatewayTool,
    request: GatewayRequest,
    targets: Record<string, unknown>,
    level: Level,
    now: number,
  ): Promise<GatewayResponse> {
    const signal = request.signal ?? new AbortController().signal;
    let raw: unknown;
    try {
      raw = await tool.invoke(request.args, {
        taskId: request.taskId,
        phase: request.phase,
        signal,
        targets,
      });
    } catch {
      if (request.phase === 'execute' && level !== 'L0' && request.seq !== undefined) {
        const uncertain = this.options.database.transaction(() => {
          this.updateIntentStatus(request.taskId, request.seq, 'uncertain');
          this.audit(request, level, 'uncertain', now);
        });
        uncertain.immediate();
        return { status: 'uncertain', level, seq: request.seq };
      }
      this.audit(request, level, 'failed', now);
      throw new GatewayError('upstream_failed');
    }
    const safe = sanitizedResult(raw, this.options.maxResultBytes);
    if (request.phase === 'execute' && level !== 'L0') {
      const complete = this.options.database.transaction(() => {
        this.updateIntentStatus(request.taskId, request.seq, 'executed');
        this.audit(request, level, 'executed', now);
      });
      try {
        complete.immediate();
      } catch {
        throw new GatewayError('gateway_persistence_failed');
      }
    } else {
      this.audit(request, level, 'executed', now);
    }
    return { status: 'executed', level, ...safe };
  }

  private updateIntentStatus(
    taskId: string,
    seq: number | undefined,
    status: 'executed' | 'failed' | 'uncertain',
  ): void {
    if (seq === undefined) throw new GatewayError('intent_sequence_required');
    const updated = this.options.database
      .prepare(
        `UPDATE intents SET status = ?, result_ref = NULL
         WHERE task_id = ? AND seq = ?`,
      )
      .run(status, taskId, seq);
    if (updated.changes !== 1) throw new GatewayError('intent_not_found');
  }

  private intentRows(taskId: string): IntentRow[] {
    return this.options.database
      .prepare<[string], IntentRow>(
        `SELECT seq, service, tool, args_json, args_hash, targets_json,
                level, status
         FROM intents WHERE task_id = ? ORDER BY seq`,
      )
      .all(taskId);
  }

  private audit(
    request: GatewayRequest,
    level: Level,
    status: string,
    now: number,
  ): void {
    appendAudit(
      this.options.database,
      {
        kind: 'gateway.call',
        refId: request.taskId,
        payload: {
          phase: request.phase,
          service: request.service,
          tool: request.tool,
          level,
          status,
          seq: request.seq ?? null,
          argsHash: argsHash(request.args),
        },
      },
      now,
    );
  }
}
