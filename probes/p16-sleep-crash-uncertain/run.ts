/**
 * 运行者：OWNER
 * 凭据：由 OWNER 的 lark-cli profile 管理；Agent 不运行本脚本。
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { readLedger } from './ledger.js';

const execFileAsync = promisify(execFile);
const sleepDurationMs = 30 * 60 * 1_000;

export interface HistoryMessage {
  messageId: string;
  createTimeMs: number;
}

export interface CatchUpSummary {
  rawCount: number;
  uniqueCount: number;
  duplicateCount: number;
  expectedCount: number;
  missingCount: number;
}

export interface P16Evidence {
  sleepDurationMs: number;
  expectedCatchUpCount: number;
  catchUpUniqueCount: number;
  catchUpDuplicateCount: number;
  crashSignalObserved: boolean;
  remoteSendCompletedBeforeCrash: boolean;
  recoveredState: string;
  sendAttemptsBeforeRecovery: number;
  sendAttemptsAfterRecovery: number;
  automaticReplayObserved: boolean;
}

export type P16Verdict =
  | { passed: true }
  | { passed: false; failures: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function historyTimestampMs(value: unknown): number | undefined {
  const parsed = timestamp(value);
  if (parsed === undefined) return undefined;
  return parsed < 100_000_000_000 ? parsed * 1_000 : parsed;
}

export function buildHistoryArgs(
  chatId: string,
  start: string,
  end: string,
  profile?: string,
  pageToken?: string,
): string[] {
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new Error('invalid history time range');
  }
  const params: Record<string, string | number> = {
    container_id_type: 'chat',
    container_id: chatId,
    start_time: `${Math.floor(startMs / 1_000)}`,
    end_time: `${Math.floor(endMs / 1_000)}`,
    sort_type: 'ByCreateTimeAsc',
    page_size: 50,
  };
  if (pageToken !== undefined) params.page_token = pageToken;
  const args = [
    'api',
    'GET',
    '/open-apis/im/v1/messages',
    '--as',
    'user',
    '--params',
    JSON.stringify(params),
    '--format',
    'json',
  ];
  if (profile !== undefined) args.push('--profile', profile);
  return args;
}

export function parseHistoryMessages(stdout: string): HistoryMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('lark-cli returned invalid history JSON');
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) {
    throw new Error('lark-cli history request failed');
  }
  const rawMessages = Array.isArray(parsed.data.items)
    ? parsed.data.items
    : parsed.data.messages;
  if (!Array.isArray(rawMessages)) {
    throw new Error('lark-cli history response shape changed');
  }
  const messages: HistoryMessage[] = [];
  for (const raw of rawMessages) {
    if (!isRecord(raw) || typeof raw.message_id !== 'string') continue;
    const createTimeMs = historyTimestampMs(raw.create_time);
    if (createTimeMs === undefined) continue;
    messages.push({ messageId: raw.message_id, createTimeMs });
  }
  return messages;
}

export function summarizeCatchUp(
  messages: HistoryMessage[],
  expectedCount: number,
): CatchUpSummary {
  const uniqueCount = new Set(messages.map((message) => message.messageId)).size;
  return {
    rawCount: messages.length,
    uniqueCount,
    duplicateCount: messages.length - uniqueCount,
    expectedCount,
    missingCount: Math.max(0, expectedCount - uniqueCount),
  };
}

export function evaluateP16(evidence: P16Evidence): P16Verdict {
  const failures: string[] = [];
  if (evidence.sleepDurationMs < sleepDurationMs) {
    failures.push('sleep interval was shorter than thirty minutes');
  }
  if (evidence.catchUpUniqueCount !== evidence.expectedCatchUpCount) {
    failures.push('catch-up message count did not match expected count');
  }
  if (evidence.catchUpDuplicateCount !== 0) {
    failures.push('catch-up contained duplicate messages');
  }
  if (!evidence.crashSignalObserved) failures.push('SIGKILL crash was not observed');
  if (!evidence.remoteSendCompletedBeforeCrash) {
    failures.push('remote send did not complete before crash');
  }
  if (evidence.recoveredState !== 'uncertain') {
    failures.push('interrupted send did not recover as uncertain');
  }
  if (
    evidence.sendAttemptsBeforeRecovery !== 1 ||
    evidence.sendAttemptsAfterRecovery !== 1
  ) {
    failures.push('recovery changed the send-attempt count');
  }
  if (evidence.automaticReplayObserved) {
    failures.push('uncertain operation was automatically replayed');
  }
  return failures.length === 0 ? { passed: true } : { passed: false, failures };
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

class ProbeWorker {
  private readonly child: ChildProcessWithoutNullStreams;
  private stdoutBuffer = '';
  private readonly events: Array<Record<string, unknown>> = [];
  private closed = false;
  private exitCode: number | null = null;
  private signal: NodeJS.Signals | null = null;
  private failed = false;

  constructor(workerPath: string, args: string[]) {
    this.child = spawn(process.execPath, [workerPath, ...args], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.consume(chunk));
    let stderrBytes = 0;
    this.child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 4_096) this.child.kill('SIGKILL');
    });
    this.child.once('error', () => {
      this.failed = true;
    });
    this.child.once('close', (code, signal) => {
      this.closed = true;
      this.exitCode = code;
      this.signal = signal;
    });
  }

  async waitForEvent(eventName: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const event = this.events.find((item) => item.event === eventName);
      if (event !== undefined) return event;
      if (this.failed || this.closed) throw new Error('P16 worker exited before event');
      await delay(10);
    }
    throw new Error('P16 worker event timed out');
  }

  async killAndWait(): Promise<NodeJS.Signals | null> {
    if (!this.closed) this.child.kill('SIGKILL');
    await this.waitForClose(5_000);
    return this.signal;
  }

  async waitForSuccess(timeoutMs: number): Promise<void> {
    await this.waitForClose(timeoutMs);
    if (this.exitCode !== 0 || this.failed) {
      throw new Error('P16 recovery worker failed');
    }
  }

  forceStop(): void {
    if (!this.closed) this.child.kill('SIGKILL');
  }

  private async waitForClose(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed && Date.now() <= deadline) await delay(10);
    if (!this.closed) throw new Error('P16 worker exit timed out');
  }

  private consume(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > 16_384) {
      this.failed = true;
      this.child.kill('SIGKILL');
      return;
    }
    let newline = this.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      newline = this.stdoutBuffer.indexOf('\n');
      if (line.length === 0) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!isRecord(parsed) || typeof parsed.event !== 'string') {
          throw new Error('invalid worker event');
        }
        this.events.push(parsed);
      } catch {
        this.failed = true;
        this.child.kill('SIGKILL');
      }
    }
  }
}

function requiredChatId(): string {
  const value = process.env.P16_TEST_CHAT_ID;
  if (value === undefined || !/^oc_[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error('P16_TEST_CHAT_ID must contain a test chat ID');
  }
  return value;
}

function expectedCount(): number {
  const value = Number(process.env.P16_EXPECTED_MESSAGE_COUNT);
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new Error('P16_EXPECTED_MESSAGE_COUNT must be between 1 and 100');
  }
  return value;
}

async function fetchCatchUp(
  chatId: string,
  start: string,
  end: string,
  profile: string | undefined,
): Promise<HistoryMessage[]> {
  const messages: HistoryMessage[] = [];
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        'lark-cli',
        buildHistoryArgs(chatId, start, end, profile, pageToken),
        { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
      ));
    } catch {
      throw new Error('lark-cli catch-up command failed');
    }
    messages.push(...parseHistoryMessages(stdout));
    const parsed = JSON.parse(stdout) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.data)) {
      throw new Error('lark-cli history response shape changed');
    }
    if (parsed.data.has_more !== true) return messages;
    const nextToken = parsed.data.page_token;
    if (
      typeof nextToken !== 'string' ||
      nextToken.length === 0 ||
      seenPageTokens.has(nextToken)
    ) {
      throw new Error('lark-cli history pagination invalid');
    }
    seenPageTokens.add(nextToken);
    pageToken = nextToken;
  }
  throw new Error('lark-cli history page limit exceeded');
}

async function main(): Promise<void> {
  if (process.env.IM_STEWARD_OWNER_CONFIRMED !== 'P16') {
    throw new Error('OWNER confirmation missing');
  }
  const chatId = requiredChatId();
  const expected = expectedCount();
  const profile = process.env.LARK_PROFILE;
  const sleepStartedAt = new Date();
  process.stderr.write(
    `[p16] polling paused for 30 minutes; test account must send exactly ${expected} synthetic message(s)\n`,
  );
  await delay(sleepDurationMs);
  const sleepEndedAt = new Date();
  const messages = await fetchCatchUp(
    chatId,
    sleepStartedAt.toISOString(),
    sleepEndedAt.toISOString(),
    profile,
  );
  const catchUp = summarizeCatchUp(messages, expected);

  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'im-steward-p16-'));
  const ledgerPath = join(temporaryDirectory, 'send-ledger.json');
  const workerPath = join(dirname(fileURLToPath(import.meta.url)), 'worker.js');
  const operationId = randomUUID();
  const idempotencyKey = `p16-${randomUUID()}`;
  const startWorker = new ProbeWorker(workerPath, [
    'start',
    ledgerPath,
    chatId,
    operationId,
    idempotencyKey,
    profile ?? '',
  ]);
  let recoveryWorker: ProbeWorker | undefined;
  try {
    await startWorker.waitForEvent('remote_send_completed', 60_000);
    const beforeRecovery = await readLedger(ledgerPath);
    const crashSignal = await startWorker.killAndWait();
    recoveryWorker = new ProbeWorker(workerPath, ['recover', ledgerPath]);
    await recoveryWorker.waitForEvent('recovered', 10_000);
    await recoveryWorker.waitForSuccess(10_000);
    const afterRecovery = await readLedger(ledgerPath);
    const evidence: P16Evidence = {
      sleepDurationMs: sleepEndedAt.getTime() - sleepStartedAt.getTime(),
      expectedCatchUpCount: catchUp.expectedCount,
      catchUpUniqueCount: catchUp.uniqueCount,
      catchUpDuplicateCount: catchUp.duplicateCount,
      crashSignalObserved: crashSignal === 'SIGKILL',
      remoteSendCompletedBeforeCrash: true,
      recoveredState: afterRecovery.state,
      sendAttemptsBeforeRecovery: beforeRecovery.sendAttempts,
      sendAttemptsAfterRecovery: afterRecovery.sendAttempts,
      automaticReplayObserved:
        afterRecovery.sendAttempts > beforeRecovery.sendAttempts,
    };
    const verdict = evaluateP16(evidence);
    process.stdout.write(
      `${JSON.stringify({ catchUp, evidence, verdict }, null, 2)}\n`,
    );
    if (!verdict.passed) process.exitCode = 1;
  } finally {
    startWorker.forceStop();
    recoveryWorker?.forceStop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void main().catch(() => {
    process.stderr.write('{"error":"p16_probe_failed"}\n');
    process.exitCode = 1;
  });
}
