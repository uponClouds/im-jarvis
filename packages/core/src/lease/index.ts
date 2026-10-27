import type { Profile } from '../config/index.js';
import type { SqliteDatabase } from '../store/index.js';

export interface LeaseIdentity {
  holder: string;
  host: string;
  profile: Profile;
}

export interface LeaseAttempt {
  active: boolean;
  holder: string;
  expiresAt: number;
}

export type LeaseExecution<T> =
  | { executed: false }
  | { executed: true; value: T };

interface LeaseRow {
  holder: string;
  host: string;
  profile: string;
  expires_at: number;
}

function assertTimestamp(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new TypeError('lease timestamp must be a non-negative safe integer');
  }
}

function assertIdentity(identity: LeaseIdentity): void {
  if (
    identity.holder.length === 0 ||
    identity.host.length === 0 ||
    identity.holder.length > 256 ||
    identity.host.length > 256
  ) {
    throw new TypeError('lease identity fields must contain 1 to 256 characters');
  }
}

export class InstanceLease {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly identity: LeaseIdentity,
    private readonly ttlMs: number,
  ) {
    assertIdentity(identity);
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new TypeError('lease TTL must be a positive safe integer');
    }
  }

  tryAcquire(now: number): LeaseAttempt {
    assertTimestamp(now);
    const expiresAt = now + this.ttlMs;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new RangeError('lease expiry exceeds the safe integer range');
    }
    const acquired = this.database
      .prepare<[string, string, Profile, number, number], LeaseRow>(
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
         RETURNING holder, host, profile, expires_at`,
      )
      .get(
        this.identity.holder,
        this.identity.host,
        this.identity.profile,
        expiresAt,
        now,
      );

    const row = acquired ?? this.current();
    if (row === undefined) {
      throw new Error('lease row disappeared after acquisition attempt');
    }
    return {
      active: row.holder === this.identity.holder,
      holder: row.holder,
      expiresAt: row.expires_at,
    };
  }

  heartbeat(now: number): boolean {
    assertTimestamp(now);
    const expiresAt = now + this.ttlMs;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new RangeError('lease expiry exceeds the safe integer range');
    }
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
          expiresAt,
          this.identity.holder,
          this.identity.host,
          this.identity.profile,
          now,
        ).changes === 1
    );
  }

  executeIfActive<T>(now: number, action: () => T): LeaseExecution<T> {
    assertTimestamp(now);
    const execute = this.database.transaction((): LeaseExecution<T> => {
      const row = this.current();
      if (
        row === undefined ||
        row.holder !== this.identity.holder ||
        row.host !== this.identity.host ||
        row.profile !== this.identity.profile ||
        row.expires_at <= now
      ) {
        return { executed: false };
      }
      return { executed: true, value: action() };
    });
    return execute.immediate();
  }

  release(): boolean {
    return (
      this.database
        .prepare(
          `DELETE FROM instance_lease
           WHERE singleton = 1
             AND holder = ?
             AND host = ?
             AND profile = ?`,
        )
        .run(
          this.identity.holder,
          this.identity.host,
          this.identity.profile,
        ).changes === 1
    );
  }

  private current(): LeaseRow | undefined {
    return this.database
      .prepare<[], LeaseRow>(
        `SELECT holder, host, profile, expires_at
         FROM instance_lease
         WHERE singleton = 1`,
      )
      .get();
  }
}
