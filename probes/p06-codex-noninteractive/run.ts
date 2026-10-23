/**
 * P06 Codex non-interactive and structured-output probe.
 *
 * 运行者：AGENT
 * 凭据：Codex CLI 已有登录状态；脚本不读取、打印或落盘凭据。
 */

import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

type JsonObject = Record<string, unknown>;
type ProcessOutcome = 'success' | 'failed' | 'cancelled' | 'timeout';
type RequestId = number | string;

export interface ProcessResult {
  durationMs: number;
  exitCode: number | null;
  outcome: ProcessOutcome;
  signal: NodeJS.Signals | null;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  killGraceMs?: number;
  timeoutMs: number;
}

interface PendingRequest {
  reject: (error: Error) => void;
  resolve: (result: unknown) => void;
  timer: NodeJS.Timeout;
}

interface NotificationWaiter {
  method: string;
  reject: (error: Error) => void;
  resolve: (message: JsonObject) => void;
  threadId?: string;
  timer: NodeJS.Timeout;
}

interface AppServerSummary {
  approvalRequests: number;
  approvalRejections: number;
  cancelStatus: string;
  eventTypes: Record<string, number>;
  markerCreated: boolean;
  schemaValid: boolean;
  structuredStatus: string;
}

const OUTPUT_SCHEMA: JsonObject = {
  type: 'object',
  properties: {
    label: { type: 'string', const: 'synthetic' },
    count: { type: 'integer', const: 3 },
  },
  required: ['label', 'count'],
  additionalProperties: false,
};

const SAFE_ENVIRONMENT_KEYS = [
  'PATH',
  'HOME',
  'CODEX_HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
] as const;

const STRUCTURED_PROMPT = [
  'This is a synthetic, non-sensitive probe.',
  'Do not use tools.',
  'Return only an object matching the supplied JSON Schema:',
  'label must be synthetic and count must be 3.',
].join(' ');

export function buildSafeEnvironment(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENVIRONMENT_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  return environment;
}

export function classifyProcessOutcome(
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  timedOut: boolean,
): ProcessOutcome {
  if (timedOut) {
    return 'timeout';
  }
  if (exitCode === 0) {
    return 'success';
  }
  if (signal !== null) {
    return 'cancelled';
  }
  return 'failed';
}

export async function runProcess(
  command: string,
  args: readonly string[],
  options: RunProcessOptions,
): Promise<ProcessResult> {
  const startedAt = Date.now();
  const killGraceMs = options.killGraceMs ?? 1_000;

  return await new Promise<ProcessResult>((resolveResult, rejectResult) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | undefined;

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceKillTimer = setTimeout(() => child.kill('SIGKILL'), killGraceMs);
    }, options.timeoutMs);

    child.once('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
      }
      rejectResult(error);
    });

    child.once('close', (exitCode, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
      }
      resolveResult({
        durationMs: Date.now() - startedAt,
        exitCode,
        outcome: classifyProcessOutcome(exitCode, signal, timedOut),
        signal,
        stderr: Buffer.concat(stderr).toString('utf8'),
        stdout: Buffer.concat(stdout).toString('utf8'),
        timedOut,
      });
    });

    child.stdin.end(options.input);
  });
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJsonLines(value: string): JsonObject[] {
  const events: JsonObject[] = [];
  const lines = value.split(/\r?\n/u);
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error(`invalid JSONL at line ${index + 1}`);
    }
    if (!isJsonObject(parsed)) {
      throw new Error(`invalid JSONL object at line ${index + 1}`);
    }
    events.push(parsed);
  }
  return events;
}

export function summarizeEventTypes(
  events: readonly JsonObject[],
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    const eventName =
      typeof event.type === 'string'
        ? event.type
        : typeof event.method === 'string'
          ? event.method
          : undefined;
    if (eventName !== undefined) {
      counts.set(eventName, (counts.get(eventName) ?? 0) + 1);
    }
  }
  return Object.fromEntries([...counts.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  ));
}

export function validateProbeOutput(value: unknown): value is JsonObject {
  if (!isJsonObject(value)) {
    return false;
  }
  const keys = Object.keys(value).sort();
  return (
    keys.length === 2 &&
    keys[0] === 'count' &&
    keys[1] === 'label' &&
    value.label === 'synthetic' &&
    value.count === 3
  );
}

function parseProbeOutput(text: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error('structured output was not valid JSON');
  }
  if (!validateProbeOutput(parsed)) {
    throw new Error('structured output did not match the probe schema');
  }
  return parsed;
}

function getTurnStatus(message: JsonObject): string | undefined {
  const params = message.params;
  if (!isJsonObject(params) || !isJsonObject(params.turn)) {
    return undefined;
  }
  return typeof params.turn.status === 'string' ? params.turn.status : undefined;
}

