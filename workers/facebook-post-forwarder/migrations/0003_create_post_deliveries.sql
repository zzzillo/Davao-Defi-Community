CREATE TABLE IF NOT EXISTS post_deliveries (
  page_id TEXT NOT NULL CHECK (page_id GLOB '[0-9]*' AND page_id NOT GLOB '*[^0-9]*'),
  post_id TEXT NOT NULL CHECK (length(post_id) BETWEEN 1 AND 512),
  destination TEXT NOT NULL CHECK (destination IN ('discord', 'telegram')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'blocked', 'held', 'skipped')),
  payload TEXT NOT NULL CHECK (length(payload) >= 1),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 10),
  next_attempt_at TEXT,
  claim_token TEXT,
  message_id TEXT CHECK (message_id IS NULL OR (message_id GLOB '[0-9]*' AND message_id NOT GLOB '*[^0-9]*')),
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (page_id, post_id, destination),
  CHECK (status != 'sending' OR claim_token IS NOT NULL),
  CHECK (status != 'sent' OR message_id IS NOT NULL),
  FOREIGN KEY (page_id, post_id) REFERENCES post_inbox (page_id, post_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS post_deliveries_due_idx
  ON post_deliveries (destination, status, next_attempt_at);
