-- 0002_approval_responder: C08 approval binding and crash-safe reply ledger.
ALTER TABLE approvals ADD COLUMN expires_at INTEGER;
ALTER TABLE approvals ADD COLUMN risk_level TEXT
  CHECK (risk_level IN ('L2','L3'));
ALTER TABLE approvals ADD COLUMN confirmation_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE approvals ADD COLUMN grant_id TEXT;
ALTER TABLE approvals ADD COLUMN grant_expires_at INTEGER;

CREATE TABLE approval_events (
  event_id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL REFERENCES approvals(id),
  received_at INTEGER NOT NULL
);

ALTER TABLE replies ADD COLUMN idempotency_key TEXT;
ALTER TABLE replies ADD COLUMN send_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE replies ADD COLUMN created_at INTEGER;

CREATE TABLE reply_pauses (
  conv_id TEXT PRIMARY KEY REFERENCES conversations(id),
  until_ts INTEGER NOT NULL,
  reason TEXT NOT NULL
);
