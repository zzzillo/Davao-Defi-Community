import { deliverReadyPostToDiscord } from "./discord-delivery";
import { deliverReadyPostToTelegram } from "./telegram-delivery";
import { freezeCaption, validateMetaImageUri } from "./ai-headline-input";
import { processAIHeadlineJob, saveAIHeadlineSnapshot } from "./ai-headlines";
import { enqueueTelegramReviewAlert, hasPendingManualAIRetry, retryDelayForAIJob } from "./telegram-review";
import { normalizeGraphDateTime, type ReadyPost } from "./delivery";

const GRAPH_API_VERSION = "v27.0";
const GRAPH_API_ORIGIN = "https://graph.facebook.com";
const GRAPH_POST_FIELDS =
  "id,message,permalink_url,from{id},is_published,created_time,status_type,attachments{media_type,type}";
const GRAPH_POST_FIELDS_WITH_IMAGES =
  "id,message,permalink_url,from{id},is_published,created_time,status_type,attachments{media_type,type,media{image{src,width,height}},subattachments.limit(1){media{image{src,width,height}}}}";
const MAX_POST_ID_LENGTH = 512;
const MAX_FETCH_ATTEMPTS = 10;
const BASE_RETRY_DELAY_MS = 60_000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1_000;
const MISSING_TOKEN_RETRY_DELAY_MS = 5 * 60 * 1_000;
const STALE_FETCH_MS = 60_000;
const ACTIVATION_CUTOFF_REQUIRED_FIELD = "ACTIVATION_CUTOFF_UTC";

const SUPPORTED_STATUS_TYPES = new Set([
  "added_photos",
  "added_video",
  "mobile_status_update",
  "shared_story",
  "wall_post",
]);

interface ProcessingMessage {
  pageId: string;
  postId: string;
  recoveryClaimToken?: string;
  aiRetryVersion?: number;
}

interface ProcessingEnv {
  DB: D1Database;
  FACEBOOK_PAGE_ID: string;
  META_APP_SECRET?: string;
  META_PAGE_ACCESS_TOKEN?: string;
  ACTIVATION_CUTOFF_UTC?: string;
  DELIVERY_ENABLED?: string;
  DELIVERY_MODE?: string;
  AI_HEADLINES_ENABLED?: string;
  GEMINI_FREE_TIER_VERIFIED?: string;
  GEMINI_API_KEY?: string;
  TEST_POST_IDS?: string;
  DISCORD_WEBHOOK_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  PROCESSING_QUEUE?: Queue<unknown>;
}

interface CanonicalPagePost {
  id?: unknown;
  message?: unknown;
  permalink_url?: unknown;
  from?: unknown;
  is_published?: unknown;
  created_time?: unknown;
  status_type?: unknown;
  attachments?: unknown;
}

interface CanonicalFields {
  canonicalCreatedTime: string | null;
  canonicalCreatedTimeUtc: string | null;
  canonicalFromId: string | null;
  canonicalIsPublished: number | null;
  canonicalType: string | null;
  canonicalPermalink: string | null;
}

type CanonicalType = "text" | "photo" | "album" | "link" | "video";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseGraphDateTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})$/,
  );
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const zone = match[8]!;
  if (year < 1970 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;

  let offsetMinutes = 0;
  if (zone !== "Z") {
    const zoneMatch = zone.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (!zoneMatch) return null;
    const offsetHour = Number(zoneMatch[2]);
    const offsetMinute = Number(zoneMatch[3]);
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return null;
    if (zoneMatch[1] === "-" && offsetHour === 0 && offsetMinute === 0) return null;
    const sign = zoneMatch[1] === "+" ? 1 : -1;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }

  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, "0"));
  return Date.UTC(year, month - 1, day, hour, minute, second, milliseconds) - offsetMinutes * 60_000;
}

function parseActivationCutoff(value: string | undefined): { kind: "none" } | { kind: "invalid" } | { kind: "valid"; time: number } {
  if (value === undefined || value === "") return { kind: "none" };
  const time = parseGraphDateTime(value);
  if (time === null || !value.endsWith("Z")) return { kind: "invalid" };
  return { kind: "valid", time };
}

