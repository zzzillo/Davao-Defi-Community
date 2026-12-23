const MAX_DELIVERY_ATTEMPTS = 10;
const BASE_RETRY_DELAY_MS = 60_000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1_000;
const MAX_QUEUE_DELAY_SECONDS = 86_400;
const MAX_DATE_MS = 8_640_000_000_000_000;

export type DeliveryDestination = "discord" | "telegram";

export interface DeliveryEnvironment {
  DB: D1Database;
  DELIVERY_ENABLED?: string;
  DELIVERY_MODE?: string;
  TEST_POST_IDS?: string;
  ACTIVATION_CUTOFF_UTC?: string;
}

export interface ReadyPost {
  pageId: string;
  postId: string;
  normalizedMessage: string;
  canonicalCreatedTime: string;
}

export type DeliveryEligibility = "skip" | "before_cutoff" | "eligible";

export type DeliverySendResult =
  | { kind: "sent"; messageId: string }
  | { kind: "rate_limited"; retryAfterHeader: string | null; retryAfterSeconds: number | null }
  | { kind: "blocked"; errorCode: string }
  | { kind: "uncertain"; errorCode: string };

interface DeliveryClaim {
  attempt_count: number;
  payload: string;
  claim_token: string;
}

interface DeliveryRow {
  status: string;
  attempt_count: number;
  next_attempt_at: string | null;
}

type ExplicitDeadline = { kind: "absent" } | { kind: "invalid" } | { kind: "valid"; time: number };

function parseGraphDateTime(value: string): number | null {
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
  if (year < 1970 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  if (day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;

  let offsetMinutes = 0;
  const zone = match[8]!;
  if (zone !== "Z") {
    const zoneMatch = zone.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (!zoneMatch) return null;
    const offsetHour = Number(zoneMatch[2]);
    const offsetMinute = Number(zoneMatch[3]);
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return null;
    if (zoneMatch[1] === "-" && offsetHour === 0 && offsetMinute === 0) return null;
    offsetMinutes = (zoneMatch[1] === "+" ? 1 : -1) * (offsetHour * 60 + offsetMinute);
  }

  const fraction = match[7] ?? "";
  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, "0"));
  return Date.UTC(year, month - 1, day, hour, minute, second, milliseconds) - offsetMinutes * 60_000;
}

function parseUtcCutoff(value: string | undefined): number | null {
  if (!value || !value.endsWith("Z")) return null;
  return parseGraphDateTime(value);
}

export function normalizeGraphDateTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const time = parseGraphDateTime(value);
  return time === null ? null : new Date(time).toISOString();
}

export function normalizeUtcCutoff(value: string | undefined): string | null {
  const time = parseUtcCutoff(value);
  return time === null ? null : new Date(time).toISOString();
}

export function checkDeliveryEligibility(
  env: DeliveryEnvironment,
  post: ReadyPost,
): DeliveryEligibility {
  if (env.DELIVERY_ENABLED !== "true") return "skip";

  const mode = env.DELIVERY_MODE ?? "test";
  if (mode === "test") {
    const allowedIds = (env.TEST_POST_IDS ?? "")
      .split(",")
      .map((postId) => postId.trim())
      .filter(Boolean);
    return allowedIds.includes(post.postId) ? "eligible" : "skip";
  }
  if (mode !== "live") return "skip";

  const cutoff = parseUtcCutoff(env.ACTIVATION_CUTOFF_UTC);
  const createdTime = parseGraphDateTime(post.canonicalCreatedTime);
  if (cutoff === null || createdTime === null) return "skip";
  return createdTime < cutoff ? "before_cutoff" : "eligible";
}

function retryAfterHeaderDeadline(value: string | null, now: number): ExplicitDeadline {
  if (value === null || value.trim() === "") return { kind: "absent" };
  const retryAfter = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(retryAfter)) {
    const seconds = Number(retryAfter);
    const time = now + seconds * 1_000;
    return Number.isFinite(seconds) && seconds >= 0 && Number.isFinite(time) && time <= MAX_DATE_MS
      ? { kind: "valid", time }
      : { kind: "invalid" };
  }

  const time = Date.parse(retryAfter);
  if (!Number.isFinite(time) || time < 0 || time > MAX_DATE_MS) return { kind: "invalid" };
  return { kind: "valid", time };
}

function retryAfterBodyDeadline(value: number | null, now: number): ExplicitDeadline {
  if (value === null) return { kind: "absent" };
  const time = now + value * 1_000;
  return Number.isFinite(value) && value >= 0 && Number.isFinite(time) && time <= MAX_DATE_MS
    ? { kind: "valid", time }
    : { kind: "invalid" };
}

