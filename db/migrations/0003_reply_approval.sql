-- 0003_reply_approval: bind reply approvals to exactly one draft ledger row.
ALTER TABLE approvals ADD COLUMN reply_id TEXT REFERENCES replies(id);

CREATE UNIQUE INDEX idx_approvals_pending_reply
ON approvals(reply_id)
WHERE kind = 'reply' AND state = 'pending';
