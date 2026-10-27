import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createStore,
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../core/src/store/index.js';
import type { IngestBatch, IngestMessage } from '../../core/src/ingest/index.js';
import type { TriageDecision } from './engine.js';
import { TriageRepository } from './store.js';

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

function ingestMessage(id: string, text: string): IngestMessage {
  return {
    platform: 'lark',
    messageId: id,
    conversationId: 'oc_synthetic_chat',
    conversationType: 'group',
    senderId: 'ou_synthetic_sender',
    senderIsBot: false,
    senderTenant: 'tenant_synthetic',
    messageType: 'text',
    text,
    mentions: [],
    timestamp: 1_000,
  };
}

function batch(...messages: IngestMessage[]): IngestBatch {
  return {
    key: 'synthetic-batch',
    openedAt: 1_000,
    dueAt: 2_000,
    messages,
  };
}

function decision(
  state: TriageDecision['state'],
  retainText: boolean,
): TriageDecision {
  return {
    state,
    relevance: state === 'DROPPED' ? 0.1 : 0.8,
    intent: 'question',
    riskHint: 'L0',
    injectionSuspect: false,
    needInfo: [],
    ruleHits: [],
    classifierStatus: 'used',
    model: 'synthetic-classifier',
    retainText,
    trace: ['RECEIVED', 'TRIAGED', state],
    shadow: { mode: 'shadow', remoteWriteCount: 0 },
  };
}

describe('TriageRepository', () => {
  it('keeps only metadata for low relevance and records no remote action', () => {
    const sqlite = database();
    const core = createStore(sqlite);
    core.upsertConversation({
      id: 'oc_synthetic_chat',
      platform: 'lark',
      type: 'group',
      pausedByOwner: false,
    });
    for (const input of [
      ingestMessage('om_low', 'LOW SYNTHETIC BODY'),
      ingestMessage('om_high', 'HIGH SYNTHETIC BODY'),
    ]) {
      core.insertMessage({
        platform: input.platform,
        msgId: input.messageId,
        convId: input.conversationId,
        senderId: input.senderId,
        senderTenant: input.senderTenant,
        text: input.text,
        mentions: input.mentions,
        timestamp: input.timestamp,
        via: 'poll',
        ingestedAt: 1_000,
        retentionUntil: 2_000,
        retainText: true,
      });
    }
    const repository = new TriageRepository(sqlite, {
      now: () => 5_000,
      retentionMs: 60_000,
    });

    repository.record(
      batch(ingestMessage('om_low', 'LOW SYNTHETIC BODY')),
      decision('DROPPED', false),
    );
    repository.record(
      batch(ingestMessage('om_high', 'HIGH SYNTHETIC BODY')),
      decision('PLANNING', true),
    );

    expect(
      sqlite
        .prepare('SELECT msg_id, text, retention_until FROM messages ORDER BY msg_id')
        .all(),
    ).toEqual([
      {
        msg_id: 'om_high',
        text: 'HIGH SYNTHETIC BODY',
        retention_until: 65_000,
      },
      { msg_id: 'om_low', text: null, retention_until: 65_000 },
    ]);
    expect(
      sqlite
        .prepare(
          'SELECT relevance, intent, risk_hint, injection_suspect, model FROM triage_results ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        relevance: 0.1,
        intent: 'question',
        risk_hint: 'L0',
        injection_suspect: 0,
        model: 'synthetic-classifier',
      },
      {
        relevance: 0.8,
        intent: 'question',
        risk_hint: 'L0',
        injection_suspect: 0,
        model: 'synthetic-classifier',
      },
    ]);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({
      count: 0,
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM replies').get()).toEqual({
      count: 0,
    });
  });

  it('rolls back the whole batch if any source message is missing', () => {
    const sqlite = database();
    const core = createStore(sqlite);
    core.insertMessage({
      platform: 'lark',
      msgId: 'om_present',
      convId: 'oc_synthetic_chat',
      senderId: 'ou_synthetic_sender',
      text: 'PRESENT SYNTHETIC BODY',
      timestamp: 1_000,
      via: 'poll',
      ingestedAt: 1_000,
      retentionUntil: 2_000,
      retainText: true,
    });
    const repository = new TriageRepository(sqlite, {
      now: () => 5_000,
      retentionMs: 60_000,
    });

    expect(() =>
      repository.record(
        batch(
          ingestMessage('om_present', 'PRESENT SYNTHETIC BODY'),
          ingestMessage('om_missing', 'MISSING SYNTHETIC BODY'),
        ),
        decision('DROPPED', false),
      ),
    ).toThrow('triage source message missing');
    expect(
      sqlite.prepare('SELECT text FROM messages WHERE msg_id = ?').get('om_present'),
    ).toEqual({ text: 'PRESENT SYNTHETIC BODY' });
    expect(
      sqlite.prepare('SELECT COUNT(*) AS count FROM triage_results').get(),
    ).toEqual({ count: 0 });
  });

  it('rejects remote-write evidence and unsafe retention bounds', () => {
    const sqlite = database();
    expect(
      () =>
        new TriageRepository(sqlite, {
          now: () => 1_000,
          retentionMs: -1,
        }),
    ).toThrow('retention duration');
    const repository = new TriageRepository(sqlite, {
      now: () => Number.MAX_SAFE_INTEGER,
      retentionMs: 1,
    });
    expect(() =>
      repository.record(batch(ingestMessage('om_missing', 'body')), {
        ...decision('PLANNING', true),
        shadow: { mode: 'shadow', remoteWriteCount: 1 as 0 },
      }),
    ).toThrow('remote write');
    expect(() =>
      repository.record(
        batch(ingestMessage('om_missing', 'body')),
        decision('PLANNING', true),
      ),
    ).toThrow('retention timestamp');
  });
});
