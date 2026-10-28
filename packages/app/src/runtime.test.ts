import { describe, expect, it } from 'vitest';

import { openDatabase, runMigrations } from '../../core/src/store/index.js';
import {
  runOnce,
  startRuntime,
  type RuntimeComponent,
} from './runtime.js';

const configText = 'version: 4\nactive_profile: mac-local\n';

function component(name: string, events: string[]): RuntimeComponent {
  return {
    name,
    async start() {
      events.push(`start:${name}`);
    },
    async stop() {
      events.push(`stop:${name}`);
    },
  };
}

describe('runtime composition', () => {
  it.each([true, false])('recovers crash leftovers before components only when lease-owned: %s', async (active) => {
    const database = openDatabase(':memory:');
    const migrationsDirectory = new URL('../../../db/migrations/', import.meta.url);
    runMigrations(database, migrationsDirectory.pathname);
    database.prepare(`INSERT INTO conversations (id, platform, type)
      VALUES ('synthetic-recovery', 'synthetic-im', 'p2p')`).run();
    for (const [id, state] of [['synthetic-send', 'SENDING'], ['synthetic-execute', 'EXECUTING']]) {
      database.prepare(`INSERT INTO tasks
        (id,conv_id,request_ids_json,state,mode,created_at,idempotency_key)
        VALUES (?,'synthetic-recovery','[]',?,'ask',1,?)`).run(id, state, `key-${id}`);
    }
    database.prepare(`INSERT INTO replies (id,task_id,draft,state,send_attempts)
      VALUES ('synthetic-reply','synthetic-send','Synthetic draft','sending',1)`).run();
    database.prepare(`INSERT INTO intents
      (task_id,seq,service,tool,args_json,args_hash,level,decision,status)
      VALUES ('synthetic-execute',1,'synthetic','write','{}',?,'L2','require_approval','approved')`)
      .run('a'.repeat(64));
    if (!active) database.prepare(`INSERT INTO instance_lease
      (singleton,holder,host,profile,expires_at)
      VALUES (1,'other-instance','synthetic-host','mac-local',31000)`).run();
    let started = false;
    const runtime = await startRuntime({
      configText, database, migrationsDirectory,
      configOptions: { env: { IM_STEWARD_PLATFORM: 'darwin' }, hostname: 'synthetic-host', realpath: () => null },
      identity: { holder: 'recovery-instance', host: 'synthetic-host', profile: 'mac-local' },
      leaseTtlMs: 30_000, now: () => 1_000,
      components: [{
        name: 'synthetic-callback-listener',
        async start() {
          started = true;
          expect(database.prepare('SELECT DISTINCT state FROM tasks').all()).toEqual([{ state: 'UNCERTAIN' }]);
          expect(database.prepare('SELECT state,send_attempts FROM replies').get())
            .toEqual({ state: 'uncertain', send_attempts: 1 });
          expect(database.prepare('SELECT status FROM intents').get()).toEqual({ status: 'uncertain' });
        },
        async stop() {},
      }],
    });
    try {
      expect(runtime.active).toBe(active);
      expect(started).toBe(active);
      if (!active) {
        expect(database.prepare('SELECT state FROM replies').get()).toEqual({ state: 'sending' });
        expect(database.prepare('SELECT COUNT(*) AS count FROM audit_log').get()).toEqual({ count: 0 });
      }
    } finally { await runtime.stop(); }
  });

  it('starts in order, enforces secure defaults and stops in reverse order', async () => {
    const database = openDatabase(':memory:');
    const events: string[] = [];
    const runtime = await startRuntime({
      configText,
      configOptions: {
        env: { IM_STEWARD_PLATFORM: 'darwin' },
        hostname: 'synthetic-host',
        realpath: () => null,
      },
      database,
      migrationsDirectory: new URL('../../../db/migrations/', import.meta.url),
      identity: {
        holder: 'instance-a',
        host: 'synthetic-host',
        profile: 'mac-local',
      },
      leaseTtlMs: 30_000,
      now: () => 1_000,
      components: [component('first', events), component('second', events)],
    });

    expect(runtime.active).toBe(true);
    expect(runtime.context.config.mode.global).toBe('shadow');
    expect(runtime.context.config.host.profiles['mac-local']?.read_allow).toEqual([]);
    expect(events).toEqual(['start:first', 'start:second']);
    await runtime.stop();
    expect(events).toEqual([
      'start:first',
      'start:second',
      'stop:second',
      'stop:first',
    ]);
    expect(database.open).toBe(false);
  });

  it('cleans up already-started components when a later stage fails', async () => {
    const database = openDatabase(':memory:');
    const events: string[] = [];
    const failing: RuntimeComponent = {
      name: 'failing',
      async start() {
        events.push('start:failing');
        throw new Error('synthetic failure');
      },
      async stop() {
        events.push('stop:failing');
      },
    };

    await expect(
      startRuntime({
        configText,
        configOptions: {
          env: { IM_STEWARD_PLATFORM: 'darwin' },
          hostname: 'synthetic-host',
          realpath: () => null,
        },
        database,
        migrationsDirectory: new URL('../../../db/migrations/', import.meta.url),
        identity: {
          holder: 'instance-a',
          host: 'synthetic-host',
          profile: 'mac-local',
        },
        leaseTtlMs: 30_000,
        now: () => 1_000,
        components: [component('first', events), failing],
      }),
    ).rejects.toThrow('runtime component failed: failing');
    expect(events).toEqual(['start:first', 'start:failing', 'stop:first']);
    expect(database.open).toBe(false);
  });

  it('runs one synthetic cycle only when the instance owns the lease', async () => {
    const database = openDatabase(':memory:');
    const cycles: string[] = [];
    const result = await runOnce(
      {
        configText,
        configOptions: {
          env: { IM_STEWARD_PLATFORM: 'darwin' },
          hostname: 'synthetic-host',
          realpath: () => null,
        },
        database,
        migrationsDirectory: new URL('../../../db/migrations/', import.meta.url),
        identity: {
          holder: 'instance-a',
          host: 'synthetic-host',
          profile: 'mac-local',
        },
        leaseTtlMs: 30_000,
        now: () => 1_000,
        components: [],
      },
      async (context) => {
        cycles.push(context.profile);
      },
    );

    expect(result).toEqual({ active: true, cycleCompleted: true });
    expect(cycles).toEqual(['mac-local']);
    expect(database.open).toBe(false);
  });

  it('refuses to start when the audit chain is damaged', async () => {
    const database = openDatabase(':memory:');
    runMigrations(database, new URL('../../../db/migrations/', import.meta.url).pathname);
    database.prepare(
      `INSERT INTO audit_log
        (ts, kind, ref_id, payload_json, prev_hash, hash)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(1, 'synthetic', null, '{}', '0'.repeat(64), 'f'.repeat(64));

    await expect(
      startRuntime({
        configText,
        configOptions: {
          env: { IM_STEWARD_PLATFORM: 'darwin' },
          hostname: 'synthetic-host',
          realpath: () => null,
        },
        database,
        migrationsDirectory: new URL('../../../db/migrations/', import.meta.url),
        identity: {
          holder: 'instance-a',
          host: 'synthetic-host',
          profile: 'mac-local',
        },
        leaseTtlMs: 30_000,
        now: () => 1_000,
        components: [],
      }),
    ).rejects.toThrow('audit chain verification failed');
    expect(database.open).toBe(false);
  });

  it('refuses ask unless owner-identity replies are explicitly enabled', async () => {
    const database = openDatabase(':memory:');
    await expect(
      startRuntime({
        configText: [
          'version: 4',
          'active_profile: mac-local',
          'mode:',
          '  global: ask',
        ].join('\n'),
        configOptions: {
          env: { IM_STEWARD_PLATFORM: 'darwin' },
          hostname: 'synthetic-host',
          realpath: () => null,
        },
        database,
        migrationsDirectory: new URL('../../../db/migrations/', import.meta.url),
        identity: {
          holder: 'instance-a',
          host: 'synthetic-host',
          profile: 'mac-local',
        },
        leaseTtlMs: 30_000,
        now: () => 1_000,
        components: [],
      }),
    ).rejects.toThrow('ask runtime requires explicitly enabled owner replies');
    expect(database.open).toBe(false);
  });

  it('starts explicit ask and auto modes with enabled owner replies', async () => {
    const askDatabase = openDatabase(':memory:');
    const runtime = await startRuntime({
      configText: [
        'version: 4',
        'active_profile: mac-local',
        'mode: { global: ask, overrides: [] }',
        'reply: { enabled: true, identity: owner }',
      ].join('\n'),
      configOptions: {
        env: { IM_STEWARD_PLATFORM: 'darwin' },
        hostname: 'synthetic-host',
        realpath: () => null,
      },
      database: askDatabase,
      migrationsDirectory: new URL('../../../db/migrations/', import.meta.url),
      identity: {
        holder: 'instance-a',
        host: 'synthetic-host',
        profile: 'mac-local',
      },
      leaseTtlMs: 30_000,
      now: () => 1_000,
      components: [],
    });
    expect(runtime.context.config.mode.global).toBe('ask');
    await runtime.stop();

    const autoDatabase = openDatabase(':memory:');
    const autoRuntime = await startRuntime({
      configText: [
        'version: 4',
        'active_profile: mac-local',
        'mode: { global: auto, overrides: [] }',
        'reply: { enabled: true, identity: owner }',
      ].join('\n'),
      configOptions: {
        env: { IM_STEWARD_PLATFORM: 'darwin' },
        hostname: 'synthetic-host',
        realpath: () => null,
      },
      database: autoDatabase,
      migrationsDirectory: new URL('../../../db/migrations/', import.meta.url),
      identity: {
        holder: 'instance-a',
        host: 'synthetic-host',
        profile: 'mac-local',
      },
      leaseTtlMs: 30_000,
      now: () => 1_000,
      components: [],
    });
    expect(autoRuntime.context.config.mode.global).toBe('auto');
    await autoRuntime.stop();
  });

  it('heartbeats only while running and reports component cleanup failure safely', async () => {
    const database = openDatabase(':memory:');
    const failingStop: RuntimeComponent = {
      name: 'failing-stop',
      async start() {},
      async stop() {
        throw new Error('sensitive cleanup detail');
      },
    };
    const runtime = await startRuntime({
      configText,
      configOptions: {
        env: { IM_STEWARD_PLATFORM: 'darwin' },
        hostname: 'synthetic-host',
        realpath: () => null,
      },
      database,
      migrationsDirectory: new URL('../../../db/migrations/', import.meta.url),
      identity: {
        holder: 'instance-a',
        host: 'synthetic-host',
        profile: 'mac-local',
      },
      leaseTtlMs: 30_000,
      now: () => 1_000,
      components: [failingStop],
    });

    expect(runtime.heartbeat()).toBe(true);
    await expect(runtime.stop()).rejects.toThrow(
      'runtime component cleanup failed',
    );
    expect(runtime.heartbeat()).toBe(false);
    await expect(runtime.stop()).resolves.toBeUndefined();
    expect(database.open).toBe(false);
  });
});