function validateFacebookPermalink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "www.facebook.com" ||
      url.port !== "" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.search !== ""
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function classifyPostType(statusType: unknown, attachmentsValue: unknown): CanonicalType | null {
  if (typeof statusType !== "string" || !SUPPORTED_STATUS_TYPES.has(statusType)) return null;

  if (attachmentsValue !== undefined && (!isObject(attachmentsValue) || !Array.isArray(attachmentsValue.data))) return null;
  const attachmentData = isObject(attachmentsValue) ? attachmentsValue.data as unknown[] : [];
  const attachments = attachmentData.filter(isObject);
  if (attachments.length !== attachmentData.length) return null;

  if (attachments.length === 0) {
    return statusType === "wall_post" || statusType === "mobile_status_update" ? "text" : null;
  }

  if (
    statusType === "added_photos" &&
    attachments.every(
      (item) =>
        (item.media_type === "photo" && (item.type === "photo" || item.type === "album")) ||
        (item.media_type === "album" && item.type === "album"),
    )
  ) {
    return attachments.length > 1 || attachments.some((item) => item.type === "album") ? "album" : "photo";
  }

  if (
    statusType === "added_video" &&
    attachments.length === 1 &&
    attachments[0]!.media_type === "video" &&
    ["video", "video_autoplay", "video_inline", "video_share"].includes(String(attachments[0]!.type))
  ) {
    return "video";
  }

  if (
    statusType === "shared_story" &&
    attachments.length > 0 &&
    attachments.every(
      (item) => item.media_type === "link" && (item.type === "link" || item.type === "multiple"),
    )
  ) {
    return "link";
  }

  return null;
}

function firstImageReference(attachmentsValue: unknown): {
  uri: string | null;
  state: "available" | "missing" | "invalid";
} {
  if (!isObject(attachmentsValue) || !Array.isArray(attachmentsValue.data)) {
    return { uri: null, state: "missing" };
  }

  for (const attachment of attachmentsValue.data) {
    if (!isObject(attachment)) continue;
    const media = isObject(attachment.media) ? attachment.media : null;
    const rootImage = media && isObject(media.image) ? media.image : null;
    const rootSrc = rootImage?.src;
    if (typeof rootSrc === "string") {
      const uri = validateMetaImageUri(rootSrc);
      return uri ? { uri, state: "available" } : { uri: null, state: "invalid" };
    }

    const subattachments = isObject(attachment.subattachments) && Array.isArray(attachment.subattachments.data)
      ? attachment.subattachments.data
      : [];
    const firstSubattachment = subattachments.find(isObject);
    if (firstSubattachment) {
      const subMedia = isObject(firstSubattachment.media) ? firstSubattachment.media : null;
      const subImage = subMedia && isObject(subMedia.image) ? subMedia.image : null;
      if (typeof subImage?.src === "string") {
        const uri = validateMetaImageUri(subImage.src);
        return uri ? { uri, state: "available" } : { uri: null, state: "invalid" };
      }
    }
  }
  return { uri: null, state: "missing" };
}

function normalizeHeadline(message: unknown): string {
  if (typeof message !== "string") return "New Facebook post";
  const firstNonEmptyLine = message
    .split(/\r\n|[\r\n\u0085\u2028\u2029]/u)
    .map((line) => line.replace(/\p{White_Space}+/gu, " ").trim())
    .find((line) => line.length > 0);
  if (!firstNonEmptyLine) return "New Facebook post";
  return Array.from(firstNonEmptyLine).slice(0, 200).join("") || "New Facebook post";
}

function retryAfterDeadline(retryAfter: string | null, now: number): number | null {
  if (!retryAfter) return null;
  if (/^\d+(?:\.\d+)?$/.test(retryAfter)) {
    const delaySeconds = Number(retryAfter);
    if (!Number.isFinite(delaySeconds) || delaySeconds < 0) return null;
    const deadline = now + delaySeconds * 1_000;
    return Number.isFinite(deadline) && deadline <= 8_640_000_000_000_000 ? deadline : null;
  }
  const deadline = Date.parse(retryAfter);
  return Number.isFinite(deadline) && deadline > now ? deadline : null;
}

function nextRetryTime(attempt: number, now: number, retryAfter: string | null): string | null {
  const backoff = Math.min(BASE_RETRY_DELAY_MS * 2 ** Math.max(0, attempt - 1), MAX_RETRY_DELAY_MS);
  const explicitDeadline = retryAfterDeadline(retryAfter, now);
  const deadline = Math.max(now + backoff, explicitDeadline ?? 0);
  if (!Number.isFinite(deadline) || deadline > 8_640_000_000_000_000) return null;
  return new Date(deadline).toISOString();
}

