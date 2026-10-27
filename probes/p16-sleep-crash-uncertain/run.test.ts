import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  readLedger,
  recoverLedger,
  writeLedger,
  type SendLedger,
} from './ledger.js';
import {
  buildHistoryArgs,
  evaluateP16,
  parseHistoryMessages,
  summarizeCatchUp,
  type P16Evidence,
} from './run.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function temporaryLedger(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'p16-ledger-test-'));
  temporaryDirectories.push(directory);
  return join(directory, 'ledger.json');
}

describe('P16 sleep catch-up and uncertain recovery probe', () => {
  it('builds a bounded raw user history request with second timestamps', () => {
    expect(
      buildHistoryArgs(
        'oc_synthetic_test_chat',
        '2026-10-25T10:00:00.000Z',
        '2026-10-25T10:30:00.000Z',
        'synthetic-profile',
      ),
    ).toEqual([
      'api',
      'GET',
      '/open-apis/im/v1/messages',
      '--as',
      'user',
      '--params',
      JSON.stringify({
        container_id_type: 'chat',
        container_id: 'oc_synthetic_test_chat',
        start_time: '1792922400',
        end_time: '1792924200',
        sort_type: 'ByCreateTimeAsc',
        page_size: 50,
      }),
      '--format',
      'json',
      '--profile',
      'synthetic-profile',
    ]);
  });

  it('parses only identifiers and deduplicates the catch-up window', () => {
    const messages = parseHistoryMessages(
      JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              message_id: 'om_synthetic_a',
              create_time: '1792922400',
              content: 'SYNTHETIC BODY MUST NOT LEAK',
              sender: { id: 'ou_synthetic' },
            },
            { message_id: 'om_synthetic_a', create_time: '1792922400' },
            { message_id: 'om_synthetic_b', create_time: '1792922401' },
          ],
        },
      }),
    );
    expect(messages).toEqual([
      { messageId: 'om_synthetic_a', createTimeMs: 1_792_922_400_000 },
      { messageId: 'om_synthetic_a', createTimeMs: 1_792_922_400_000 },
      { messageId: 'om_synthetic_b', createTimeMs: 1_792_922_401_000 },
    ]);
    expect(summarizeCatchUp(messages, 2)).toEqual({
      rawCount: 3,
      uniqueCount: 2,
      duplicateCount: 1,
      expectedCount: 2,
      missingCount: 0,
    });
    expect(JSON.stringify(messages)).not.toContain('SYNTHETIC BODY');
    expect(JSON.stringify(messages)).not.toContain('ou_synthetic');
  });

  it('atomically records sending and recovers it as uncertain without replay', async () => {
    const ledgerPath = await temporaryLedger();
    const sending: SendLedger = {
      version: 1,
      state: 'sending',
      operationId: 'synthetic-operation',
      idempotencyKey: 'synthetic-idempotency',
      sendAttempts: 1,
    };
    await writeLedger(ledgerPath, sending);
    expect(await readLedger(ledgerPath)).toEqual(sending);

    const recovered = await recoverLedger(ledgerPath);
    expect(recovered).toEqual({ ...sending, state: 'uncertain' });
    expect(recovered.sendAttempts).toBe(1);
    expect(await readLedger(ledgerPath)).toEqual(recovered);
  });

  it('rejects malformed ledgers without returning their contents', async () => {
    const ledgerPath = await temporaryLedger();
    await writeFile(ledgerPath, '{"token":"SYNTHETIC SECRET"}', 'utf8');
    await expect(readLedger(ledgerPath)).rejects.toThrow('invalid P16 ledger');
    expect(await readFile(ledgerPath, 'utf8')).toContain('SYNTHETIC SECRET');
  });

  it('requires exact catch-up and uncertain no-replay evidence', () => {
    const evidence: P16Evidence = {
      sleepDurationMs: 1_800_000,
      expectedCatchUpCount: 3,
      catchUpUniqueCount: 3,
      catchUpDuplicateCount: 0,
      crashSignalObserved: true,
      remoteSendCompletedBeforeCrash: true,
      recoveredState: 'uncertain',
      sendAttemptsBeforeRecovery: 1,
      sendAttemptsAfterRecovery: 1,
      automaticReplayObserved: false,
    };
    expect(evaluateP16(evidence)).toEqual({ passed: true });
    expect(
      evaluateP16({ ...evidence, automaticReplayObserved: true }).passed,
    ).toBe(false);
    expect(
      evaluateP16({ ...evidence, catchUpUniqueCount: 2 }).passed,
    ).toBe(false);
  });
});
