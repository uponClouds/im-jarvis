import type { SqliteDatabase } from '../../packages/core/src/store/index.js';

export interface LeaseIdentity {
  holder: string;
  host: string;
  profile: string;
}

export interface LeaseAttempt {
  active: boolean;
  holder: string;
  expiresAt: number;
}

interface LeaseRow {
  holder: string;
  expires_at: number;
}

export function initializeP17Schema(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS p17_probe_sends (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      lease_expires_at INTEGER NOT NULL
    )
  `);
}

export class InstanceLease {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly identity: LeaseIdentity,
    private readonly ttlMs: number,
  ) {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new TypeError('lease TTL must be a positive integer');
    }
  }

  tryAcquire(now: number): LeaseAttempt {
    const expiresAt = now + this.ttlMs;
    const acquired = this.database
      .prepare<
        [string, string, string, number, number],
        LeaseRow
      >(
        `INSERT INTO instance_lease
          (singleton, holder, host, profile, expires_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET
           holder = excluded.holder,
           host = excluded.host,
           profile = excluded.profile,
           expires_at = excluded.expires_at
         WHERE instance_lease.holder = excluded.holder
            OR instance_lease.expires_at <= ?
         RETURNING holder, expires_at`,
      )
      .get(
        this.identity.holder,
        this.identity.host,
        this.identity.profile,
        expiresAt,
        now,
      );
    if (acquired !== undefined) {
      return {
        active: acquired.holder === this.identity.holder,
        holder: acquired.holder,
        expiresAt: acquired.expires_at,
      };
    }
    const current = this.current();
    if (current === undefined) {
      throw new Error('lease row disappeared after acquisition attempt');
    }
    return {
      active: false,
      holder: current.holder,
      expiresAt: current.expires_at,
    };
  }

  heartbeat(now: number): boolean {
    return (
      this.database
        .prepare(
          `UPDATE instance_lease
           SET expires_at = ?
           WHERE singleton = 1
             AND holder = ?
             AND host = ?
             AND profile = ?
             AND expires_at > ?`,
        )
        .run(
          now + this.ttlMs,
          this.identity.holder,
          this.identity.host,
          this.identity.profile,
          now,
        ).changes === 1
    );
  }

  sendIfActive(now: number): boolean {
    const send = this.database.transaction(() => {
      const current = this.current();
      if (
        current === undefined ||
        current.holder !== this.identity.holder ||
        current.expires_at <= now
      ) {
        return false;
      }
      this.database
        .prepare(
          `INSERT INTO p17_probe_sends
            (instance_id, ts, lease_expires_at)
           VALUES (?, ?, ?)`,
        )
        .run(this.identity.holder, now, current.expires_at);
      return true;
    });
    return send.immediate();
  }

  private current(): LeaseRow | undefined {
    return this.database
      .prepare<[], LeaseRow>(
        'SELECT holder, expires_at FROM instance_lease WHERE singleton = 1',
      )
      .get();
  }
}