async function claimInboxRow(
  env: ProcessingEnv,
  hint: ProcessingMessage,
  now: Date,
): Promise<{ attempt: number; claimToken: string; claimRevision: number } | null> {
  const staleBefore = new Date(now.getTime() - STALE_FETCH_MS).toISOString();
  const claimToken = crypto.randomUUID();
  const result = await env.DB.prepare(
    `UPDATE post_inbox
     SET status = 'fetching', fetch_attempts = fetch_attempts + 1, next_fetch_at = NULL,
       fetch_claim_token = ?, fetch_claim_revision = webhook_revision,
       last_webhook_is_published = NULL, hold_reason = NULL, last_error_code = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND fetch_attempts < ?
       AND (
         (status = 'pending' AND (next_fetch_at IS NULL OR next_fetch_at <= ?))
         OR (status = 'fetching' AND updated_at <= ?)
       )`,
  )
    .bind(claimToken, now.toISOString(), hint.pageId, hint.postId, MAX_FETCH_ATTEMPTS, now.toISOString(), staleBefore)
    .run();

  if ((result.meta.changes ?? 0) !== 1) {
    await env.DB.prepare(
      `UPDATE post_inbox
       SET status = 'failed', hold_reason = 'fetch_retry_exhausted',
         last_error_code = 'graph_retry_exhausted', next_fetch_at = NULL,
         fetch_claim_token = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND fetch_attempts >= ?
         AND ((status = 'pending' AND (next_fetch_at IS NULL OR next_fetch_at <= ?))
           OR (status = 'fetching' AND updated_at <= ?))`,
    )
      .bind(now.toISOString(), hint.pageId, hint.postId, MAX_FETCH_ATTEMPTS, now.toISOString(), staleBefore)
      .run();
    return null;
  }

  const claimed = await env.DB.prepare(
    `SELECT fetch_attempts, fetch_claim_revision FROM post_inbox
     WHERE page_id = ? AND post_id = ? AND status = 'fetching' AND fetch_claim_token = ?`,
  )
    .bind(hint.pageId, hint.postId, claimToken)
    .first<{ fetch_attempts: number; fetch_claim_revision: number }>();
  return claimed
    ? { attempt: claimed.fetch_attempts, claimToken, claimRevision: claimed.fetch_claim_revision }
    : null;
}

async function deferForMissingToken(env: ProcessingEnv, hint: ProcessingMessage, now: Date): Promise<void> {
  const nextFetchAt = new Date(now.getTime() + MISSING_TOKEN_RETRY_DELAY_MS).toISOString();
  await env.DB.prepare(
    `UPDATE post_inbox
     SET next_fetch_at = ?, last_error_code = 'graph_token_missing', updated_at = ?
     WHERE page_id = ? AND post_id = ? AND status = 'pending'
       AND (next_fetch_at IS NULL OR next_fetch_at <= ?)`,
  )
    .bind(nextFetchAt, now.toISOString(), hint.pageId, hint.postId, now.toISOString())
    .run();
}