function queueDelaySeconds(deadline: string, now: number): number {
  const remainingMs = Math.max(0, Date.parse(deadline) - now);
  return Math.max(1, Math.min(MAX_QUEUE_DELAY_SECONDS, Math.ceil(remainingMs / 1_000)));
}

async function findDeliveryRow(
  env: DeliveryEnvironment,
  post: ReadyPost,
  destination: DeliveryDestination,
): Promise<DeliveryRow | null> {
  return env.DB.prepare(
    `SELECT status, attempt_count, next_attempt_at FROM post_deliveries
     WHERE page_id = ? AND post_id = ? AND destination = ?`,
  )
    .bind(post.pageId, post.postId, destination)
    .first<DeliveryRow>();
}

export async function recordBeforeActivationCutoff(
  env: DeliveryEnvironment,
  post: ReadyPost,
  destination: DeliveryDestination,
  now = new Date().toISOString(),
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO post_deliveries (
      page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
    ) VALUES (?, ?, ?, 'skipped', ?, 0, ?, ?)
    ON CONFLICT(page_id, post_id, destination) DO NOTHING`,
  )
    .bind(post.pageId, post.postId, destination, post.normalizedMessage, now, now)
    .run();
  await env.DB.prepare(
    `UPDATE post_deliveries
     SET status = 'skipped', claim_token = NULL, next_attempt_at = NULL,
       last_error_code = 'before_activation_cutoff', updated_at = ?
     WHERE page_id = ? AND post_id = ? AND destination = ? AND status = 'pending'`,
  )
    .bind(now, post.pageId, post.postId, destination)
    .run();
}

async function recordHeld(
  env: DeliveryEnvironment,
  post: ReadyPost,
  destination: DeliveryDestination,
  claimToken: string,
  errorCode: string,
  now: string,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE post_deliveries
     SET status = 'held', claim_token = NULL, next_attempt_at = NULL, last_error_code = ?, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND destination = ? AND status = 'sending' AND claim_token = ?`,
  )
    .bind(errorCode, now, post.pageId, post.postId, destination, claimToken)
    .run();
}

