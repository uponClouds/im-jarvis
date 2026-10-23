import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../packages/core/src/store/index.js';
import {
  InstanceLease,
  evaluateP17Evidence,
  initializeP17Schema,
  parseWorkerEvent,
  type P17Evidence,
} from './run.js';

const projectMigrations = fileURLToPath(
  new URL('../../db/migrations/', import.meta.url),
);
const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    if (database.open) database.close();
  }
});

function migratedDatabase(): SqliteDatabase {
  const database = openDatabase(':memory:');
  openDatabases.push(database);
  runMigrations(database, projectMigrations);
  initializeP17Schema(database);
  return database;
}

function evidence(overrides: Partial<P17Evidence> = {}): P17Evidence {
  return {
    processCount: 2,
    startupSkewMs: 3,
    initialActiveCount: 1,
    maxConcurrentActive: 1,
    nonHolderSendAccepted: false,
    crashSignalObserved: true,
    takeoverObserved: true,
    takeoverDelayMs: 605,
    takeoverDeadlineMs: 725,
    uniqueActiveHolderCount: 2,
    sendRecordCount: 2,
    unauthorizedSendRecordCount: 0,
    ...overrides,
  };
}

describe('P17 instance lease probe', () => {
  it('allows only one holder and gates sends on the live lease', () => {
    const database = migratedDatabase();
    const first = new InstanceLease(
      database,
      { holder: 'instance-a', host: 'synthetic-host-a', profile: 'synthetic' },
      600,
    );
    const second = new InstanceLease(
      database,
      { holder: 'instance-b', host: 'synthetic-host-b', profile: 'synthetic' },
      600,
    );

    expect(first.tryAcquire(1_000)).toMatchObject({
      active: true,
      holder: 'instance-a',
      expiresAt: 1_600,
    });
    expect(second.tryAcquire(1_000)).toMatchObject({
      active: false,
      holder: 'instance-a',
      expiresAt: 1_600,
    });
    expect(first.sendIfActive(1_001)).toBe(true);
    expect(second.sendIfActive(1_001)).toBe(false);
    expect(
      database
        .prepare('SELECT instance_id, ts FROM p17_probe_sends ORDER BY seq')
        .all(),
    ).toEqual([{ instance_id: 'instance-a', ts: 1_001 }]);
  });

  it('renews only the current holder and transfers at the expiry boundary', () => {
    const database = migratedDatabase();
    const first = new InstanceLease(
      database,
      { holder: 'instance-a', host: 'synthetic-host-a', profile: 'synthetic' },
      600,
    );
    const second = new InstanceLease(
      database,
      { holder: 'instance-b', host: 'synthetic-host-b', profile: 'synthetic' },
      600,
    );

    expect(first.tryAcquire(1_000).active).toBe(true);
    expect(second.heartbeat(1_100)).toBe(false);
    expect(first.heartbeat(1_100)).toBe(true);
    expect(second.tryAcquire(1_699).active).toBe(false);
    expect(second.tryAcquire(1_700)).toMatchObject({
      active: true,
      holder: 'instance-b',
      expiresAt: 2_300,
    });
    expect(first.heartbeat(1_701)).toBe(false);
    expect(first.sendIfActive(1_701)).toBe(false);
    expect(second.sendIfActive(1_701)).toBe(true);
  });

  it('parses only bounded worker events without arbitrary payloads', () => {
    expect(
      parseWorkerEvent(
        '{"event":"active","id":"instance-a","at":1000,"expiresAt":1600,"sendAccepted":true}',
      ),
    ).toEqual({
      event: 'active',
      id: 'instance-a',
      at: 1_000,
      expiresAt: 1_600,
      sendAccepted: true,
    });
    expect(() =>
      parseWorkerEvent(
        '{"event":"active","id":"instance-a","at":1000,"expiresAt":1600,"sendAccepted":true,"body":"unexpected"}',
      ),
    ).toThrow(/invalid worker event/u);
  });

  it('requires every P17 acceptance condition', () => {
    expect(evaluateP17Evidence(evidence())).toEqual({ passed: true });
    expect(
      evaluateP17Evidence(evidence({ processCount: 1 })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(evidence({ startupSkewMs: 101 })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(evidence({ initialActiveCount: 2 })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(evidence({ maxConcurrentActive: 2 })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(evidence({ nonHolderSendAccepted: true })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(evidence({ crashSignalObserved: false })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(evidence({ takeoverObserved: false })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(
        evidence({ takeoverDelayMs: 726 }),
      ).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(evidence({ uniqueActiveHolderCount: 1 })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(evidence({ sendRecordCount: 3 })).passed,
    ).toBe(false);
    expect(
      evaluateP17Evidence(
        evidence({ unauthorizedSendRecordCount: 1 }),
      ).passed,
    ).toBe(false);
  });
});