async function releaseForChangedRevision(
  env: ProcessingEnv,
  hint: ProcessingMessage,
  claimToken: string,
  claimRevision: number,
  now: Date,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE post_inbox
     SET status = 'pending', next_fetch_at = NULL, hold_reason = NULL,
       last_error_code = 'graph_webhook_changed_during_fetch',
       fetch_attempts = MIN(fetch_attempts, ?), fetch_claim_token = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND status = 'fetching' AND fetch_claim_token = ?
       AND fetch_claim_revision = ? AND webhook_revision > ?`,
  )
    .bind(MAX_FETCH_ATTEMPTS - 1, now.toISOString(), hint.pageId, hint.postId, claimToken, claimRevision, claimRevision)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

async function saveRetryableFailure(
  env: ProcessingEnv,
  hint: ProcessingMessage,
  claimToken: string,
  claimRevision: number,
  attempt: number,
  errorCode: string,
  retryAfter: string | null,
  now: Date,
): Promise<boolean> {
  if (attempt >= MAX_FETCH_ATTEMPTS) {
    const result = await env.DB.prepare(
      `UPDATE post_inbox
       SET status = 'failed', next_fetch_at = NULL, hold_reason = 'fetch_retry_exhausted',
         last_error_code = ?, fetch_claim_token = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND status = 'fetching' AND fetch_claim_token = ?
         AND fetch_claim_revision = ? AND webhook_revision = ?`,
    )
      .bind(errorCode, now.toISOString(), hint.pageId, hint.postId, claimToken, claimRevision, claimRevision)
      .run();
    return (result.meta.changes ?? 0) !== 1
      ? releaseForChangedRevision(env, hint, claimToken, claimRevision, now)
      : false;
  }

  const nextFetchAt = nextRetryTime(attempt, now.getTime(), retryAfter);
  if (!nextFetchAt) {
    return saveHold(env, hint, claimToken, claimRevision, "retry_deadline_invalid", "graph_retry_deadline_invalid", now);
  }

  const result = await env.DB.prepare(
    `UPDATE post_inbox
     SET status = 'pending', next_fetch_at = ?, hold_reason = NULL,
       last_error_code = ?, fetch_claim_token = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND status = 'fetching' AND fetch_claim_token = ?
       AND fetch_claim_revision = ? AND webhook_revision = ?`,
  )
    .bind(nextFetchAt, errorCode, now.toISOString(), hint.pageId, hint.postId, claimToken, claimRevision, claimRevision)
    .run();
  return (result.meta.changes ?? 0) !== 1
    ? releaseForChangedRevision(env, hint, claimToken, claimRevision, now)
    : false;
}

async function saveHold(
  env: ProcessingEnv,
  hint: ProcessingMessage,
  claimToken: string,
  claimRevision: number,
  reason: string,
  errorCode: string | null,
  now: Date,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE post_inbox
     SET status = 'held', next_fetch_at = NULL, hold_reason = ?, last_error_code = ?,
       fetch_claim_token = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND status = 'fetching' AND fetch_claim_token = ?
       AND fetch_claim_revision = ? AND webhook_revision = ?`,
  )
    .bind(reason, errorCode, now.toISOString(), hint.pageId, hint.postId, claimToken, claimRevision, claimRevision)
    .run();
  return (result.meta.changes ?? 0) !== 1
    ? releaseForChangedRevision(env, hint, claimToken, claimRevision, now)
    : false;
}

async function saveCanonicalDecision(
  env: ProcessingEnv,
  hint: ProcessingMessage,
  claimToken: string,
  claimRevision: number,
  fields: CanonicalFields,
  decision: {
    status: "ready" | "ignored" | "held";
    reason?: string | null;
    errorCode?: string | null;
    normalizedMessage?: string | null;
  },
  now: Date,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE post_inbox
     SET status = ?, canonical_created_time = ?, canonical_created_time_utc = ?, canonical_from_id = ?, canonical_is_published = ?,
       canonical_type = ?, canonical_permalink = ?, normalized_message = ?, hold_reason = ?,
       last_error_code = ?, next_fetch_at = NULL, fetch_claim_token = NULL,
       delivery_initialized_at = ?, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND status = 'fetching' AND fetch_claim_token = ?
       AND fetch_claim_revision = ? AND webhook_revision = ?`,
  )
    .bind(
      decision.status,
      fields.canonicalCreatedTime,
      fields.canonicalCreatedTimeUtc,
      fields.canonicalFromId,
      fields.canonicalIsPublished,
      fields.canonicalType,
      fields.canonicalPermalink,
      decision.normalizedMessage ?? null,
      decision.reason ?? null,
      decision.errorCode ?? null,
      decision.status === "ready" ? now.toISOString() : null,
      now.toISOString(),
      hint.pageId,
      hint.postId,
      claimToken,
      claimRevision,
      claimRevision,
    );

  if (decision.status === "ready") {
    const results = await env.DB.batch([
      result,
      ...(["discord", "telegram"] as const).map((destination) =>
        env.DB.prepare(
          `INSERT INTO post_deliveries (
             page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
           )
           SELECT page_id, post_id, ?, 'pending', normalized_message, 0, ?, ?
           FROM post_inbox
           WHERE page_id = ? AND post_id = ? AND status = 'ready'
             AND delivery_initialized_at IS NOT NULL AND normalized_message IS NOT NULL
           ON CONFLICT(page_id, post_id, destination) DO NOTHING`,
        ).bind(destination, now.toISOString(), now.toISOString(), hint.pageId, hint.postId),
      ),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 1) return false;
    return releaseForChangedRevision(env, hint, claimToken, claimRevision, now);
  }

  const updated = await result.run();
  if ((updated.meta.changes ?? 0) === 1) return false;

  return releaseForChangedRevision(env, hint, claimToken, claimRevision, now);
}

async function saveUnpublishedOutcome(
  env: ProcessingEnv,
  hint: ProcessingMessage,
  claimToken: string,
  fields: CanonicalFields,
  now: Date,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE post_inbox
     SET status = CASE WHEN webhook_revision > fetch_claim_revision THEN 'pending' ELSE 'held' END,
       canonical_created_time = ?, canonical_created_time_utc = ?, canonical_from_id = ?, canonical_is_published = 0,
       canonical_type = NULL, canonical_permalink = ?, normalized_message = NULL,
       hold_reason = CASE WHEN webhook_revision > fetch_claim_revision THEN NULL ELSE 'unpublished' END,
       last_error_code = CASE
         WHEN webhook_revision > fetch_claim_revision THEN 'graph_publication_pending'
         ELSE NULL
       END,
       next_fetch_at = CASE WHEN webhook_revision > fetch_claim_revision THEN ? ELSE NULL END,
       fetch_claim_token = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND status = 'fetching' AND fetch_claim_token = ?
     RETURNING status`,
  )
    .bind(
      fields.canonicalCreatedTime,
      fields.canonicalCreatedTimeUtc,
      fields.canonicalFromId,
      fields.canonicalPermalink,
      now.toISOString(),
      now.toISOString(),
      hint.pageId,
      hint.postId,
      claimToken,
    )
    .first<{ status: string }>();
  return result?.status === "pending";
}

