ALTER TABLE post_headline_jobs ADD COLUMN missing_alert_version INTEGER
  CHECK (missing_alert_version IS NULL OR missing_alert_version BETWEEN 1 AND 1000000);

-- Missing review alerts are materialized on the job. Recovery can read this
-- partial index directly instead of anti-joining every historical held job.
CREATE INDEX post_headline_jobs_missing_alert_idx
  ON post_headline_jobs (page_id, updated_at, post_id, missing_alert_version, review_version)
  WHERE missing_alert_version IS NOT NULL;
CREATE INDEX post_headline_jobs_recovery_idx
  ON post_headline_jobs (page_id, state, processing_phase, claim_until, updated_at, post_id, attempt_version);
CREATE INDEX post_headline_jobs_stale_started_idx
  ON post_headline_jobs (page_id, claim_until, post_id)
  WHERE state = 'processing' AND processing_phase IN ('caption_started', 'image_started');
CREATE INDEX telegram_review_alerts_stale_idx
  ON telegram_review_alerts (page_id, status, updated_at, post_id);
DROP INDEX IF EXISTS telegram_review_alerts_due_idx;
CREATE INDEX telegram_review_alerts_due_idx
  ON telegram_review_alerts (page_id, status, next_attempt_at_ms, post_id, review_version);

-- Existing open review jobs without an alert need repair. Rows with an alert,
-- including old sent/closed alerts, are intentionally omitted from the marker.
UPDATE post_headline_jobs
SET missing_alert_version = review_version
WHERE review_status = 'open'
  AND accepted_headline IS NULL
  AND state IN ('held', 'needs_image', 'needs_review')
  AND EXISTS (
    SELECT 1 FROM post_inbox i
    WHERE i.page_id = post_headline_jobs.page_id AND i.post_id = post_headline_jobs.post_id
      AND i.status = 'held'
  )
  AND NOT EXISTS (
    SELECT 1 FROM telegram_review_alerts a
    WHERE a.page_id = post_headline_jobs.page_id AND a.post_id = post_headline_jobs.post_id
      AND a.review_version = post_headline_jobs.review_version
  );
