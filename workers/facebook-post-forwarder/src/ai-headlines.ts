import { checkDeliveryEligibility, type ReadyPost } from "./delivery";
import { requestGemini, validHeadline, type GeminiResponse } from "./gemini-client";
import { quotaCooldownDeadline } from "./telegram-review";

const JOB_CLAIM_MS = 45_000;

export interface AIHeadlineEnvironment {
  DB: D1Database;
  AI_HEADLINES_ENABLED?: string;
  GEMINI_FREE_TIER_VERIFIED?: string;
  GEMINI_API_KEY?: string;
  DELIVERY_ENABLED?: string;
  DELIVERY_MODE?: string;
  TEST_POST_IDS?: string;
  ACTIVATION_CUTOFF_UTC?: string;
}

export interface AIHeadlineSnapshot {
  pageId: string;
  postId: string;
  claimToken: string;
  claimRevision: number;
  canonicalCreatedTime: string | null;
  canonicalCreatedTimeUtc: string | null;
  canonicalFromId: string | null;
  canonicalIsPublished: number | null;
  canonicalType: string;
  canonicalPermalink: string;
  caption: string;
  imageUri: string | null;
  imageState: "available" | "missing" | "invalid";
  now: string;
}

interface HeadlineJob {
  page_id: string;
  post_id: string;
  state: string;
  processing_phase: string;
  frozen_caption: string;
  frozen_image_uri: string | null;
  frozen_image_state: "available" | "missing" | "invalid";
  frozen_permalink: string;
  claim_token: string | null;
  claim_until: string | null;
  caption_request_count: number;
  image_request_count: number;
}