function canonicalFields(post: CanonicalPagePost, canonicalType: CanonicalType | null, permalink: string | null): CanonicalFields {
  const from = isObject(post.from) && typeof post.from.id === "string" ? post.from.id : null;
  return {
    canonicalCreatedTime: typeof post.created_time === "string" ? post.created_time : null,
    canonicalCreatedTimeUtc: normalizeGraphDateTime(typeof post.created_time === "string" ? post.created_time : null),
    canonicalFromId: from,
    canonicalIsPublished: typeof post.is_published === "boolean" ? Number(post.is_published) : null,
    canonicalType,
    canonicalPermalink: permalink,
  };
}

async function processClaimedPost(
  env: ProcessingEnv,
  hint: ProcessingMessage,
  claimToken: string,
  claimRevision: number,
  attempt: number,
  pageAccessToken: string,
): Promise<boolean> {
  const saveDecision = (
    fields: CanonicalFields,
    decision: {
      status: "ready" | "ignored" | "held";
      reason?: string | null;
      errorCode?: string | null;
      normalizedMessage?: string | null;
    },
    now: Date,
  ) => saveCanonicalDecision(env, hint, claimToken, claimRevision, fields, decision, now);

  const requestUrl = new URL(`${GRAPH_API_ORIGIN}/${GRAPH_API_VERSION}/${encodeURIComponent(hint.postId)}`);
  requestUrl.searchParams.set(
    "fields",
    env.AI_HEADLINES_ENABLED === "true" ? GRAPH_POST_FIELDS_WITH_IMAGES : GRAPH_POST_FIELDS,
  );

  let response: Response;
  try {
    response = await fetch(requestUrl, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json", authorization: `Bearer ${pageAccessToken}` },
    });
  } catch {
    return saveRetryableFailure(env, hint, claimToken, claimRevision, attempt, "graph_network_error", null, new Date());
  }

  if (!response.ok) {
    const status = response.status;
    if (status === 429 || status === 408 || status === 425 || status >= 500) {
      const errorCode = status === 429 ? "graph_rate_limited" : "graph_server_error";
      return saveRetryableFailure(env, hint, claimToken, claimRevision, attempt, errorCode, response.headers.get("retry-after"), new Date());
    }

    const errorCode = status === 401 || status === 403 ? "graph_authorization" : `graph_http_${status}`;
    return saveHold(
      env,
      hint,
      claimToken,
      claimRevision,
      status === 401 || status === 403 ? "graph_authorization" : "graph_request_rejected",
      errorCode,
      new Date(),
    );
  }

  let responseData: unknown;
  try {
    responseData = await response.json();
  } catch {
    return saveHold(env, hint, claimToken, claimRevision, "graph_invalid_json", "graph_invalid_json", new Date());
  }
  if (!isObject(responseData)) {
    return saveHold(env, hint, claimToken, claimRevision, "graph_invalid_response", "graph_invalid_response", new Date());
  }

  const post = responseData as CanonicalPagePost;
  if (typeof post.id !== "string" || post.id !== hint.postId) {
    return saveHold(env, hint, claimToken, claimRevision, "canonical_id_mismatch", "graph_post_id_mismatch", new Date());
  }

  const fromId = isObject(post.from) && typeof post.from.id === "string" ? post.from.id : null;
  const baseFields = canonicalFields(post, null, validateFacebookPermalink(post.permalink_url));
  if (fromId === null || !/^\d+$/.test(fromId)) {
    return saveDecision(
      baseFields,
      { status: "held", reason: "canonical_author_missing", errorCode: "graph_author_missing" },
      new Date(),
    );
  }

  if (fromId !== hint.pageId) {
    return saveDecision(baseFields, { status: "ignored", reason: "non_page_author" }, new Date());
  }

  if (typeof post.is_published !== "boolean") {
    return saveDecision(
      baseFields,
      { status: "held", reason: "canonical_publication_state_missing", errorCode: "graph_publication_state_missing" },
      new Date(),
    );
  }

  if (!post.is_published) {
    return saveUnpublishedOutcome(env, hint, claimToken, baseFields, new Date());
  }

  const createdTime = parseGraphDateTime(post.created_time);
  if (createdTime === null) {
    return saveDecision(
      baseFields,
      { status: "held", reason: "canonical_created_time_missing_or_ambiguous", errorCode: "graph_created_time_invalid" },
      new Date(),
    );
  }

  const cutoff = parseActivationCutoff(env.ACTIVATION_CUTOFF_UTC);
  if (cutoff.kind === "invalid") {
    return saveDecision(
      baseFields,
      {
        status: "held",
        reason: "activation_cutoff_invalid",
        errorCode: "activation_cutoff_invalid",
      },
      new Date(),
    );
  }

  const type = classifyPostType(post.status_type, post.attachments);
  const fields = { ...baseFields, canonicalType: type };
  if (!type) {
    return saveDecision(
      fields,
      { status: "held", reason: "unsupported_or_ambiguous_post_type", errorCode: "graph_post_type_unsupported" },
      new Date(),
    );
  }

  if (!fields.canonicalPermalink) {
    return saveDecision(
      fields,
      { status: "held", reason: "canonical_facebook_permalink_invalid", errorCode: "graph_permalink_invalid" },
      new Date(),
    );
  }

  if (cutoff.kind === "valid" && createdTime < cutoff.time) {
    return saveDecision(fields, { status: "ignored", reason: "created_before_activation_cutoff" }, new Date());
  }

  if (env.AI_HEADLINES_ENABLED === "true") {
    const image = firstImageReference(post.attachments);
    const now = new Date().toISOString();
    const saved = await saveAIHeadlineSnapshot(env, {
      pageId: hint.pageId,
      postId: hint.postId,
      claimToken,
      claimRevision,
      canonicalCreatedTime: fields.canonicalCreatedTime,
      canonicalCreatedTimeUtc: fields.canonicalCreatedTimeUtc,
      canonicalFromId: fields.canonicalFromId,
      canonicalIsPublished: fields.canonicalIsPublished,
      canonicalType: fields.canonicalType!,
      canonicalPermalink: fields.canonicalPermalink,
      caption: freezeCaption(post.message),
      imageUri: image.uri,
      imageState: image.state,
      now,
    });
    return saved ? false : releaseForChangedRevision(env, hint, claimToken, claimRevision, new Date());
  }

  const normalizedMessage = `${normalizeHeadline(post.message)}\n${fields.canonicalPermalink}`;
  return saveDecision(fields, { status: "ready", normalizedMessage }, new Date());
}

