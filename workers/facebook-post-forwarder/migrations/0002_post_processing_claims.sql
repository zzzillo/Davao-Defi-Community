ALTER TABLE post_inbox ADD COLUMN last_webhook_is_published INTEGER
  CHECK (last_webhook_is_published IN (0, 1));

ALTER TABLE post_inbox ADD COLUMN fetch_claim_token TEXT;
ALTER TABLE post_inbox ADD COLUMN webhook_revision INTEGER NOT NULL DEFAULT 1
  CHECK (webhook_revision >= 1);
ALTER TABLE post_inbox ADD COLUMN fetch_claim_revision INTEGER NOT NULL DEFAULT 0
  CHECK (fetch_claim_revision >= 0);
