/** P16 OWNER worker. The start mode is intentionally killed after remote send. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { recoverLedger, writeLedger } from './ledger.js';

const execFileAsync = promisify(execFile);

function emit(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validIdentifier(value: string | undefined, prefix: string): value is string {
  return value !== undefined && new RegExp(`^${prefix}[A-Za-z0-9_-]+$`, 'u').test(value);
}

async function runStart(
  ledgerPath: string,
  chatId: string,
  operationId: string,
  idempotencyKey: string,
  profile: string | undefined,
): Promise<never> {
  await writeLedger(ledgerPath, {
    version: 1,
    state: 'sending',
    operationId,
    idempotencyKey,
    sendAttempts: 1,
  });
  const args = [
    'im',
    '+messages-send',
    '--as',
    'user',
    '--chat-id',
    chatId,
    '--text',
    'P16 synthetic uncertain-send test.',
    '--idempotency-key',
    idempotencyKey,
    '--format',
    'json',
  ];
  if (profile !== undefined) args.push('--profile', profile);
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('lark-cli', args, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    }));
  } catch {
    throw new Error('P16 synthetic send failed');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('P16 synthetic send returned invalid JSON');
  }
  if (!isRecord(parsed) || parsed.ok !== true) {
    throw new Error('P16 synthetic send was not accepted');
  }
  emit({ event: 'remote_send_completed' });
  return await new Promise<never>(() => {
    setInterval(() => undefined, 1_000);
  });
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const ledgerPath = process.argv[3];
  if (ledgerPath === undefined) throw new Error('ledger path missing');
  if (mode === 'recover') {
    const recovered = await recoverLedger(ledgerPath);
    emit({
      event: 'recovered',
      state: recovered.state,
      sendAttempts: recovered.sendAttempts,
    });
    return;
  }
  const chatId = process.argv[4];
  const operationId = process.argv[5];
  const idempotencyKey = process.argv[6];
  const profile = process.argv[7] || undefined;
  if (
    mode !== 'start' ||
    !validIdentifier(chatId, 'oc_') ||
    operationId === undefined ||
    idempotencyKey === undefined
  ) {
    throw new Error('P16 worker arguments invalid');
  }
  await runStart(ledgerPath, chatId, operationId, idempotencyKey, profile);
}

void main().catch(() => {
  process.stderr.write('{"error":"p16_worker_failed"}\n');
  process.exitCode = 1;
});
