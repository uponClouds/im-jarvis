import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  openDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../store/index.js';
import { InstanceLease } from './index.js';

const migrations = fileURLToPath(
  new URL('../../../../db/migrations/', import.meta.url),
);
const temporaryDirectories: string[] = [];
const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    if (database.open) database.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function databasePair(): [SqliteDatabase, SqliteDatabase] {
  const directory = mkdtempSync(join(tmpdir(), 'im-steward-lease-'));
  temporaryDirectories.push(directory);
  const filename = join(directory, 'state.sqlite');
  const first = openDatabase(filename);
  const second = openDatabase(filename);
  openDatabases.push(first, second);
  runMigrations(first, migrations);
  return [first, second];
}

describe('InstanceLease', () => {
  it('selects one holder, renews atomically and transfers at expiry', () => {
    const [firstDatabase, secondDatabase] = databasePair();
    const first = new InstanceLease(
      firstDatabase,
      { holder: 'instance-a', host: 'host-a', profile: 'mac-local' },
      600,
    );
    const second = new InstanceLease(
      secondDatabase,
      { holder: 'instance-b', host: 'host-b', profile: 'mac-local' },
      600,
    );

    expect(first.tryAcquire(1_000)).toEqual({
      active: true,
      holder: 'instance-a',
      expiresAt: 1_600,
    });
    expect(second.tryAcquire(1_000)).toEqual({
      active: false,
      holder: 'instance-a',
      expiresAt: 1_600,
    });
    expect(first.heartbeat(1_100)).toBe(true);
    expect(second.heartbeat(1_100)).toBe(false);
    expect(second.tryAcquire(1_699).active).toBe(false);
    expect(second.tryAcquire(1_700)).toEqual({
      active: true,
      holder: 'instance-b',
      expiresAt: 2_300,
    });
    expect(first.heartbeat(1_701)).toBe(false);
  });

  it('runs the send ledger callback only for a live holder', () => {
    const [firstDatabase, secondDatabase] = databasePair();
    const first = new InstanceLease(
      firstDatabase,
      { holder: 'instance-a', host: 'host-a', profile: 'mac-local' },
      600,
    );
    const second = new InstanceLease(
      secondDatabase,
      { holder: 'instance-b', host: 'host-b', profile: 'mac-local' },
      600,
    );
    expect(first.tryAcquire(1_000).active).toBe(true);

    let calls = 0;
    expect(
      second.executeIfActive(1_001, () => {
        calls += 1;
        return 'forbidden';
      }),
    ).toEqual({ executed: false });
    expect(
      first.executeIfActive(1_001, () => {
        calls += 1;
        return 'recorded';
      }),
    ).toEqual({ executed: true, value: 'recorded' });
    expect(calls).toBe(1);
  });

  it('releases only its own lease', () => {
    const [firstDatabase, secondDatabase] = databasePair();
    const first = new InstanceLease(
      firstDatabase,
      { holder: 'instance-a', host: 'host-a', profile: 'mac-local' },
      600,
    );
    const second = new InstanceLease(
      secondDatabase,
      { holder: 'instance-b', host: 'host-b', profile: 'mac-local' },
      600,
    );
    expect(first.tryAcquire(1_000).active).toBe(true);
    expect(second.release()).toBe(false);
    expect(first.release()).toBe(true);
    expect(second.tryAcquire(1_001).active).toBe(true);
  });

  it('rolls back the gated ledger callback when it throws', () => {
    const [database] = databasePair();
    const lease = new InstanceLease(
      database,
      { holder: 'instance-a', host: 'host-a', profile: 'mac-local' },
      600,
    );
    expect(lease.tryAcquire(1_000).active).toBe(true);
    database.exec('CREATE TABLE synthetic_send_ledger (id INTEGER PRIMARY KEY)');

    expect(() =>
      lease.executeIfActive(1_001, () => {
        database.exec('INSERT INTO synthetic_send_ledger (id) VALUES (1)');
        throw new Error('synthetic failure');
      }),
    ).toThrow('synthetic failure');
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM synthetic_send_ledger').get(),
    ).toEqual({ count: 0 });
  });

  it('rejects invalid identities, TTLs and timestamps', () => {
    const [database] = databasePair();
    expect(
      () =>
        new InstanceLease(
          database,
          { holder: '', host: 'host-a', profile: 'mac-local' },
          600,
        ),
    ).toThrow('lease identity fields');
    expect(
      () =>
        new InstanceLease(
          database,
          { holder: 'instance-a', host: '', profile: 'mac-local' },
          600,
        ),
    ).toThrow('lease identity fields');
    expect(
      () =>
        new InstanceLease(
          database,
          { holder: 'instance-a', host: 'host-a', profile: 'mac-local' },
          0,
        ),
    ).toThrow('lease TTL');
    const lease = new InstanceLease(
      database,
      { holder: 'instance-a', host: 'host-a', profile: 'mac-local' },
      600,
    );
    expect(() => lease.tryAcquire(-1)).toThrow('lease timestamp');
    expect(() => lease.tryAcquire(Number.MAX_SAFE_INTEGER)).toThrow(
      'lease expiry',
    );
    expect(() => lease.heartbeat(Number.MAX_SAFE_INTEGER)).toThrow(
      'lease expiry',
    );
  });
});
