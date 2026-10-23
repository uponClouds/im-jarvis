/** P17 synthetic lease contender. Emits only bounded lifecycle events. */
import {
  openDatabase,
  type SqliteDatabase,
} from '../../packages/core/src/store/index.js';
import { InstanceLease } from './lease.js';
import type { WorkerEvent } from './protocol.js';

function emit(event: WorkerEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function positiveInteger(value: string | undefined, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function stayActive(
  database: SqliteDatabase,
  lease: InstanceLease,
  heartbeatMs: number,
): Promise<never> {
  await new Promise<never>((_resolve, reject) => {
    const timer = setInterval(() => {
      if (!lease.heartbeat(Date.now())) {
        clearInterval(timer);
        reject(new Error('active instance lost its lease'));
      }
    }, heartbeatMs);
  });
  database.close();
  throw new Error('active loop ended unexpectedly');
}

async function main(): Promise<void> {
  const databasePath = process.argv[2];
  const id = process.argv[3];
  const startAt = positiveInteger(process.argv[4], 'startAt');
  const ttlMs = positiveInteger(process.argv[5], 'ttlMs');
  const pollIntervalMs = positiveInteger(process.argv[6], 'pollIntervalMs');
  if (
    databasePath === undefined ||
    (id !== 'instance-a' && id !== 'instance-b')
  ) {
    throw new Error('worker identity is invalid');
  }
  const database = openDatabase(databasePath);
  const lease = new InstanceLease(
    database,
    { holder: id, host: `synthetic-host-${id}`, profile: 'synthetic' },
    ttlMs,
  );
  emit({ event: 'ready', id });
  await delay(Math.max(0, startAt - Date.now()));
  const attemptedAt = Date.now();
  const initial = lease.tryAcquire(attemptedAt);
  if (initial.active) {
    const sendAccepted = lease.sendIfActive(Date.now());
    emit({
      event: 'active',
      id,
      at: attemptedAt,
      expiresAt: initial.expiresAt,
      sendAccepted,
    });
    await stayActive(database, lease, Math.max(10, Math.floor(ttlMs / 4)));
  }

  const sendAccepted = lease.sendIfActive(Date.now());
  emit({
    event: 'standby',
    id,
    at: attemptedAt,
    observedHolder: initial.holder,
    sendAccepted,
  });
  while (database.open) {
    await delay(pollIntervalMs);
    const now = Date.now();
    const attempt = lease.tryAcquire(now);
    if (attempt.active) {
      const takeoverSendAccepted = lease.sendIfActive(Date.now());
      emit({
        event: 'takeover',
        id,
        at: now,
        expiresAt: attempt.expiresAt,
        sendAccepted: takeoverSendAccepted,
      });
      database.close();
      return;
    }
  }
  throw new Error('standby database closed before takeover');
}

void main().catch(() => {
  process.stderr.write('{"error":"p17_worker_failed"}\n');
  process.exitCode = 1;
});
