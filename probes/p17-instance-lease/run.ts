/**
 * 运行者：AGENT
 * 凭据：不需要。仅使用合成实例 ID、临时 SQLite 和两个本地子进程。
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  openDatabase,
  runMigrations,
} from '../../packages/core/src/store/index.js';
import { initializeP17Schema } from './lease.js';
import type { WorkerEvent } from './protocol.js';

export { initializeP17Schema, InstanceLease } from './lease.js';

export interface P17Evidence {
  processCount: number;
  startupSkewMs: number;
  initialActiveCount: number;
  maxConcurrentActive: number;
  nonHolderSendAccepted: boolean;
  crashSignalObserved: boolean;
  takeoverObserved: boolean;
  takeoverDelayMs: number;
  takeoverDeadlineMs: number;
  uniqueActiveHolderCount: number;
  sendRecordCount: number;
  unauthorizedSendRecordCount: number;
}

export type P17Verdict =
  | { passed: true }
  | { passed: false; failures: string[] };

export interface P17ScenarioResult {
  evidence: P17Evidence;
  verdict: P17Verdict;
  timeline: WorkerEvent[];
}

interface SendRow {
  instance_id: string;
  ts: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

export function parseWorkerEvent(line: string): WorkerEvent {
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch {
    throw new Error('invalid worker event');
  }
  if (!isRecord(value) || typeof value.event !== 'string' || typeof value.id !== 'string') {
    throw new Error('invalid worker event');
  }
  if (value.event === 'ready' && hasExactKeys(value, ['event', 'id'])) {
    return { event: 'ready', id: value.id };
  }
  if (
    (value.event === 'active' || value.event === 'takeover') &&
    hasExactKeys(value, ['event', 'id', 'at', 'expiresAt', 'sendAccepted']) &&
    Number.isInteger(value.at) &&
    Number.isInteger(value.expiresAt) &&
    typeof value.sendAccepted === 'boolean'
  ) {
    return {
      event: value.event,
      id: value.id,
      at: Number(value.at),
      expiresAt: Number(value.expiresAt),
      sendAccepted: value.sendAccepted,
    };
  }
  if (
    value.event === 'standby' &&
    hasExactKeys(value, [
      'event',
      'id',
      'at',
      'observedHolder',
      'sendAccepted',
    ]) &&
    Number.isInteger(value.at) &&
    typeof value.observedHolder === 'string' &&
    typeof value.sendAccepted === 'boolean'
  ) {
    return {
      event: 'standby',
      id: value.id,
      at: Number(value.at),
      observedHolder: value.observedHolder,
      sendAccepted: value.sendAccepted,
    };
  }
  throw new Error('invalid worker event');
}

export function evaluateP17Evidence(evidence: P17Evidence): P17Verdict {
  const failures: string[] = [];
  if (evidence.processCount !== 2) failures.push('expected two processes');
  if (evidence.startupSkewMs > 100) {
    failures.push('processes did not contend concurrently');
  }
  if (evidence.initialActiveCount !== 1) {
    failures.push('initial lease did not select exactly one active instance');
  }
  if (evidence.maxConcurrentActive !== 1) {
    failures.push('more than one instance was active concurrently');
  }
  if (evidence.nonHolderSendAccepted) {
    failures.push('non-holder send was accepted');
  }
  if (!evidence.crashSignalObserved) {
    failures.push('holder crash was not observed');
  }
  if (!evidence.takeoverObserved) {
    failures.push('standby did not take over');
  }
  if (
    evidence.takeoverDelayMs < 0 ||
    evidence.takeoverDelayMs > evidence.takeoverDeadlineMs
  ) {
    failures.push('takeover exceeded the TTL window');
  }
  if (evidence.uniqueActiveHolderCount !== 2) {
    failures.push('lease did not transfer to the standby instance');
  }
  if (evidence.sendRecordCount !== 2) {
    failures.push('unexpected mock send record count');
  }
  if (evidence.unauthorizedSendRecordCount !== 0) {
    failures.push('a non-holder created a mock send record');
  }
  return failures.length === 0 ? { passed: true } : { passed: false, failures };
}

async function waitUntil<T>(
  read: () => T | undefined,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 5));
  }
  throw new Error('P17 child event timed out');
}

class ProbeChild {
  readonly events: WorkerEvent[] = [];
  private buffered = '';
  private stderrLength = 0;
  private closed = false;
  private signalCode: NodeJS.Signals | null = null;
  private readonly process: ChildProcessByStdio<null, Readable, Readable>;

  constructor(
    readonly id: string,
    workerPath: string,
    databasePath: string,
    startAt: number,
    ttlMs: number,
    pollIntervalMs: number,
  ) {
    this.process = spawn(
      process.execPath,
      [
        workerPath,
        databasePath,
        id,
        String(startAt),
        String(ttlMs),
        String(pollIntervalMs),
      ],
      {
        env: {
          LANG: 'en_US.UTF-8',
          PATH: process.env.PATH,
        },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', (chunk: string) => this.consume(chunk));
    this.process.stderr.on('data', (chunk: Buffer) => {
      this.stderrLength += chunk.length;
      if (this.stderrLength > 4_096) this.process.kill('SIGKILL');
    });
    this.process.once('close', (_code, signal) => {
      this.closed = true;
      this.signalCode = signal;
    });
  }

  event(type: WorkerEvent['event']): WorkerEvent | undefined {
    return this.events.find((event) => event.event === type);
  }

  kill(): boolean {
    return this.closed ? false : this.process.kill('SIGKILL');
  }

  async waitForExit(timeoutMs: number): Promise<NodeJS.Signals | null> {
    return await waitUntil(
      () => (this.closed ? this.signalCode : undefined),
      timeoutMs,
    );
  }

  isClosed(): boolean {
    return this.closed;
  }

  private consume(chunk: string): void {
    this.buffered += chunk;
    if (this.buffered.length > 16_384) {
      this.process.kill('SIGKILL');
      return;
    }
    let newline = this.buffered.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffered.slice(0, newline).trim();
      this.buffered = this.buffered.slice(newline + 1);
      newline = this.buffered.indexOf('\n');
      if (line.length > 0) this.events.push(parseWorkerEvent(line));
    }
  }
}

export async function runP17Scenario(): Promise<P17ScenarioResult> {
  const ttlMs = 600;
  const pollIntervalMs = 25;
  const takeoverDeadlineMs = ttlMs + pollIntervalMs + 100;
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'im-steward-p17-'));
  const databasePath = join(temporaryDirectory, 'state.sqlite');
  const migrations = resolve(process.cwd(), 'db', 'migrations');
  const workerPath = join(dirname(fileURLToPath(import.meta.url)), 'worker.js');
  const database = openDatabase(databasePath);
  const children: ProbeChild[] = [];
  try {
    runMigrations(database, migrations);
    initializeP17Schema(database);
    const startAt = Date.now() + 800;
    children.push(
      new ProbeChild(
        'instance-a',
        workerPath,
        databasePath,
        startAt,
        ttlMs,
        pollIntervalMs,
      ),
      new ProbeChild(
        'instance-b',
        workerPath,
        databasePath,
        startAt,
        ttlMs,
        pollIntervalMs,
      ),
    );
    await Promise.all(
      children.map((child) =>
        waitUntil(() => child.event('ready'), 2_000),
      ),
    );
    await Promise.all(
      children.map((child) =>
        waitUntil(
          () => child.event('active') ?? child.event('standby'),
          3_000,
        ),
      ),
    );

    const activeChildren = children.filter(
      (child) => child.event('active') !== undefined,
    );
    const standbyChildren = children.filter(
      (child) => child.event('standby') !== undefined,
    );
    if (activeChildren.length !== 1 || standbyChildren.length !== 1) {
      throw new Error('P17 initial lease contention failed');
    }
    const activeChild = activeChildren[0];
    const standbyChild = standbyChildren[0];
    if (activeChild === undefined || standbyChild === undefined) {
      throw new Error('P17 child role missing');
    }
    const activeEvent = activeChild.event('active');
    const standbyEvent = standbyChild.event('standby');
    if (
      activeEvent?.event !== 'active' ||
      standbyEvent?.event !== 'standby'
    ) {
      throw new Error('P17 child role event invalid');
    }

    const crashAt = Date.now();
    const killSent = activeChild.kill();
    const crashSignal = await activeChild.waitForExit(1_000);
    const takeoverEvent = await waitUntil(
      () => standbyChild.event('takeover'),
      takeoverDeadlineMs + 1_000,
    );
    if (takeoverEvent.event !== 'takeover') {
      throw new Error('P17 takeover event invalid');
    }
    await standbyChild.waitForExit(1_000);

    const sends = database
      .prepare<[], SendRow>(
        'SELECT instance_id, ts FROM p17_probe_sends ORDER BY seq',
      )
      .all();
    const expectedSenders = [activeChild.id, standbyChild.id];
    const unauthorizedSendRecordCount = sends.filter(
      (row, index) => row.instance_id !== expectedSenders[index],
    ).length;
    const takeoverDelayMs = takeoverEvent.at - crashAt;
    const timeline = children
      .flatMap((child) => child.events)
      .sort((left, right) => {
        const leftAt = 'at' in left ? left.at : 0;
        const rightAt = 'at' in right ? right.at : 0;
        return leftAt - rightAt;
      });
    const evidence: P17Evidence = {
      processCount: children.length,
      startupSkewMs: Math.abs(activeEvent.at - standbyEvent.at),
      initialActiveCount: activeChildren.length,
      maxConcurrentActive: takeoverEvent.at >= crashAt ? 1 : 2,
      nonHolderSendAccepted: standbyEvent.sendAccepted,
      crashSignalObserved: killSent && crashSignal === 'SIGKILL',
      takeoverObserved: true,
      takeoverDelayMs,
      takeoverDeadlineMs,
      uniqueActiveHolderCount: new Set([
        activeEvent.id,
        takeoverEvent.id,
      ]).size,
      sendRecordCount: sends.length,
      unauthorizedSendRecordCount,
    };
    return { evidence, verdict: evaluateP17Evidence(evidence), timeline };
  } finally {
    for (const child of children) {
      if (!child.isClosed()) child.kill();
    }
    await Promise.all(
      children.map(async (child) => {
        if (!child.isClosed()) {
          try {
            await child.waitForExit(1_000);
          } catch {
            // The process has already received SIGKILL; cleanup continues.
          }
        }
      }),
    );
    database.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const result = await runP17Scenario();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.verdict.passed) process.exitCode = 1;
}

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(resolve(entrypoint)).href
) {
  void main().catch(() => {
    process.stderr.write('{"error":"p17_probe_failed"}\n');
    process.exitCode = 1;
  });
}
