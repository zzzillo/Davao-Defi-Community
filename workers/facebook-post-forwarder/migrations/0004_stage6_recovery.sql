ALTER TABLE post_inbox ADD COLUMN canonical_created_time_utc TEXT;
ALTER TABLE post_inbox ADD COLUMN recovery_claim_token TEXT;
ALTER TABLE post_inbox ADD COLUMN recovery_claim_until TEXT;
ALTER TABLE post_inbox ADD COLUMN delivery_initialized_at TEXT;

-- Legacy ready rows contain Graph's original offset-bearing value. Normalize it
-- for indexed cutoff selection without touching their frozen message payloads.
WITH date_parts AS (
  SELECT page_id, post_id, canonical_created_time AS source,
    substr(canonical_created_time, 1, 19) AS local_time,
    CASE
      WHEN substr(canonical_created_time, -1) = 'Z' THEN 'Z'
      WHEN substr(canonical_created_time, -6, 1) IN ('+', '-') THEN substr(canonical_created_time, -6)
      WHEN substr(canonical_created_time, -5, 1) IN ('+', '-')
        THEN substr(canonical_created_time, -5, 3) || ':' || substr(canonical_created_time, -2)
      ELSE NULL
    END AS zone,
    CASE
      WHEN substr(canonical_created_time, -1) = 'Z' THEN 1
      WHEN substr(canonical_created_time, -6, 1) IN ('+', '-') THEN 6
      ELSE 5
    END AS zone_length
  FROM post_inbox
  WHERE status = 'ready' AND canonical_created_time IS NOT NULL
), normalized AS (
  SELECT page_id, post_id,
    local_time
      || CASE WHEN substr(source, 20, 1) = '.'
        THEN '.' || substr(substr(source, 21, length(source) - 20 - zone_length) || '000', 1, 3)
        ELSE '' END
      || zone AS db_timestamp
  FROM date_parts
), converted AS (
  SELECT page_id, post_id, strftime('%Y-%m-%dT%H:%M:%fZ', db_timestamp) AS utc_time
  FROM normalized
)
UPDATE post_inbox
SET canonical_created_time_utc = (
  SELECT utc_time FROM converted
  WHERE converted.page_id = post_inbox.page_id AND converted.post_id = post_inbox.post_id
)
WHERE status = 'ready' AND canonical_created_time IS NOT NULL;

UPDATE post_inbox
SET delivery_initialized_at = created_at
WHERE status = 'ready' AND normalized_message IS NOT NULL;

CREATE INDEX IF NOT EXISTS post_inbox_pending_recovery_idx
  ON post_inbox (status, next_fetch_at, recovery_claim_until, received_at);
CREATE INDEX IF NOT EXISTS post_inbox_stale_fetch_recovery_idx
  ON post_inbox (status, updated_at, recovery_claim_until, received_at);
CREATE INDEX IF NOT EXISTS post_inbox_ready_recovery_idx
  ON post_inbox (status, canonical_created_time_utc, created_at, recovery_claim_until);
CREATE INDEX IF NOT EXISTS post_inbox_uninitialized_ready_idx
  ON post_inbox (status, delivery_initialized_at, created_at)
  WHERE status = 'ready';
DROP INDEX IF EXISTS post_deliveries_due_idx;
CREATE INDEX post_deliveries_due_idx
  ON post_deliveries (destination, status, next_attempt_at, page_id, post_id, updated_at);
CREATE INDEX IF NOT EXISTS post_deliveries_stale_recovery_idx
  ON post_deliveries (destination, status, updated_at, page_id, post_id);

-- Existing ready inbox rows need durable delivery ledger rows before the new
-- due-ledger sweep can select them. The canonical text payload stays frozen.
INSERT INTO post_deliveries (
  page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
)
SELECT page_id, post_id, 'discord', 'pending', normalized_message, 0, created_at, updated_at
FROM post_inbox
WHERE status = 'ready' AND normalized_message IS NOT NULL
ON CONFLICT(page_id, post_id, destination) DO NOTHING;

INSERT INTO post_deliveries (
  page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
)
SELECT page_id, post_id, 'telegram', 'pending', normalized_message, 0, created_at, updated_at
FROM post_inbox
WHERE status = 'ready' AND normalized_message IS NOT NULL
ON CONFLICT(page_id, post_id, destination) DO NOTHING;

CREATE TABLE IF NOT EXISTS failed_queue_audit (
  queue_name TEXT NOT NULL CHECK (queue_name = 'ddc-facebook-forwarder-processing'),
  page_id TEXT NOT NULL DEFAULT '',
  post_id TEXT NOT NULL DEFAULT '',
  failure_code TEXT NOT NULL CHECK (failure_code IN ('processing_queue_exhausted', 'queue_item_invalid')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 100),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (queue_name, page_id, post_id, failure_code)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS scheduled_recovery_lock (
  singleton_id INTEGER NOT NULL PRIMARY KEY CHECK (singleton_id = 1),
  claim_token TEXT,
  lease_until TEXT
);
INSERT OR IGNORE INTO scheduled_recovery_lock (singleton_id, claim_token, lease_until)
VALUES (1, NULL, NULL);
