-- 0001_init: 核心表。SQLite（WAL）。时间戳统一为 unix 毫秒。
PRAGMA foreign_keys = ON;

CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  platform TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  conv_id TEXT NOT NULL,
  thread_id TEXT,
  sender_id TEXT NOT NULL,
  sender_is_bot INTEGER NOT NULL DEFAULT 0,
  sender_tenant TEXT,
  text TEXT,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  ts INTEGER NOT NULL,
  via TEXT NOT NULL CHECK (via IN ('poll','event')),
  edited_at INTEGER,
  recalled_at INTEGER,
  ingested_at INTEGER NOT NULL,
  retention_until INTEGER NOT NULL,
  UNIQUE (platform, msg_id)
);
CREATE INDEX idx_messages_conv_ts ON messages(conv_id, ts);
CREATE INDEX idx_messages_retention ON messages(retention_until);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('p2p','group')),
  name TEXT,
  mode_override TEXT CHECK (mode_override IN ('shadow','ask','auto')),
  paused_by_owner INTEGER NOT NULL DEFAULT 0,
  cursor TEXT,
  owner_last_active_ts INTEGER
);

CREATE TABLE requesters (
  id TEXT PRIMARY KEY,
  platform_user_id TEXT NOT NULL,
  name TEXT,
  dept TEXT,
  tenant TEXT,
  trust_level INTEGER NOT NULL DEFAULT 0,
  mode_override TEXT CHECK (mode_override IN ('shadow','ask','auto'))
);

CREATE TABLE triage_results (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  relevance REAL,
  intent TEXT,
  risk_hint TEXT CHECK (risk_hint IN ('L0','L1','L2','L3','L4')),
  injection_suspect INTEGER NOT NULL DEFAULT 0,
  rule_hits_json TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  ts INTEGER NOT NULL
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  conv_id TEXT NOT NULL REFERENCES conversations(id),
  request_ids_json TEXT NOT NULL,
  skill TEXT,
  state TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('shadow','ask','auto')),
  risk_level TEXT CHECK (risk_level IN ('L0','L1','L2','L3','L4')),
  plan_hash TEXT,
  created_at INTEGER NOT NULL,
  deadline INTEGER,
  idempotency_key TEXT NOT NULL UNIQUE
);
CREATE INDEX idx_tasks_state ON tasks(state);

CREATE TABLE selftests (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  provider TEXT NOT NULL,
  profile TEXT NOT NULL,
  results_json TEXT NOT NULL,
  passed INTEGER NOT NULL
);

-- 没有通过的自检就不得有 agent_run（INV-10）：应用层校验 + 下面的触发器双保险
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  phase TEXT NOT NULL CHECK (phase IN ('plan','execute')),
  adapter TEXT NOT NULL,
  sandbox_provider TEXT NOT NULL,
  selftest_id INTEGER NOT NULL REFERENCES selftests(id),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  exit_code INTEGER,
  output_json TEXT,
  cost REAL
);
CREATE TRIGGER trg_agent_runs_require_passed_selftest
BEFORE INSERT ON agent_runs
WHEN (SELECT passed FROM selftests WHERE id = NEW.selftest_id) IS NOT 1
BEGIN
  SELECT RAISE(ABORT, 'INV-10: agent run requires a passed selftest');
END;

CREATE TABLE intents (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  seq INTEGER NOT NULL,
  service TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  targets_json TEXT NOT NULL DEFAULT '{}',
  level TEXT NOT NULL CHECK (level IN ('L0','L1','L2','L3','L4')),
  decision TEXT NOT NULL CHECK (decision IN ('allow','record_intent','require_approval','deny')),
  status TEXT NOT NULL DEFAULT 'recorded'
    CHECK (status IN ('recorded','approved','executed','failed','skipped','uncertain')),
  result_ref TEXT,
  UNIQUE (task_id, seq)
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL CHECK (kind IN ('action','reply')),
  plan_hash TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','approved','rejected','expired','cancelled')),
  card_msg_id TEXT,
  nonce TEXT NOT NULL UNIQUE,
  decided_at INTEGER,
  reason TEXT,
  policy_version TEXT NOT NULL
);

CREATE TABLE grants (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  plan_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_json TEXT NOT NULL DEFAULT '[]',
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE replies (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  draft TEXT,
  final_text TEXT,
  sent_as TEXT CHECK (sent_as IN ('owner','bot')),
  sent_msg_id TEXT,
  state TEXT NOT NULL
);

CREATE TABLE waits (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  who TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  remind_at_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL
);

CREATE TABLE instance_lease (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  holder TEXT NOT NULL,
  host TEXT NOT NULL,
  profile TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT,
  payload_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE
);
-- 审计只追加
CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
