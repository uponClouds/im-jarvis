import { readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export interface SendLedger {
  version: 1;
  state: 'sending' | 'uncertain';
  operationId: string;
  idempotencyKey: string;
  sendAttempts: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

function parseLedger(contents: string): SendLedger {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents) as unknown;
  } catch {
    throw new Error('invalid P16 ledger');
  }
  if (
    !isRecord(parsed) ||
    !exactKeys(parsed, [
      'version',
      'state',
      'operationId',
      'idempotencyKey',
      'sendAttempts',
    ]) ||
    parsed.version !== 1 ||
    (parsed.state !== 'sending' && parsed.state !== 'uncertain') ||
    typeof parsed.operationId !== 'string' ||
    typeof parsed.idempotencyKey !== 'string' ||
    !Number.isInteger(parsed.sendAttempts) ||
    Number(parsed.sendAttempts) < 1
  ) {
    throw new Error('invalid P16 ledger');
  }
  return {
    version: 1,
    state: parsed.state,
    operationId: parsed.operationId,
    idempotencyKey: parsed.idempotencyKey,
    sendAttempts: Number(parsed.sendAttempts),
  };
}

export async function readLedger(path: string): Promise<SendLedger> {
  const contents = await readFile(path, 'utf8');
  return parseLedger(contents);
}

export async function writeLedger(
  path: string,
  ledger: SendLedger,
): Promise<void> {
  const temporaryPath = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.tmp`,
  );
  await writeFile(temporaryPath, `${JSON.stringify(ledger)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await rename(temporaryPath, path);
}

export async function recoverLedger(path: string): Promise<SendLedger> {
  const current = await readLedger(path);
  const recovered: SendLedger =
    current.state === 'sending'
      ? { ...current, state: 'uncertain' }
      : current;
  await writeLedger(path, recovered);
  return recovered;
}