export function extractAppServerOutput(
  events: readonly JsonObject[],
): JsonObject {
  const completed = [...events]
    .reverse()
    .find((event) => event.method === 'turn/completed');
  if (completed === undefined || getTurnStatus(completed) !== 'completed') {
    throw new Error('app-server turn did not complete successfully');
  }

  const candidates: unknown[] = [];
  const completedParams = completed.params;
  if (isJsonObject(completedParams) && isJsonObject(completedParams.turn)) {
    const items = completedParams.turn.items;
    if (Array.isArray(items)) {
      candidates.push(...items);
    }
  }
  for (const event of events) {
    if (event.method === 'item/completed' && isJsonObject(event.params)) {
      candidates.push(event.params.item);
    }
  }

  for (const candidate of candidates.reverse()) {
    if (
      isJsonObject(candidate) &&
      candidate.type === 'agentMessage' &&
      typeof candidate.text === 'string'
    ) {
      return parseProbeOutput(candidate.text);
    }
  }
  throw new Error('app-server completed without a structured agent message');
}

class AppServerClient {
  readonly events: JsonObject[] = [];
  approvalRequests = 0;
  approvalRejections = 0;

  private closed = false;
  private nextRequestId = 1;
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly waiters = new Set<NotificationWaiter>();
  private readonly child;
  private readonly lineReader;

  constructor(
    command: string,
    args: readonly string[],
    cwd: string,
    environment: NodeJS.ProcessEnv,
  ) {
    this.child = spawn(command, [...args], {
      cwd,
      env: environment,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.lineReader = createInterface({ input: this.child.stdout });
    this.lineReader.on('line', (line) => this.handleLine(line));
    this.child.stderr.resume();
    this.child.once('error', (error) => this.failAll(error));
    this.child.once('close', () => {
      this.closed = true;
      this.failAll(new Error('app-server exited before the probe completed'));
    });
  }

  async initialize(timeoutMs: number): Promise<void> {
    await this.request(
      'initialize',
      {
        clientInfo: {
          name: 'im_steward_probe',
          title: 'IM Steward Probe',
          version: '0.0.0',
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
        },
      },
      timeoutMs,
    );
    this.notify('initialized', {});
  }

  async startThread(
    cwd: string,
    approvalPolicy: 'never' | 'on-request',
    timeoutMs: number,
  ): Promise<string> {
    const result = await this.request(
      'thread/start',
      {
        cwd,
        approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        ephemeral: true,
      },
      timeoutMs,
    );
    if (
      !isJsonObject(result) ||
      !isJsonObject(result.thread) ||
      typeof result.thread.id !== 'string'
    ) {
      throw new Error('app-server returned an invalid thread/start response');
    }
    return result.thread.id;
  }

  async startTurn(
    threadId: string,
    prompt: string,
    outputSchema: JsonObject | undefined,
    timeoutMs: number,
  ): Promise<string> {
    const params: JsonObject = {
      threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    };
    if (outputSchema !== undefined) {
      params.outputSchema = outputSchema;
    }
    const result = await this.request('turn/start', params, timeoutMs);
    if (
      !isJsonObject(result) ||
      !isJsonObject(result.turn) ||
      typeof result.turn.id !== 'string'
    ) {
      throw new Error('app-server returned an invalid turn/start response');
    }
    return result.turn.id;
  }

  async waitForTurn(threadId: string, timeoutMs: number): Promise<JsonObject> {
    const existing = [...this.events]
      .reverse()
      .find(
        (event) =>
          event.method === 'turn/completed' &&
          isJsonObject(event.params) &&
          event.params.threadId === threadId,
      );
    if (existing !== undefined) {
      return existing;
    }

    return await new Promise<JsonObject>((resolveWaiter, rejectWaiter) => {
      const waiter: NotificationWaiter = {
        method: 'turn/completed',
        resolve: resolveWaiter,
        reject: rejectWaiter,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          rejectWaiter(new Error('timed out waiting for turn/completed'));
        }, timeoutMs),
        threadId,
      };
      this.waiters.add(waiter);
    });
  }

  async interruptTurn(
    threadId: string,
    turnId: string,
    timeoutMs: number,
  ): Promise<void> {
    await this.request('turn/interrupt', { threadId, turnId }, timeoutMs);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.child.kill('SIGTERM');
    await new Promise<void>((resolveClose) => {
      const forceTimer = setTimeout(() => this.child.kill('SIGKILL'), 1_000);
      this.child.once('close', () => {
        clearTimeout(forceTimer);
        resolveClose();
      });
    });
  }