interface ClaimedHeadlineJob extends HeadlineJob {
  claim_token: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function saveAIHeadlineSnapshot(
  env: AIHeadlineEnvironment,
  snapshot: AIHeadlineSnapshot,
): Promise<boolean> {
  const canonicalUpdate = env.DB.prepare(
    `UPDATE post_inbox
     SET status = 'held', canonical_created_time = ?, canonical_created_time_utc = ?, canonical_from_id = ?,
       canonical_is_published = ?, canonical_type = ?, canonical_permalink = ?, normalized_message = NULL,
       hold_reason = 'ai_processing_pending', last_error_code = NULL, next_fetch_at = NULL,
       fetch_claim_token = NULL, delivery_initialized_at = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND status = 'fetching' AND fetch_claim_token = ?
       AND fetch_claim_revision = ? AND webhook_revision = ?
       AND NOT EXISTS (SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ?)`,
  ).bind(
    snapshot.canonicalCreatedTime,
    snapshot.canonicalCreatedTimeUtc,
    snapshot.canonicalFromId,
    snapshot.canonicalIsPublished,
    snapshot.canonicalType,
    snapshot.canonicalPermalink,
    snapshot.now,
    snapshot.pageId,
    snapshot.postId,
    snapshot.claimToken,
    snapshot.claimRevision,
    snapshot.claimRevision,
    snapshot.pageId,
    snapshot.postId,
  );
  const insertJob = env.DB.prepare(
    `INSERT INTO post_headline_jobs (
       page_id, post_id, state, processing_phase, frozen_caption, frozen_image_uri,
       frozen_image_state, frozen_permalink, created_at, updated_at
     )
     SELECT ?, ?, 'pending', 'frozen', ?, ?, ?, ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM post_inbox
       WHERE page_id = ? AND post_id = ? AND status = 'held'
         AND hold_reason = 'ai_processing_pending' AND updated_at = ?
         AND canonical_permalink = ? AND normalized_message IS NULL
     )`,
  ).bind(
    snapshot.pageId,
    snapshot.postId,
    snapshot.caption,
    snapshot.imageUri,
    snapshot.imageState,
    snapshot.canonicalPermalink,
    snapshot.now,
    snapshot.now,
    snapshot.pageId,
    snapshot.postId,
    snapshot.now,
    snapshot.canonicalPermalink,
  );

  const results = await env.DB.batch([canonicalUpdate, insertJob]);
  return (results[0]?.meta.changes ?? 0) === 1 && (results[1]?.meta.changes ?? 0) === 1;
}

async function readHeadlineJob(env: AIHeadlineEnvironment, pageId: string, postId: string): Promise<HeadlineJob | null> {
  return env.DB.prepare(
    `SELECT page_id, post_id, state, processing_phase, frozen_caption, frozen_image_uri,
       frozen_image_state, frozen_permalink, claim_token, claim_until,
       caption_request_count, image_request_count
     FROM post_headline_jobs WHERE page_id = ? AND post_id = ?`,
  )
    .bind(pageId, postId)
    .first<HeadlineJob>();
}

function isFinalJobState(state: string): boolean {
  return ["ready", "needs_image", "needs_review", "held"].includes(state);
}

function isExpired(iso: string | null, now: Date): boolean {
  return iso === null || !Number.isFinite(Date.parse(iso)) || Date.parse(iso) <= now.getTime();
}

async function holdJob(
  env: AIHeadlineEnvironment,
  pageId: string,
  postId: string,
  reason: string,
  state: "held" | "needs_image" | "needs_review" = "held",
  resultStatus: "needs_image" | "needs_review" | null = null,
  claimToken?: string,
): Promise<void> {
  const now = new Date().toISOString();
  const claimCondition = claimToken ? "AND claim_token = ?" : "";
  const statement = env.DB.prepare(
    `UPDATE post_headline_jobs
     SET state = ?, result_status = ?, safe_reason = ?,
       missing_alert_version = CASE WHEN review_status = 'open' THEN review_version ELSE NULL END,
       claim_token = NULL, claim_until = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? ${claimCondition}
       AND state IN ('pending', 'processing')`,
  );
  const updateJob = claimToken
    ? statement.bind(state, resultStatus, reason, now, pageId, postId, claimToken)
    : statement.bind(state, resultStatus, reason, now, pageId, postId);
  await env.DB.batch([
    updateJob,
    env.DB.prepare(
      `UPDATE post_inbox SET status = 'held', hold_reason = ?, last_error_code = ?, next_fetch_at = NULL,
         fetch_claim_token = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND EXISTS (
         SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ? AND state = ? AND safe_reason = ?
       )`,
    ).bind(reason, reason, now, pageId, postId, pageId, postId, state, reason),
  ]);
}

async function readGenerationGateReason(
  env: AIHeadlineEnvironment,
  job: HeadlineJob,
): Promise<string | null> {
  if (env.AI_HEADLINES_ENABLED !== "true") return "ai_disabled_after_snapshot";
  const canonical = await env.DB.prepare(
    "SELECT canonical_created_time FROM post_inbox WHERE page_id = ? AND post_id = ?",
  )
    .bind(job.page_id, job.post_id)
    .first<{ canonical_created_time: string | null }>();
  if (!canonical?.canonical_created_time) return "ai_canonical_time_missing";

  const deliveryEligibility = checkDeliveryEligibility(env, {
    pageId: job.page_id,
    postId: job.post_id,
    normalizedMessage: "",
    canonicalCreatedTime: canonical.canonical_created_time,
  } satisfies ReadyPost);
  if (deliveryEligibility === "before_cutoff") return "ai_before_activation_cutoff";
  if (deliveryEligibility === "skip") {
    if (env.DELIVERY_ENABLED !== "true") return "ai_delivery_disabled";
    const mode = env.DELIVERY_MODE ?? "test";
    if (mode === "test") return "ai_test_post_not_allowlisted";
    if (mode === "live") return "ai_live_cutoff_invalid";
    return "ai_delivery_mode_invalid";
  }
  if (env.GEMINI_FREE_TIER_VERIFIED !== "true") return "gemini_free_tier_not_verified";
  if (!env.GEMINI_API_KEY) return "gemini_key_missing";
  const cooldown = await env.DB.prepare(
    "SELECT until_epoch_ms FROM ai_generation_cooldowns WHERE cooldown_key = 'gemini'",
  ).first<{ until_epoch_ms: number }>();
  if (cooldown && Number.isSafeInteger(cooldown.until_epoch_ms) && cooldown.until_epoch_ms > Date.now()) {
    return "gemini_quota_cooldown";
  }
  return null;
}

async function recordGeminiQuotaCooldown(env: AIHeadlineEnvironment, retryAfterSeconds: number | undefined): Promise<void> {
  const now = new Date().toISOString();
  const deadline = quotaCooldownDeadline(retryAfterSeconds);
  await env.DB.prepare(
    `INSERT INTO ai_generation_cooldowns (cooldown_key, until_epoch_ms, reason_code, updated_at)
     VALUES ('gemini', ?, 'gemini_api_quota', ?)
     ON CONFLICT(cooldown_key) DO UPDATE SET
       until_epoch_ms = CASE WHEN excluded.until_epoch_ms > ai_generation_cooldowns.until_epoch_ms
         THEN excluded.until_epoch_ms ELSE ai_generation_cooldowns.until_epoch_ms END,
       updated_at = excluded.updated_at`,
  ).bind(deadline, now).run();
}

async function claimHeadlineJob(
  env: AIHeadlineEnvironment,
  job: HeadlineJob,
  now: Date,
): Promise<ClaimedHeadlineJob | null> {
  const claimToken = crypto.randomUUID();
  const claimUntil = new Date(now.getTime() + JOB_CLAIM_MS).toISOString();
  return env.DB.prepare(
    `UPDATE post_headline_jobs
     SET state = 'processing', claim_token = ?, claim_until = ?, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND processing_phase IN ('frozen', 'image_pending')
       AND (
         state = 'pending'
         OR (state = 'processing' AND (claim_until IS NULL OR claim_until <= ?))
       )
     RETURNING page_id, post_id, state, processing_phase, frozen_caption, frozen_image_uri,
       frozen_image_state, frozen_permalink, claim_token, claim_until,
       caption_request_count, image_request_count`,
  )
    .bind(claimToken, claimUntil, now.toISOString(), job.page_id, job.post_id, now.toISOString())
    .first<ClaimedHeadlineJob>();
}

async function markUncertainStartedJob(env: AIHeadlineEnvironment, job: HeadlineJob, now: Date): Promise<void> {
  if (!isExpired(job.claim_until, now)) return;
  const phaseReason = job.processing_phase === "image_started"
    ? "ai_image_request_uncertain"
    : "ai_caption_request_uncertain";
  await holdJob(env, job.page_id, job.post_id, phaseReason, "held", null, job.claim_token ?? undefined);
}

async function startCaptionRequest(
  env: AIHeadlineEnvironment,
  job: ClaimedHeadlineJob,
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE post_headline_jobs SET processing_phase = 'caption_started', caption_request_count = 1,
       updated_at = ?
     WHERE page_id = ? AND post_id = ? AND state = 'processing' AND claim_token = ?
       AND processing_phase = 'frozen' AND caption_request_count = 0`,
  )
    .bind(now, job.page_id, job.post_id, job.claim_token)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

async function startImageRequest(
  env: AIHeadlineEnvironment,
  job: ClaimedHeadlineJob,
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE post_headline_jobs SET processing_phase = 'image_started', image_request_count = 1,
       updated_at = ?
     WHERE page_id = ? AND post_id = ? AND state = 'processing' AND claim_token = ?
       AND processing_phase IN ('frozen', 'image_pending') AND image_request_count = 0
       AND frozen_image_state = 'available' AND frozen_image_uri IS NOT NULL`,
  )
    .bind(now, job.page_id, job.post_id, job.claim_token)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

async function saveCaptionNeedsImage(
  env: AIHeadlineEnvironment,
  job: ClaimedHeadlineJob,
  result: GeminiResponse,
): Promise<boolean> {
  const now = new Date().toISOString();
  const saved = await env.DB.prepare(
    `UPDATE post_headline_jobs SET processing_phase = 'image_pending',
       caption_prompt_tokens = ?, caption_output_tokens = ?, caption_thought_tokens = ?, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND state = 'processing' AND claim_token = ?
       AND processing_phase = 'caption_started' AND caption_request_count = 1`,
  )
    .bind(result.promptTokens, result.outputTokens, result.thoughtTokens, now, job.page_id, job.post_id, job.claim_token)
    .run();
  return (saved.meta.changes ?? 0) === 1;
}

async function recordJobOutcome(
  env: AIHeadlineEnvironment,
  job: ClaimedHeadlineJob,
  responseKind: "caption" | "image",
  result: GeminiResponse,
): Promise<void> {
  const phase = responseKind === "caption" ? "caption_started" : "image_started";
  const tokenColumns = responseKind === "caption"
    ? "caption_prompt_tokens = ?, caption_output_tokens = ?, caption_thought_tokens = ?"
    : "image_prompt_tokens = ?, image_output_tokens = ?, image_thought_tokens = ?";
  const now = new Date().toISOString();

  if (result.status === "needs_image" && responseKind === "caption" && job.frozen_image_state === "available" && job.frozen_image_uri) {
    if (!(await saveCaptionNeedsImage(env, job, result))) {
      await holdJob(env, job.page_id, job.post_id, "ai_caption_result_not_owned", "held", null, job.claim_token);
    }
    return;
  }

  if (result.status === "ready") {
    const headline = validHeadline(result.headline);
    if (!headline) {
      await holdJob(env, job.page_id, job.post_id, "ai_headline_invalid", "held", null, job.claim_token);
      return;
    }
    await saveAcceptedHeadline(env, job, phase, tokenColumns, result, headline, now);
    return;
  }

  const nextState = result.status === "needs_image" ? "needs_image" : "needs_review";
  const reason = result.status === "needs_image"
    ? job.frozen_image_state === "invalid"
      ? "ai_image_invalid"
      : job.frozen_image_state === "missing" ? "ai_image_missing" : "ai_image_unresolved"
    : responseKind === "caption" ? "ai_caption_needs_review" : "ai_image_needs_review";
  const updateJob = env.DB.prepare(
    `UPDATE post_headline_jobs SET state = ?, processing_phase = 'complete', result_status = ?,
       safe_reason = ?, missing_alert_version = CASE WHEN review_status = 'open' THEN review_version ELSE NULL END,
       ${tokenColumns}, claim_token = NULL, claim_until = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND state = 'processing' AND claim_token = ?
       AND processing_phase = ?`,
  ).bind(
    nextState,
    result.status,
    reason,
    result.promptTokens,
    result.outputTokens,
    result.thoughtTokens,
    now,
    job.page_id,
    job.post_id,
    job.claim_token,
    phase,
  );
  await env.DB.batch([
    updateJob,
    env.DB.prepare(
      `UPDATE post_inbox SET status = 'held', hold_reason = ?, last_error_code = ?, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND EXISTS (
         SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ? AND state = ? AND safe_reason = ?
       )`,
    ).bind(reason, reason, now, job.page_id, job.post_id, job.page_id, job.post_id, nextState, reason),
  ]);
}

async function saveAcceptedHeadline(
  env: AIHeadlineEnvironment,
  job: ClaimedHeadlineJob,
  phase: string,
  tokenColumns: string,
  result: GeminiResponse,
  headline: string,
  now: string,
): Promise<void> {
  const payload = `${headline}\n${job.frozen_permalink}`;
  const updateJob = env.DB.prepare(
    `UPDATE post_headline_jobs SET state = 'ready', processing_phase = 'complete', accepted_headline = ?,
       result_status = 'ready', safe_reason = NULL, missing_alert_version = NULL, ${tokenColumns}, claim_token = NULL,
       claim_until = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND state = 'processing' AND claim_token = ?
       AND processing_phase = ? AND accepted_headline IS NULL
       AND EXISTS (SELECT 1 FROM post_inbox WHERE page_id = ? AND post_id = ?
         AND status = 'held' AND hold_reason = 'ai_processing_pending' AND canonical_permalink = ?)`,
  ).bind(
    headline,
    result.promptTokens,
    result.outputTokens,
    result.thoughtTokens,
    now,
    job.page_id,
    job.post_id,
    job.claim_token,
    phase,
    job.page_id,
    job.post_id,
    job.frozen_permalink,
  );
  await env.DB.batch([
    updateJob,
    env.DB.prepare(
      `UPDATE post_inbox SET status = 'ready', normalized_message = ?, hold_reason = NULL,
         last_error_code = NULL, next_fetch_at = NULL, delivery_initialized_at = ?, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND status = 'held' AND hold_reason = 'ai_processing_pending'
         AND EXISTS (SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ?
           AND state = 'ready' AND accepted_headline = ?)`,
    ).bind(payload, now, now, job.page_id, job.post_id, job.page_id, job.post_id, headline),
    ...(["discord", "telegram"] as const).map((destination) =>
      env.DB.prepare(
        `INSERT INTO post_deliveries (
           page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
         )
         SELECT page_id, post_id, ?, 'pending', ?, 0, ?, ? FROM post_inbox
         WHERE page_id = ? AND post_id = ? AND status = 'ready' AND normalized_message = ?
         ON CONFLICT(page_id, post_id, destination) DO NOTHING`,
      ).bind(destination, payload, now, now, job.page_id, job.post_id, payload),
    ),
  ]);
}

async function saveAIError(
  env: AIHeadlineEnvironment,
  job: ClaimedHeadlineJob,
  reason: string,
): Promise<void> {
  await holdJob(env, job.page_id, job.post_id, reason, "held", null, job.claim_token);
}

async function runClaimedHeadlineJob(env: AIHeadlineEnvironment, job: ClaimedHeadlineJob): Promise<void> {
  let current = job;
  while (true) {
    const isCaptionRequest = current.processing_phase === "frozen" && current.frozen_caption.length > 0;
    const isImageRequest = current.processing_phase === "image_pending" ||
      (current.processing_phase === "frozen" && current.frozen_caption.length === 0);

    if (isImageRequest && (current.frozen_image_state !== "available" || !current.frozen_image_uri)) {
      await holdJob(env, current.page_id, current.post_id,
        current.frozen_image_state === "invalid" ? "ai_image_invalid" : "ai_image_missing",
        "needs_image", "needs_image", current.claim_token);
      return;
    }

    if (isCaptionRequest) {
      if (!(await startCaptionRequest(env, current))) return;
      const response = await requestGemini(env, current, false);
      if ("error" in response) {
        if (response.error === "gemini_api_quota") await recordGeminiQuotaCooldown(env, response.retryAfterSeconds);
        await saveAIError(env, current, response.error);
        return;
      }
      await recordJobOutcome(env, current, "caption", response);
      if (response.status !== "needs_image" || current.frozen_image_state !== "available" || !current.frozen_image_uri) return;
      const next = await readHeadlineJob(env, current.page_id, current.post_id);
      if (!next || next.state !== "processing" || next.claim_token !== current.claim_token) return;
      current = next as ClaimedHeadlineJob;
      continue;
    }

    if (isImageRequest) {
      if (!(await startImageRequest(env, current))) return;
      const response = await requestGemini(env, current, true);
      if ("error" in response) {
        if (response.error === "gemini_api_quota") await recordGeminiQuotaCooldown(env, response.retryAfterSeconds);
        await saveAIError(env, current, response.error);
        return;
      }
      await recordJobOutcome(env, current, "image", response);
    }
    return;
  }
}

export async function processAIHeadlineJob(
  env: AIHeadlineEnvironment,
  pageId: string,
  postId: string,
): Promise<boolean> {
  const job = await readHeadlineJob(env, pageId, postId);
  if (!job) return false;
  if (isFinalJobState(job.state)) return true;

  const now = new Date();
  if (job.state === "processing" && ["caption_started", "image_started"].includes(job.processing_phase)) {
    if (isExpired(job.claim_until, now)) await markUncertainStartedJob(env, job, now);
    return true;
  }
  if (job.claim_token && !isExpired(job.claim_until, now)) return true;

  const gateReason = await readGenerationGateReason(env, job);
  if (gateReason) {
    await holdJob(env, pageId, postId, gateReason);
    return true;
  }

  const claim = await claimHeadlineJob(env, job, now);
  if (!claim) return true;
  await runClaimedHeadlineJob(env, claim);
  return true;
}
