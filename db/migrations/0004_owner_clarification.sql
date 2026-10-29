-- Private questions are never reply drafts and never authorize a business write.
CREATE TABLE owner_clarifications (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  nonce TEXT NOT NULL UNIQUE,
  card_msg_id TEXT UNIQUE,
  request_json TEXT NOT NULL,
  question TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  answer TEXT,
  state TEXT NOT NULL CHECK (state IN
    ('sending','pending','answered','consumed','expired','cancelled','uncertain')),
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  expires_at INTEGER NOT NULL,
  retention_until INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_owner_clarifications_active ON owner_clarifications(task_id)
WHERE state IN ('sending','pending','answered');
CREATE INDEX idx_owner_clarifications_retention ON owner_clarifications(retention_until);
