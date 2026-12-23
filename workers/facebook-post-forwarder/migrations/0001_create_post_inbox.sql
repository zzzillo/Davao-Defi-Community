CREATE TABLE IF NOT EXISTS post_inbox (
  page_id TEXT NOT NULL CHECK (page_id GLOB '[0-9]*' AND page_id NOT GLOB '*[^0-9]*'),
  post_id TEXT NOT NULL CHECK (length(post_id) BETWEEN 1 AND 512),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'fetching', 'ready', 'ignored', 'held', 'failed')),
  received_at TEXT NOT NULL,
  last_received_at TEXT NOT NULL,
  last_webhook_verb TEXT NOT NULL,
  last_webhook_item TEXT NOT NULL,
  fetch_attempts INTEGER NOT NULL DEFAULT 0 CHECK (fetch_attempts >= 0),
  next_fetch_at TEXT,
  canonical_created_time TEXT,
  canonical_from_id TEXT,
  canonical_is_published INTEGER CHECK (canonical_is_published IN (0, 1)),
  canonical_type TEXT,
  canonical_permalink TEXT,
  normalized_message TEXT,
  hold_reason TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (page_id, post_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS post_inbox_due_idx
  ON post_inbox (status, next_fetch_at, received_at);