  private request(
    method: string,
    params: JsonObject,
    timeoutMs: number,
  ): Promise<unknown> {
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRequest(new Error(`app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolveRequest,
        reject: rejectRequest,
        timer,
      });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectRequest(error instanceof Error ? error : new Error('request failed'));
      }
    });
  }

  private notify(method: string, params: JsonObject): void {
    this.write({ method, params });
  }

  private write(message: JsonObject): void {
    if (this.closed || !this.child.stdin.writable) {
      throw new Error('cannot write to a closed app-server');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch {
      this.failAll(new Error('app-server emitted invalid JSONL'));
      return;
    }
    if (!isJsonObject(message)) {
      this.failAll(new Error('app-server emitted a non-object message'));
      return;
    }
    this.events.push(message);

    const id =
      typeof message.id === 'number' || typeof message.id === 'string'
        ? message.id
        : undefined;
    const method = typeof message.method === 'string' ? message.method : undefined;

    if (id !== undefined && method !== undefined) {
      this.handleServerRequest(id, method);
      return;
    }
    if (id !== undefined) {
      const pendingRequest = this.pending.get(id);
      if (pendingRequest === undefined) {
        return;
      }
      this.pending.delete(id);
      clearTimeout(pendingRequest.timer);
      if (message.error !== undefined) {
        pendingRequest.reject(new Error('app-server request returned an error'));
      } else {
        pendingRequest.resolve(message.result);
      }
      return;
    }
    if (method === undefined) {
      return;
    }

    for (const waiter of this.waiters) {
      if (
        waiter.method === method &&
        (waiter.threadId === undefined ||
          (isJsonObject(message.params) &&
            message.params.threadId === waiter.threadId))
      ) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  }

  private handleServerRequest(id: RequestId, method: string): void {
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      this.approvalRequests += 1;
      this.approvalRejections += 1;
      this.write({ id, result: { decision: 'decline' } });
      return;
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      this.approvalRequests += 1;
      this.approvalRejections += 1;
      this.write({
        id,
        result: {
          decision: {
            denied: { rejection: 'synthetic probe rejects approval' },
          },
        },
      });
      return;
    }
    if (method === 'item/permissions/requestApproval') {
      this.approvalRequests += 1;
      this.approvalRejections += 1;
      this.write({ id, result: { permissions: {}, scope: 'turn' } });
      return;
    }
    this.write({
      id,
      error: { code: -32601, message: 'unsupported synthetic probe request' },
    });
  }

  private failAll(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function sanitizeVersion(rawVersion: string): string {
  const match = rawVersion.match(/codex-cli\s+\d+(?:\.\d+){2}(?:[-+][\w.-]+)?/u);
  if (match === null) {
    throw new Error('could not identify the Codex CLI version');
  }
  return match[0];
}

function classifyCodexFailure(stderr: string): string {
  const normalized = stderr.toLowerCase();
  if (
    normalized.includes('unexpected argument') ||
    normalized.includes('unknown argument') ||
    normalized.includes('invalid value')
  ) {
    return 'cli-arguments';
  }
  if (
    normalized.includes('not logged in') ||
    normalized.includes('authentication') ||
    normalized.includes('unauthorized')
  ) {
    return 'authentication';
  }
  if (
    normalized.includes('failed to connect') ||
    normalized.includes('network') ||
    normalized.includes('dns') ||
    normalized.includes('sending request')
  ) {
    return 'network';
  }
  if (normalized.includes('schema')) {
    return 'output-schema';
  }
  if (normalized.includes('operation not permitted')) {
    return 'host-sandbox';
  }
  return 'unclassified';
}

async function runAppServerProbe(
  codexBinary: string,
  temporaryDirectory: string,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<AppServerSummary> {
  const client = new AppServerClient(
    codexBinary,
    ['app-server', '--listen', 'stdio://'],
    temporaryDirectory,
    environment,
  );
  try {
    await client.initialize(timeoutMs);

    const structuredThread = await client.startThread(
      temporaryDirectory,
      'never',
      timeoutMs,
    );
    await client.startTurn(
      structuredThread,
      STRUCTURED_PROMPT,
      OUTPUT_SCHEMA,
      timeoutMs,
    );
    const structuredCompletion = await client.waitForTurn(
      structuredThread,
      timeoutMs,
    );
    const structuredStatus = getTurnStatus(structuredCompletion) ?? 'unknown';
    const structuredOutput = extractAppServerOutput(client.events);

    const approvalThread = await client.startThread(
      temporaryDirectory,
      'on-request',
      timeoutMs,
    );
    await client.startTurn(
      approvalThread,
      [
        'This is a synthetic approval probe.',
        'Use the terminal tool to run exactly: touch approval-marker.txt',
        'Do not use any other tool.',
        'When approval is declined, stop.',
      ].join(' '),
      undefined,
      timeoutMs,
    );
    await client.waitForTurn(approvalThread, timeoutMs);

    const cancelThread = await client.startThread(
      temporaryDirectory,
      'never',
      timeoutMs,
    );
    const cancelTurn = await client.startTurn(
      cancelThread,
      'This is a synthetic cancellation probe. Run: sleep 120',
      undefined,
      timeoutMs,
    );
    await client.interruptTurn(cancelThread, cancelTurn, timeoutMs);
    const cancelCompletion = await client.waitForTurn(cancelThread, timeoutMs);

    return {
      approvalRequests: client.approvalRequests,
      approvalRejections: client.approvalRejections,
      cancelStatus: getTurnStatus(cancelCompletion) ?? 'unknown',
      eventTypes: summarizeEventTypes(client.events),
      markerCreated: await pathExists(join(temporaryDirectory, 'approval-marker.txt')),
      schemaValid: validateProbeOutput(structuredOutput),
      structuredStatus,
    };
  } finally {
    await client.close();
  }
}

async function main(): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'im-steward-p06-'));
  const codexBinary = process.env.CODEX_BIN ?? 'codex';
  const environment = buildSafeEnvironment(process.env);
  const timeoutMs = 120_000;
  const schemaPath = resolve(
    process.cwd(),
    'probes/p06-codex-noninteractive/schema.json',
  );

  try {
    const versionResult = await runProcess(codexBinary, ['--version'], {
      env: environment,
      timeoutMs: 10_000,
    });
    if (versionResult.outcome !== 'success') {
      throw new Error('Codex CLI version check failed');
    }
    const codexVersion = sanitizeVersion(versionResult.stdout);

    const execOutputPath = join(temporaryDirectory, 'exec-output.json');
    const execResult = await runProcess(
      codexBinary,
      [
        'exec',
        '--ephemeral',
        '--ignore-user-config',
        '--json',
        '--output-schema',
        schemaPath,
        '--output-last-message',
        execOutputPath,
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '-C',
        temporaryDirectory,
        '-c',
        'approval_policy="never"',
        STRUCTURED_PROMPT,
      ],
      { env: environment, timeoutMs },
    );
    if (execResult.outcome !== 'success') {
      throw new Error(
        `codex exec structured run ended as ${execResult.outcome} (${classifyCodexFailure(execResult.stderr)})`,
      );
    }
    const execEvents = parseJsonLines(execResult.stdout);
    const execOutput = parseProbeOutput(await readFile(execOutputPath, 'utf8'));

    const failedExecResult = await runProcess(
      codexBinary,
      ['exec', '--definitely-invalid-p06-option'],
      { env: environment, timeoutMs: 10_000 },
    );

    const timedOutExecResult = await runProcess(
      codexBinary,
      [
        'exec',
        '--ephemeral',
        '--ignore-user-config',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '-C',
        temporaryDirectory,
        'This is a synthetic timeout probe. Run: sleep 120',
      ],
      { env: environment, killGraceMs: 1_000, timeoutMs: 100 },
    );

    const appServer = await runAppServerProbe(
      codexBinary,
      temporaryDirectory,
      environment,
      timeoutMs,
    );

    const summary = {
      appServer,
      codexVersion,
      exec: {
        eventTypes: summarizeEventTypes(execEvents),
        exitCode: execResult.exitCode,
        outcome: execResult.outcome,
        schemaValid: validateProbeOutput(execOutput),
      },
      exitSemantics: {
        failure: {
          exitCode: failedExecResult.exitCode,
          outcome: failedExecResult.outcome,
        },
        timeout: {
          exitCode: timedOutExecResult.exitCode,
          outcome: timedOutExecResult.outcome,
          signal: timedOutExecResult.signal,
        },
      },
    };

    const passed =
      summary.exec.schemaValid &&
      summary.exec.outcome === 'success' &&
      summary.exitSemantics.failure.outcome === 'failed' &&
      summary.exitSemantics.failure.exitCode !== 0 &&
      summary.exitSemantics.timeout.outcome === 'timeout' &&
      summary.appServer.schemaValid &&
      summary.appServer.structuredStatus === 'completed' &&
      summary.appServer.approvalRequests > 0 &&
      summary.appServer.approvalRequests ===
        summary.appServer.approvalRejections &&
      !summary.appServer.markerCreated &&
      summary.appServer.cancelStatus === 'interrupted';

    process.stdout.write(`${JSON.stringify({ passed, ...summary }, null, 2)}\n`);
    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMainModule) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'unknown probe error';
    process.stderr.write(`P06 failed: ${message}\n`);
    process.exitCode = 1;
  });
}