interface ReadyInboxPost {
  normalized_message: string;
  canonical_created_time: string;
}

async function readReadyPost(env: ProcessingEnv, hint: ProcessingMessage) {
  const ready = await env.DB.prepare(
    `SELECT normalized_message, canonical_created_time FROM post_inbox
     WHERE page_id = ? AND post_id = ? AND status = 'ready'`,
  )
    .bind(hint.pageId, hint.postId)
    .first<ReadyInboxPost>();
  if (!ready?.normalized_message || !ready.canonical_created_time) return null;
  return {
    pageId: hint.pageId,
    postId: hint.postId,
    normalizedMessage: ready.normalized_message,
    canonicalCreatedTime: ready.canonical_created_time,
  };
}

async function deliverReadyPost(env: ProcessingEnv, post: ReadyPost): Promise<number | null> {
  const deliveries = await Promise.allSettled([
    deliverReadyPostToDiscord(env, post),
    deliverReadyPostToTelegram(env, post),
  ]);
  if (deliveries.some((delivery) => delivery.status === "rejected")) {
    throw new Error("Destination delivery state update failed");
  }

  const retryDelays = deliveries
    .filter((delivery): delivery is PromiseFulfilledResult<number | null> => delivery.status === "fulfilled")
    .map((delivery) => delivery.value)
    .filter((delay): delay is number => delay !== null);
  return retryDelays.length > 0 ? Math.min(...retryDelays) : null;
}

