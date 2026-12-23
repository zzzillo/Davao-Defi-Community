ALTER TABLE post_headline_jobs ADD COLUMN review_version INTEGER NOT NULL DEFAULT 1 CHECK (review_version BETWEEN 1 AND 1000000);
ALTER TABLE post_headline_jobs ADD COLUMN attempt_version INTEGER NOT NULL DEFAULT 1 CHECK (attempt_version BETWEEN 1 AND 1000000);
ALTER TABLE post_headline_jobs ADD COLUMN review_status TEXT NOT NULL DEFAULT 'open'
  CHECK (review_status IN ('open', 'released', 'skipped'));

CREATE TABLE IF NOT EXISTS telegram_review_alerts (
  page_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  review_version INTEGER NOT NULL CHECK (review_version BETWEEN 1 AND 1000000),
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'closed', 'held', 'blocked')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 3),
  next_attempt_at_ms INTEGER CHECK (next_attempt_at_ms IS NULL OR next_attempt_at_ms BETWEEN 0 AND 8640000000000000),
  message_id TEXT CHECK (message_id IS NULL OR (message_id GLOB '[0-9]*' AND message_id NOT GLOB '*[^0-9]*')),
  claim_token TEXT,
  safe_reason TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (page_id, post_id, review_version),
  UNIQUE (message_id),
  CHECK (status != 'sending' OR claim_token IS NOT NULL),
  CHECK (status != 'sent' OR message_id IS NOT NULL),
  FOREIGN KEY (page_id, post_id) REFERENCES post_headline_jobs (page_id, post_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS telegram_review_alerts_due_idx
  ON telegram_review_alerts (status, next_attempt_at_ms, page_id, post_id);

CREATE TABLE IF NOT EXISTS telegram_webhook_updates (
  update_id TEXT PRIMARY KEY CHECK (update_id GLOB '[0-9]*' AND update_id NOT GLOB '*[^0-9]*'),
  outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'processed', 'ignored')),
  received_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ai_generation_cooldowns (
  cooldown_key TEXT PRIMARY KEY CHECK (cooldown_key = 'gemini'),
  until_epoch_ms INTEGER NOT NULL CHECK (until_epoch_ms BETWEEN 0 AND 8640000000000000),
  reason_code TEXT NOT NULL CHECK (reason_code = 'gemini_api_quota'),
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
