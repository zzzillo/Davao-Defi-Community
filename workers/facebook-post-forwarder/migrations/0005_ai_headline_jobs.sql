CREATE TABLE IF NOT EXISTS post_headline_jobs (
  page_id TEXT NOT NULL CHECK (page_id GLOB '[0-9]*' AND page_id NOT GLOB '*[^0-9]*'),
  post_id TEXT NOT NULL CHECK (length(post_id) BETWEEN 1 AND 512),
  state TEXT NOT NULL CHECK (state IN ('pending', 'processing', 'ready', 'needs_image', 'needs_review', 'held')),
  processing_phase TEXT NOT NULL CHECK (
    processing_phase IN ('frozen', 'caption_started', 'image_pending', 'image_started', 'complete')
  ),
  frozen_caption TEXT NOT NULL CHECK (length(frozen_caption) <= 4000),
  frozen_image_uri TEXT,
  frozen_image_state TEXT NOT NULL CHECK (frozen_image_state IN ('available', 'missing', 'invalid')),
  frozen_permalink TEXT NOT NULL,
  accepted_headline TEXT CHECK (accepted_headline IS NULL OR length(accepted_headline) BETWEEN 1 AND 120),
  result_status TEXT CHECK (result_status IS NULL OR result_status IN ('ready', 'needs_image', 'needs_review')),
  safe_reason TEXT,
  caption_request_count INTEGER NOT NULL DEFAULT 0 CHECK (caption_request_count BETWEEN 0 AND 1),
  image_request_count INTEGER NOT NULL DEFAULT 0 CHECK (image_request_count BETWEEN 0 AND 1),
  caption_prompt_tokens INTEGER CHECK (caption_prompt_tokens IS NULL OR caption_prompt_tokens BETWEEN 0 AND 1000000),
  caption_output_tokens INTEGER CHECK (caption_output_tokens IS NULL OR caption_output_tokens BETWEEN 0 AND 1000000),
  caption_thought_tokens INTEGER CHECK (caption_thought_tokens IS NULL OR caption_thought_tokens BETWEEN 0 AND 1000000),
  image_prompt_tokens INTEGER CHECK (image_prompt_tokens IS NULL OR image_prompt_tokens BETWEEN 0 AND 1000000),
  image_output_tokens INTEGER CHECK (image_output_tokens IS NULL OR image_output_tokens BETWEEN 0 AND 1000000),
  image_thought_tokens INTEGER CHECK (image_thought_tokens IS NULL OR image_thought_tokens BETWEEN 0 AND 1000000),
  claim_token TEXT,
  claim_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (page_id, post_id),
  CHECK (frozen_image_state != 'available' OR frozen_image_uri IS NOT NULL),
  CHECK (state != 'ready' OR (accepted_headline IS NOT NULL AND result_status = 'ready')),
  CHECK (state != 'processing' OR claim_token IS NOT NULL),
  FOREIGN KEY (page_id, post_id) REFERENCES post_inbox (page_id, post_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS post_headline_jobs_review_idx
  ON post_headline_jobs (state, updated_at, page_id, post_id);