async function processInboxHint(env: ProcessingEnv, body: unknown): Promise<number | null> {
  if (!isObject(body)) return null;
  const pageId = body.pageId;
  const postId = body.postId;
  if (
    typeof pageId !== "string" ||
    pageId !== env.FACEBOOK_PAGE_ID ||
    typeof postId !== "string" ||
    postId.length === 0 ||
    postId.length > MAX_POST_ID_LENGTH
  ) {
    return null;
  }

  const hint = { pageId, postId };
  const now = new Date();
  const hasRetryVersion = Number.isSafeInteger(body.aiRetryVersion) && Number(body.aiRetryVersion) > 0;
  if (hasRetryVersion) {
    const retryDelay = await retryDelayForAIJob(env, pageId, postId, Number(body.aiRetryVersion));
    if (retryDelay === null) return null;
    if (retryDelay > 0) return retryDelay;
  } else if (await hasPendingManualAIRetry(env, pageId, postId)) {
    // Pre-retry Meta/Queue hints carry no attempt version; they cannot consume an
    // explicitly authorized retry or turn its quota wait into a new held result.
    return null;
  }
  const alreadyReady = await readReadyPost(env, hint);
  if (alreadyReady) return deliverReadyPost(env, alreadyReady);

  if (await processAIHeadlineJob(env, hint.pageId, hint.postId)) {
    const readyFromHeadlineJob = await readReadyPost(env, hint);
    if (readyFromHeadlineJob) return deliverReadyPost(env, readyFromHeadlineJob);
    await enqueueTelegramReviewAlert(env, hint.pageId, hint.postId);
    return null;
  }

  const pageAccessToken = env.META_PAGE_ACCESS_TOKEN;
  if (!pageAccessToken) {
    await deferForMissingToken(env, hint, now);
    return null;
  }

  const claim = await claimInboxRow(env, hint, now);
  if (claim === null) {
    const becameReady = await readReadyPost(env, hint);
    return becameReady ? deliverReadyPost(env, becameReady) : null;
  }

  const needsFreshFetch = await processClaimedPost(
    env,
    hint,
    claim.claimToken,
    claim.claimRevision,
    claim.attempt,
    pageAccessToken,
  );
  if (needsFreshFetch) return 60;

  if (await processAIHeadlineJob(env, hint.pageId, hint.postId)) {
    const readyFromHeadlineJob = await readReadyPost(env, hint);
    if (readyFromHeadlineJob) return deliverReadyPost(env, readyFromHeadlineJob);
    await enqueueTelegramReviewAlert(env, hint.pageId, hint.postId);
    return null;
  }

  const readyPost = await readReadyPost(env, hint);
  return readyPost ? deliverReadyPost(env, readyPost) : null;
}

export async function processQueueBatch(batch: MessageBatch<ProcessingMessage>, env: ProcessingEnv): Promise<void> {
  for (const message of batch.messages) {
    try {
      const retryDelaySeconds = await processInboxHint(env, message.body);
      if (retryDelaySeconds !== null) message.retry({ delaySeconds: retryDelaySeconds });
      else message.ack();
    } catch {
      message.retry({ delaySeconds: 60 });
    } finally {
      if (
        isObject(message.body) &&
        typeof message.body.pageId === "string" &&
        typeof message.body.postId === "string" &&
        typeof message.body.recoveryClaimToken === "string"
      ) {
        await env.DB.prepare(
          `UPDATE post_inbox SET recovery_claim_token = NULL, recovery_claim_until = NULL
           WHERE page_id = ? AND post_id = ? AND recovery_claim_token = ?`,
        )
          .bind(message.body.pageId, message.body.postId, message.body.recoveryClaimToken)
          .run()
          .catch(() => undefined);
      }
    }
  }
}

export type { ProcessingMessage };