async function recordBlocked(
  env: DeliveryEnvironment,
  post: ReadyPost,
  destination: DeliveryDestination,
  claimToken: string,
  errorCode: string,
  now: string,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE post_deliveries
     SET status = 'blocked', claim_token = NULL, next_attempt_at = NULL, last_error_code = ?, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND destination = ? AND status = 'sending' AND claim_token = ?`,
  )
    .bind(errorCode, now, post.pageId, post.postId, destination, claimToken)
    .run();
}

async function scheduleRateLimitRetry(
  env: DeliveryEnvironment,
  post: ReadyPost,
  destination: DeliveryDestination,
  claimToken: string,
  attempt: number,
  header: string | null,
  retryAfterSeconds: number | null,
  now: Date,
): Promise<number | null> {
  const nowMs = now.getTime();
  const headerDeadline = retryAfterHeaderDeadline(header, nowMs);
  const bodyDeadline = retryAfterBodyDeadline(retryAfterSeconds, nowMs);
  if (headerDeadline.kind === "invalid" || bodyDeadline.kind === "invalid") {
    await recordHeld(env, post, destination, claimToken, `${destination}_retry_after_invalid`, now.toISOString());
    return null;
  }

  if (attempt >= MAX_DELIVERY_ATTEMPTS) {
    await recordBlocked(env, post, destination, claimToken, `${destination}_retry_exhausted`, now.toISOString());
    return null;
  }

  const backoff = Math.min(BASE_RETRY_DELAY_MS * 2 ** Math.max(0, attempt - 1), MAX_RETRY_DELAY_MS);
  const explicitDeadlines = [headerDeadline, bodyDeadline]
    .filter((result): result is Extract<ExplicitDeadline, { kind: "valid" }> => result.kind === "valid")
    .map((result) => result.time);
  const deadline = Math.max(nowMs + backoff, ...explicitDeadlines);
  if (!Number.isFinite(deadline) || deadline > MAX_DATE_MS) {
    await recordHeld(env, post, destination, claimToken, `${destination}_retry_deadline_invalid`, now.toISOString());
    return null;
  }

  const nextAttemptAt = new Date(deadline).toISOString();
  await env.DB.prepare(
    `UPDATE post_deliveries
     SET status = 'pending', claim_token = NULL, next_attempt_at = ?, last_error_code = ?, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND destination = ? AND status = 'sending' AND claim_token = ?`,
  )
    .bind(nextAttemptAt, `${destination}_rate_limited`, now.toISOString(), post.pageId, post.postId, destination, claimToken)
    .run();
  return queueDelaySeconds(nextAttemptAt, nowMs);
}

export async function deliverWithLedger(
  env: DeliveryEnvironment,
  post: ReadyPost,
  destination: DeliveryDestination,
  send: (payload: string) => Promise<DeliverySendResult>,
  checkedEligibility = checkDeliveryEligibility(env, post),
): Promise<number | null> {
  if (checkedEligibility === "skip") return null;
  const now = new Date();
  const nowIso = now.toISOString();
  if (checkedEligibility === "before_cutoff") {
    await recordBeforeActivationCutoff(env, post, destination, nowIso);
    return null;
  }

  await env.DB.prepare(
    `INSERT INTO post_deliveries (
      page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
    ) VALUES (?, ?, ?, 'pending', ?, 0, ?, ?)
    ON CONFLICT(page_id, post_id, destination) DO NOTHING`,
  )
    .bind(post.pageId, post.postId, destination, post.normalizedMessage, nowIso, nowIso)
    .run();

  let row = await findDeliveryRow(env, post, destination);
  if (!row || row.status !== "pending") return null;
  if (row.attempt_count >= MAX_DELIVERY_ATTEMPTS) {
    await env.DB.prepare(
      `UPDATE post_deliveries
       SET status = 'blocked', last_error_code = ?, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND destination = ? AND status = 'pending' AND attempt_count >= ?`,
    )
      .bind(`${destination}_retry_exhausted`, nowIso, post.pageId, post.postId, destination, MAX_DELIVERY_ATTEMPTS)
      .run();
    return null;
  }

  if (row.next_attempt_at) {
    const nextAttemptTime = Date.parse(row.next_attempt_at);
    if (!Number.isFinite(nextAttemptTime)) {
      await env.DB.prepare(
        `UPDATE post_deliveries SET status = 'held', next_attempt_at = NULL,
          last_error_code = 'delivery_retry_deadline_invalid', updated_at = ?
         WHERE page_id = ? AND post_id = ? AND destination = ? AND status = 'pending'`,
      )
        .bind(nowIso, post.pageId, post.postId, destination)
        .run();
      return null;
    }
    if (nextAttemptTime > now.getTime()) return queueDelaySeconds(row.next_attempt_at, now.getTime());
  }

  const claimToken = crypto.randomUUID();
  const claim = await env.DB.prepare(
    `UPDATE post_deliveries
     SET status = 'sending', attempt_count = attempt_count + 1, next_attempt_at = NULL,
       claim_token = ?, last_error_code = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND destination = ? AND status = 'pending'
       AND attempt_count < ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
     RETURNING attempt_count, payload, claim_token`,
  )
    .bind(claimToken, nowIso, post.pageId, post.postId, destination, MAX_DELIVERY_ATTEMPTS, nowIso)
    .first<DeliveryClaim>();

  if (!claim) {
    row = await findDeliveryRow(env, post, destination);
    return row?.status === "pending" && row.next_attempt_at
      ? queueDelaySeconds(row.next_attempt_at, now.getTime())
      : null;
  }

  let sendResult: DeliverySendResult;
  try {
    sendResult = await send(claim.payload);
  } catch {
    sendResult = { kind: "uncertain", errorCode: "destination_network_uncertain" };
  }

  const finishedAt = new Date().toISOString();
  if (sendResult.kind === "sent") {
    let result: { message_id: string } | null;
    try {
      result = await env.DB.prepare(
        `UPDATE post_deliveries
         SET status = 'sent', message_id = ?, claim_token = NULL, next_attempt_at = NULL,
           last_error_code = NULL, updated_at = ?
         WHERE page_id = ? AND post_id = ? AND destination = ? AND status = 'sending' AND claim_token = ?
         RETURNING message_id`,
      )
        .bind(sendResult.messageId, finishedAt, post.pageId, post.postId, destination, claim.claim_token)
        .first<{ message_id: string }>();
    } catch (error) {
      try {
        await recordHeld(env, post, destination, claim.claim_token, `${destination}_confirmation_uncertain`, finishedAt);
      } catch {
        // The durable sending claim remains the no-resend barrier if D1 is unavailable.
      }
      throw error;
    }
    if (!result) {
      await recordHeld(env, post, destination, claim.claim_token, "delivery_confirmation_not_owned", finishedAt);
    }
    return null;
  }

  if (sendResult.kind === "rate_limited") {
    return scheduleRateLimitRetry(
      env,
      post,
      destination,
      claim.claim_token,
      claim.attempt_count,
      sendResult.retryAfterHeader,
      sendResult.retryAfterSeconds,
      new Date(),
    );
  }

  if (sendResult.kind === "blocked") {
    await recordBlocked(env, post, destination, claim.claim_token, sendResult.errorCode, finishedAt);
    return null;
  }

  await recordHeld(env, post, destination, claim.claim_token, sendResult.errorCode, finishedAt);
  return null;
}
