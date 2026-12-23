CREATE TABLE IF NOT EXISTS telegram_status_replies (
  update_id TEXT PRIMARY KEY CHECK (update_id GLOB '[0-9]*' AND update_id NOT GLOB '*[^0-9]*'),
  send_state TEXT NOT NULL CHECK (send_state IN ('claimed', 'sent', 'held')),
  report_text TEXT NOT NULL CHECK (length(report_text) BETWEEN 1 AND 4096),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS post_inbox_status_page_idx
  ON post_inbox (page_id, status, post_id);

CREATE INDEX IF NOT EXISTS post_inbox_canonical_latest_idx
  ON post_inbox (page_id, canonical_created_time_utc DESC, post_id DESC)
  WHERE canonical_created_time_utc IS NOT NULL;

CREATE INDEX IF NOT EXISTS post_headline_jobs_open_review_page_idx
  ON post_headline_jobs (page_id, state, post_id)
  WHERE review_status = 'open' AND accepted_headline IS NULL;

CREATE INDEX IF NOT EXISTS post_deliveries_attention_page_idx
  ON post_deliveries (page_id, status, destination, updated_at);
