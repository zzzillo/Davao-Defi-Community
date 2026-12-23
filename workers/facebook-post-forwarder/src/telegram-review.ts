import { checkDeliveryEligibility, type ReadyPost } from "./delivery";
import { validHeadline } from "./gemini-client";
import { replyWithTelegramStatus } from "./telegram-status";

const MAX_WEBHOOK_BYTES = 64 * 1024;
const MAX_ALERT_ATTEMPTS = 3;
const MAX_TELEGRAM_MESSAGE_BYTES = 4096;
const MAX_QUEUE_DELAY_SECONDS = 86_400;
const QUOTA_COOLDOWN_DEFAULT_SECONDS = 24 * 60 * 60;
const MAX_DATE_MS = 8_640_000_000_000_000;

export interface TelegramReviewQueueMessage {
  kind: "ai-review-alert";
  pageId: string;
  postId: string;
  reviewVersion: number;
}

interface TelegramReviewEnvironment {
  DB: D1Database;
  FACEBOOK_PAGE_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  DELIVERY_ENABLED?: string;
  DELIVERY_MODE?: string;
  TEST_POST_IDS?: string;
  ACTIVATION_CUTOFF_UTC?: string;
  AI_HEADLINES_ENABLED?: string;
  GEMINI_FREE_TIER_VERIFIED?: string;
  PROCESSING_QUEUE?: Queue<unknown>;
}

interface ReviewJob {
  page_id: string;
  post_id: string;
  state: string;
  processing_phase: string;
  frozen_caption: string;
  frozen_image_uri: string | null;
  frozen_image_state: "available" | "missing" | "invalid";
  frozen_permalink: string;
  accepted_headline: string | null;
  safe_reason: string | null;
  result_status: string | null;
  review_status: string;
  review_version: number;
  attempt_version: number;
  caption_request_count: number;
  image_request_count: number;
  canonical_created_time: string | null;
}

interface ActiveAlert extends ReviewJob {
  message_id: string;
}

type OwnerAction = { kind: "release"; headline: string } | { kind: "skip" } | { kind: "retry" };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function constantTimeEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return difference === 0;
}

function positiveIntegerString(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9]\d{0,15}$/.test(value)) return value;
  return null;
}

function configuredPrivateChatId(value: string | undefined): string | null {
  if (!value || !/^[1-9]\d{0,15}$/.test(value)) return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? String(numeric) : null;
}

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_WEBHOOK_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function webhookResponse(status = 200): Response {
  return Response.json({ ok: status === 200 }, { status, headers: { "cache-control": "no-store" } });
}

function validEnglishHeadline(value: string): string | null {
  const headline = validHeadline(value);
  if (!headline || !/[\p{Script=Latin}]/u.test(headline)) return null;
  if (!/^[\p{Script=Latin}\p{Number}\p{Punctuation}\p{Separator}]+$/u.test(headline)) return null;
  return headline;
}

function actionFromText(value: unknown): OwnerAction | null {
  if (typeof value !== "string" || Array.from(value).length > 4096) return null;
  const text = value.trim();
  if (text === "/skip") return { kind: "skip" };
  if (text === "/retry") return { kind: "retry" };
  if (!text || text.startsWith("/")) return null;
  const headline = validEnglishHeadline(text);
  return headline ? { kind: "release", headline } : null;
}

async function recordIgnoredUpdate(env: TelegramReviewEnvironment, updateId: string, now: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO telegram_webhook_updates (update_id, outcome, received_at, updated_at)
       VALUES (?, 'pending', ?, ?)`,
    ).bind(updateId, now, now),
    env.DB.prepare(
      `UPDATE telegram_webhook_updates SET outcome = 'ignored', updated_at = ?
       WHERE update_id = ? AND outcome = 'pending'`,
    ).bind(now, updateId),
  ]);
}

async function findActiveAlert(
  env: TelegramReviewEnvironment,
  pageId: string,
  messageId: string,
): Promise<ActiveAlert | null> {
  return env.DB.prepare(
    `SELECT j.page_id, j.post_id, j.state, j.processing_phase, j.frozen_caption,
       j.frozen_image_uri, j.frozen_image_state, j.frozen_permalink, j.accepted_headline,
       a.safe_reason, j.result_status, j.review_status, j.review_version, j.attempt_version,
       j.caption_request_count, j.image_request_count, i.canonical_created_time, a.message_id
     FROM telegram_review_alerts a
     JOIN post_headline_jobs j ON j.page_id = a.page_id AND j.post_id = a.post_id
     JOIN post_inbox i ON i.page_id = j.page_id AND i.post_id = j.post_id
     WHERE a.page_id = ? AND a.message_id = ? AND a.status = 'sent'
       AND a.review_version = j.review_version AND j.review_status = 'open'
       AND j.state IN ('held', 'needs_image', 'needs_review') AND j.accepted_headline IS NULL
       AND i.status = 'held' AND i.canonical_permalink = j.frozen_permalink
     LIMIT 1`,
  ).bind(pageId, messageId).first<ActiveAlert>();
}

function baseActionStatements(
  env: TelegramReviewEnvironment,
  updateId: string,
  now: string,
): D1PreparedStatement[] {
  return [
    env.DB.prepare(
      `INSERT OR IGNORE INTO telegram_webhook_updates (update_id, outcome, received_at, updated_at)
       VALUES (?, 'pending', ?, ?)`,
    ).bind(updateId, now, now),
  ];
}

async function completeUpdate(env: TelegramReviewEnvironment, updateId: string, now: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE telegram_webhook_updates SET outcome = 'processed', updated_at = ?
     WHERE update_id = ? AND outcome = 'pending'`,
  ).bind(now, updateId).run();
}

async function applyRelease(
  env: TelegramReviewEnvironment,
  updateId: string,
  alert: ActiveAlert,
  headline: string,
  now: string,
): Promise<boolean> {
  const payload = `${headline}\n${alert.frozen_permalink}`;
  const statements = baseActionStatements(env, updateId, now);
  statements.push(
    env.DB.prepare(
      `UPDATE post_headline_jobs SET state = 'ready', processing_phase = 'complete',
         accepted_headline = ?, result_status = 'ready', safe_reason = NULL,
         review_status = 'released', missing_alert_version = NULL,
         claim_token = NULL, claim_until = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND review_status = 'open'
         AND state IN ('held', 'needs_image', 'needs_review') AND accepted_headline IS NULL
         AND EXISTS (SELECT 1 FROM telegram_webhook_updates WHERE update_id = ? AND outcome = 'pending')
         AND EXISTS (SELECT 1 FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?
           AND review_version = ? AND message_id = ? AND status = 'sent')
         AND EXISTS (SELECT 1 FROM post_inbox WHERE page_id = ? AND post_id = ?
           AND status = 'held' AND normalized_message IS NULL AND canonical_permalink = ?)`,
    ).bind(
      headline, now, alert.page_id, alert.post_id, alert.review_version, updateId,
      alert.page_id, alert.post_id, alert.review_version, alert.message_id,
      alert.page_id, alert.post_id, alert.frozen_permalink,
    ),
    env.DB.prepare(
      `UPDATE post_inbox SET status = 'ready', normalized_message = ?, hold_reason = NULL,
         last_error_code = NULL, next_fetch_at = NULL, delivery_initialized_at = ?, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND status = 'held' AND normalized_message IS NULL
         AND canonical_permalink = ? AND EXISTS (SELECT 1 FROM post_headline_jobs
           WHERE page_id = ? AND post_id = ? AND state = 'ready'
             AND accepted_headline = ? AND review_status = 'released')`,
    ).bind(payload, now, now, alert.page_id, alert.post_id, alert.frozen_permalink,
      alert.page_id, alert.post_id, headline),
    ...(["discord", "telegram"] as const).map((destination) => env.DB.prepare(
      `INSERT INTO post_deliveries (
         page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
       ) SELECT page_id, post_id, ?, 'pending', ?, 0, ?, ? FROM post_inbox
       WHERE page_id = ? AND post_id = ? AND status = 'ready' AND normalized_message = ?
       ON CONFLICT(page_id, post_id, destination) DO NOTHING`,
    ).bind(destination, payload, now, now, alert.page_id, alert.post_id, payload)),
    env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'closed', claim_token = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND message_id = ? AND status = 'sent'
         AND EXISTS (SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ?
           AND review_status = 'released' AND accepted_headline = ?)`,
    ).bind(now, alert.page_id, alert.post_id, alert.review_version, alert.message_id,
      alert.page_id, alert.post_id, headline),
    env.DB.prepare(
      `UPDATE telegram_webhook_updates SET outcome = 'processed', updated_at = ?
       WHERE update_id = ? AND outcome = 'pending'`,
    ).bind(now, updateId),
  );
  const results = await env.DB.batch(statements);
  return (results[1]?.meta.changes ?? 0) === 1;
}

async function applySkip(
  env: TelegramReviewEnvironment,
  updateId: string,
  alert: ActiveAlert,
  now: string,
): Promise<boolean> {
  const statements = baseActionStatements(env, updateId, now);
  statements.push(
    env.DB.prepare(
      `UPDATE post_headline_jobs SET state = 'held', review_status = 'skipped', missing_alert_version = NULL,
         safe_reason = 'ai_review_skipped', claim_token = NULL, claim_until = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND review_status = 'open'
         AND state IN ('held', 'needs_image', 'needs_review') AND accepted_headline IS NULL
         AND EXISTS (SELECT 1 FROM telegram_webhook_updates WHERE update_id = ? AND outcome = 'pending')
         AND EXISTS (SELECT 1 FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?
           AND review_version = ? AND message_id = ? AND status = 'sent')`,
    ).bind(now, alert.page_id, alert.post_id, alert.review_version, updateId,
      alert.page_id, alert.post_id, alert.review_version, alert.message_id),
    env.DB.prepare(
      `UPDATE post_inbox SET status = 'ignored', hold_reason = 'ai_review_skipped',
         last_error_code = 'ai_review_skipped', normalized_message = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND status = 'held' AND normalized_message IS NULL
         AND EXISTS (SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ?
           AND review_status = 'skipped' AND safe_reason = 'ai_review_skipped')`,
    ).bind(now, alert.page_id, alert.post_id, alert.page_id, alert.post_id),
    env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'closed', claim_token = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND message_id = ? AND status = 'sent'
         AND EXISTS (SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ?
           AND review_status = 'skipped')`,
    ).bind(now, alert.page_id, alert.post_id, alert.review_version, alert.message_id, alert.page_id, alert.post_id),
    env.DB.prepare(
      `UPDATE telegram_webhook_updates SET outcome = 'processed', updated_at = ?
       WHERE update_id = ? AND outcome = 'pending'`,
    ).bind(now, updateId),
  );
  const results = await env.DB.batch(statements);
  return (results[1]?.meta.changes ?? 0) === 1;
}

function retryPlan(job: ActiveAlert): { phase: "frozen" | "image_pending"; resetCaption: boolean; resetImage: boolean } | null {
  const imageCanBeRetried = job.frozen_image_state === "available" && job.frozen_image_uri !== null;
  const imagePhase = job.safe_reason === "ai_image_needs_review" ||
    job.processing_phase === "image_pending" || job.processing_phase === "image_started" ||
    (job.caption_request_count === 1 && job.image_request_count === 1);
  if (imagePhase && imageCanBeRetried) {
    return { phase: "image_pending", resetCaption: false, resetImage: true };
  }
  return { phase: "frozen", resetCaption: true, resetImage: true };
}

async function applyRetry(
  env: TelegramReviewEnvironment,
  updateId: string,
  alert: ActiveAlert,
  now: string,
): Promise<number | null> {
  if (alert.attempt_version >= 1_000_000 || alert.review_version >= 1_000_000) return null;
  const plan = retryPlan(alert);
  if (!plan) return null;
  const clearCaption = plan.resetCaption;
  const clearImage = plan.resetImage;
  const statements = baseActionStatements(env, updateId, now);
  statements.push(
    env.DB.prepare(
      `UPDATE post_headline_jobs SET state = 'pending', processing_phase = ?, missing_alert_version = NULL,
         result_status = NULL, safe_reason = NULL, review_status = 'open',
         attempt_version = attempt_version + 1, review_version = review_version + 1,
         caption_request_count = CASE WHEN ? = 1 THEN 0 ELSE caption_request_count END,
         image_request_count = CASE WHEN ? = 1 THEN 0 ELSE image_request_count END,
         caption_prompt_tokens = CASE WHEN ? = 1 THEN NULL ELSE caption_prompt_tokens END,
         caption_output_tokens = CASE WHEN ? = 1 THEN NULL ELSE caption_output_tokens END,
         caption_thought_tokens = CASE WHEN ? = 1 THEN NULL ELSE caption_thought_tokens END,
         image_prompt_tokens = CASE WHEN ? = 1 THEN NULL ELSE image_prompt_tokens END,
         image_output_tokens = CASE WHEN ? = 1 THEN NULL ELSE image_output_tokens END,
         image_thought_tokens = CASE WHEN ? = 1 THEN NULL ELSE image_thought_tokens END,
         claim_token = NULL, claim_until = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND attempt_version = ?
         AND review_status = 'open' AND state IN ('held', 'needs_image', 'needs_review')
         AND accepted_headline IS NULL AND EXISTS (
           SELECT 1 FROM telegram_webhook_updates WHERE update_id = ? AND outcome = 'pending'
         ) AND EXISTS (SELECT 1 FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?
           AND review_version = ? AND message_id = ? AND status = 'sent')`,
    ).bind(
      plan.phase, clearCaption ? 1 : 0, clearImage ? 1 : 0,
      clearCaption ? 1 : 0, clearCaption ? 1 : 0, clearCaption ? 1 : 0,
      clearImage ? 1 : 0, clearImage ? 1 : 0, clearImage ? 1 : 0,
      now, alert.page_id, alert.post_id, alert.review_version, alert.attempt_version, updateId,
      alert.page_id, alert.post_id, alert.review_version, alert.message_id,
    ),
    env.DB.prepare(
      `UPDATE post_inbox SET status = 'held', hold_reason = 'ai_processing_pending',
         last_error_code = NULL, normalized_message = NULL, next_fetch_at = NULL,
         delivery_initialized_at = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND status = 'held' AND normalized_message IS NULL
         AND EXISTS (SELECT 1 FROM telegram_webhook_updates WHERE update_id = ? AND outcome = 'pending')
         AND EXISTS (SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ?
           AND state = 'pending' AND attempt_version = ? AND review_version = ?)`,
    ).bind(now, alert.page_id, alert.post_id, updateId, alert.page_id, alert.post_id,
      alert.attempt_version + 1, alert.review_version + 1),
    env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'closed', claim_token = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND message_id = ? AND status = 'sent'
         AND EXISTS (SELECT 1 FROM post_headline_jobs WHERE page_id = ? AND post_id = ?
           AND state = 'pending' AND attempt_version = ? AND review_version = ?)`,
    ).bind(now, alert.page_id, alert.post_id, alert.review_version, alert.message_id,
      alert.page_id, alert.post_id, alert.attempt_version + 1, alert.review_version + 1),
    env.DB.prepare(
      `UPDATE telegram_webhook_updates SET outcome = 'processed', updated_at = ?
       WHERE update_id = ? AND outcome = 'pending'`,
    ).bind(now, updateId),
  );
  const results = await env.DB.batch(statements);
  return (results[1]?.meta.changes ?? 0) === 1 ? alert.attempt_version + 1 : null;
}

async function enqueueOwnerAction(
  env: TelegramReviewEnvironment,
  alert: ActiveAlert,
  action: OwnerAction,
  attemptVersion: number | null,
): Promise<void> {
  if (!env.PROCESSING_QUEUE) return;
  if (action.kind === "release") {
    await env.PROCESSING_QUEUE.send({ pageId: alert.page_id, postId: alert.post_id }).catch(() => undefined);
  } else if (action.kind === "retry" && attemptVersion !== null) {
    await env.PROCESSING_QUEUE.send({
      pageId: alert.page_id,
      postId: alert.post_id,
      aiRetryVersion: attemptVersion,
    }).catch(() => undefined);
  }
}

export async function handleTelegramReviewWebhook(
  request: Request,
  env: TelegramReviewEnvironment,
): Promise<Response> {
  const configuredSecret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!configuredSecret || configuredSecret.length > 256 || !/^[A-Za-z0-9_-]+$/.test(configuredSecret)) {
    return webhookResponse(503);
  }
  const suppliedSecret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (suppliedSecret.length > 256) return webhookResponse(401);
  if (!constantTimeEqual(configuredSecret, suppliedSecret)) return webhookResponse(401);
  if (request.method !== "POST") return webhookResponse(405);
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_WEBHOOK_BYTES) {
    return webhookResponse(413);
  }

  let body: Uint8Array | null;
  try {
    body = await readBoundedBody(request);
  } catch {
    return webhookResponse(400);
  }
  if (body === null) return webhookResponse(413);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return webhookResponse(400);
  }
  if (!isObject(parsed) || typeof parsed.update_id !== "number" ||
      !Number.isSafeInteger(parsed.update_id) || parsed.update_id < 0) return webhookResponse(400);

  const now = new Date().toISOString();
  try {
    const updateId = String(parsed.update_id);
    const message = isObject(parsed.message) ? parsed.message : null;
    const sender = message && isObject(message.from) ? message.from : null;
    const chat = message && isObject(message.chat) ? message.chat : null;
    const configuredChat = configuredPrivateChatId(env.TELEGRAM_CHAT_ID);
    const senderId = positiveIntegerString(sender?.id);
    const chatId = positiveIntegerString(chat?.id);

    if (
      !message || !configuredChat || sender?.is_bot === true || senderId !== configuredChat ||
      chat?.type !== "private" || chatId !== configuredChat
    ) {
      await recordIgnoredUpdate(env, updateId, now);
      return webhookResponse();
    }

    if (message.reply_to_message === undefined && typeof message.text === "string" && message.text.trim() === "/status") {
      const handled = await replyWithTelegramStatus(env, updateId);
      return webhookResponse(handled ? 200 : 503);
    }

    const messageId = isObject(message.reply_to_message)
      ? positiveIntegerString(message.reply_to_message.message_id)
      : null;
    if (!messageId || !env.FACEBOOK_PAGE_ID) {
      await recordIgnoredUpdate(env, updateId, now);
      return webhookResponse();
    }

    const action = actionFromText(message.text);
    if (!action) {
      await recordIgnoredUpdate(env, updateId, now);
      return webhookResponse();
    }
    const alert = await findActiveAlert(env, env.FACEBOOK_PAGE_ID, messageId);
    if (!alert) {
      await recordIgnoredUpdate(env, updateId, now);
      return webhookResponse();
    }

    if (action.kind === "release") {
      const released = await applyRelease(env, updateId, alert, action.headline, now);
      if (released) await enqueueOwnerAction(env, alert, action, null);
      else await completeUpdate(env, updateId, now);
      return webhookResponse();
    }
    if (action.kind === "skip") {
      await applySkip(env, updateId, alert, now);
      return webhookResponse();
    }
    const attemptVersion = await applyRetry(env, updateId, alert, now);
    if (attemptVersion !== null) await enqueueOwnerAction(env, alert, action, attemptVersion);
    else await completeUpdate(env, updateId, now);
    return webhookResponse();
  } catch {
    return webhookResponse(503);
  }
}

export async function enqueueTelegramReviewAlert(
  env: TelegramReviewEnvironment,
  pageId: string,
  postId: string,
): Promise<void> {
  const job = await env.DB.prepare(
    `SELECT state, review_status, review_version, accepted_headline
     FROM post_headline_jobs WHERE page_id = ? AND post_id = ?`,
  ).bind(pageId, postId).first<Pick<ReviewJob, "state" | "review_status" | "review_version" | "accepted_headline">>();
  if (!job || job.review_status !== "open" || job.accepted_headline !== null ||
      !["held", "needs_image", "needs_review"].includes(job.state)) return;
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO telegram_review_alerts (
         page_id, post_id, review_version, status, attempt_count, safe_reason, created_at, updated_at
       ) SELECT ?, ?, ?, 'pending', 0, safe_reason, ?, ? FROM post_headline_jobs
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND review_status = 'open'
         AND accepted_headline IS NULL AND state IN ('held', 'needs_image', 'needs_review')`,
    ).bind(pageId, postId, job.review_version, now, now, pageId, postId, job.review_version),
    env.DB.prepare(
      `UPDATE post_headline_jobs SET missing_alert_version = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND missing_alert_version = review_version
         AND EXISTS (SELECT 1 FROM telegram_review_alerts a WHERE a.page_id = post_headline_jobs.page_id
           AND a.post_id = post_headline_jobs.post_id AND a.review_version = post_headline_jobs.review_version)`,
    ).bind(now, pageId, postId, job.review_version),
  ]);
  if (!env.PROCESSING_QUEUE) return;
  const alert = {
    kind: "ai-review-alert",
    pageId,
    postId,
    reviewVersion: job.review_version,
  } satisfies TelegramReviewQueueMessage;
  await env.PROCESSING_QUEUE.send(alert).catch(() => undefined);
}

function parseBotToken(value: string | undefined): string | null {
  return value && /^\d+:[A-Za-z0-9_-]+$/.test(value) ? value : null;
}

function safeReason(value: string | null): string {
  return value && /^[a-z0-9_]{1,80}$/.test(value) ? value : "review_required";
}

function parseSendMessageId(value: unknown): string | null {
  return positiveIntegerString(value);
}

export async function sendTelegramReviewAlert(
  env: TelegramReviewEnvironment,
  pageId: string,
  postId: string,
  reviewVersion: number,
): Promise<void> {
  const context = await env.DB.prepare(
    `SELECT j.state, j.review_status, j.review_version, j.accepted_headline, a.safe_reason,
       j.frozen_permalink, i.canonical_created_time
     FROM post_headline_jobs j JOIN post_inbox i ON i.page_id = j.page_id AND i.post_id = j.post_id
     JOIN telegram_review_alerts a ON a.page_id = j.page_id AND a.post_id = j.post_id AND a.review_version = j.review_version
     WHERE j.page_id = ? AND j.post_id = ?`,
  ).bind(pageId, postId).first<{
    state: string; review_status: string; review_version: number; accepted_headline: string | null;
    safe_reason: string | null; frozen_permalink: string; canonical_created_time: string | null;
  }>();
  if (!context || context.review_version !== reviewVersion || context.review_status !== "open" ||
      context.accepted_headline !== null || !["held", "needs_image", "needs_review"].includes(context.state)) return;
  const deliveryEligibility = checkDeliveryEligibility(env, {
    pageId,
    postId,
    normalizedMessage: "",
    canonicalCreatedTime: context.canonical_created_time ?? "",
  } satisfies ReadyPost);
  if (deliveryEligibility !== "eligible") return;
  const botToken = parseBotToken(env.TELEGRAM_BOT_TOKEN);
  const chatId = configuredPrivateChatId(env.TELEGRAM_CHAT_ID);
  if (!botToken || !chatId || !context.frozen_permalink.startsWith("https://")) return;

  const claimToken = crypto.randomUUID();
  const now = new Date().toISOString();
  const claim = await env.DB.prepare(
    `UPDATE telegram_review_alerts SET status = 'sending', attempt_count = attempt_count + 1,
       claim_token = ?, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND review_version = ? AND status = 'pending'
       AND attempt_count < ? AND (next_attempt_at_ms IS NULL OR next_attempt_at_ms <= ?)
       AND EXISTS (SELECT 1 FROM post_headline_jobs
         WHERE page_id = ? AND post_id = ? AND review_version = ? AND review_status = 'open'
           AND state IN ('held', 'needs_image', 'needs_review') AND accepted_headline IS NULL)
     RETURNING attempt_count`,
  ).bind(claimToken, now, pageId, postId, reviewVersion, MAX_ALERT_ATTEMPTS, Date.now(),
    pageId, postId, reviewVersion).first<{ attempt_count: number }>();
  if (!claim) return;

  const alertText = [
    "PRIVATE AI HEADLINE REVIEW",
    `Post: ${context.frozen_permalink}`,
    `Safe reason: ${safeReason(context.safe_reason)}`,
    "Reply with an English headline of 120 characters or fewer to release this post.",
    "Reply /skip to cancel this post.",
    "Reply /retry to explicitly retry AI from the saved input.",
  ].join("\n");
  if (new TextEncoder().encode(alertText).byteLength > MAX_TELEGRAM_MESSAGE_BYTES) {
    await env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'held', claim_token = NULL,
         last_error_code = 'telegram_review_message_too_large', updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND status = 'sending' AND claim_token = ?`,
    ).bind(new Date().toISOString(), pageId, postId, reviewVersion, claimToken).run();
    return;
  }

  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: alertText, disable_web_page_preview: true }),
    });
  } catch {
    await holdUncertainAlert(env, pageId, postId, reviewVersion, claimToken, "telegram_review_send_uncertain");
    return;
  }
  if (response.status >= 300 && response.status < 400) {
    await holdUncertainAlert(env, pageId, postId, reviewVersion, claimToken, "telegram_review_redirect_uncertain");
    return;
  }
  if (response.status === 429) {
    const retryAfterSeconds = await telegramRetryAfterSeconds(response);
    const nextAttemptAt = Date.now() + retryAfterSeconds * 1000;
    const remainingAttempts = claim.attempt_count < MAX_ALERT_ATTEMPTS;
    await env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = ?, claim_token = NULL, next_attempt_at_ms = ?,
         last_error_code = 'telegram_review_rate_limited', updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND status = 'sending' AND claim_token = ?`,
    ).bind(remainingAttempts ? "pending" : "blocked", remainingAttempts ? nextAttemptAt : null,
      new Date().toISOString(), pageId, postId, reviewVersion, claimToken).run();
    if (remainingAttempts && env.PROCESSING_QUEUE) {
      const retryMessage = { kind: "ai-review-alert", pageId, postId, reviewVersion } satisfies TelegramReviewQueueMessage;
      await env.PROCESSING_QUEUE.send(retryMessage, {
        delaySeconds: Math.min(MAX_QUEUE_DELAY_SECONDS, retryAfterSeconds),
      }).catch(() => undefined);
    }
    return;
  }
  if (!response.ok) {
    await holdUncertainAlert(env, pageId, postId, reviewVersion, claimToken,
      response.status >= 500 ? "telegram_review_server_uncertain" : `telegram_review_http_${response.status}`);
    return;
  }
  let parsed: unknown;
  try {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_WEBHOOK_BYTES) throw new Error("large response");
    parsed = JSON.parse(text);
  } catch {
    await holdUncertainAlert(env, pageId, postId, reviewVersion, claimToken, "telegram_review_response_uncertain");
    return;
  }
  const result = isObject(parsed) && parsed.ok === true && isObject(parsed.result) ? parsed.result : null;
  const resultChat = result && isObject(result.chat) ? result.chat : null;
  const messageId = result ? parseSendMessageId(result.message_id) : null;
  const returnedChat = resultChat ? positiveIntegerString(resultChat.id) : null;
  if (!messageId || returnedChat !== chatId || (resultChat?.type !== undefined && resultChat.type !== "private")) {
    await holdUncertainAlert(env, pageId, postId, reviewVersion, claimToken, "telegram_review_response_uncertain");
    return;
  }
  await env.DB.prepare(
    `UPDATE telegram_review_alerts SET status = 'sent', message_id = ?, claim_token = NULL,
       last_error_code = NULL, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND review_version = ? AND status = 'sending' AND claim_token = ?
       AND attempt_count BETWEEN 1 AND ? AND EXISTS (SELECT 1 FROM post_headline_jobs
         WHERE page_id = ? AND post_id = ? AND review_version = ? AND review_status = 'open'
           AND accepted_headline IS NULL AND state IN ('held', 'needs_image', 'needs_review'))`,
  ).bind(messageId, new Date().toISOString(), pageId, postId, reviewVersion, claimToken,
    MAX_ALERT_ATTEMPTS, pageId, postId, reviewVersion).run();
}

async function telegramRetryAfterSeconds(response: Response): Promise<number> {
  const header = response.headers.get("retry-after");
  let seconds = header && /^\d+(?:\.\d+)?$/.test(header.trim()) ? Number(header.trim()) : NaN;
  if (!Number.isFinite(seconds) && header) {
    const deadline = Date.parse(header);
    if (Number.isFinite(deadline)) seconds = (deadline - Date.now()) / 1000;
  }
  if (!Number.isFinite(seconds) || seconds <= 0) {
    try {
      const body = await response.text();
      if (new TextEncoder().encode(body).byteLength <= MAX_WEBHOOK_BYTES) {
        const parsed: unknown = JSON.parse(body);
        const parameters = isObject(parsed) && isObject(parsed.parameters) ? parsed.parameters : null;
        seconds = typeof parameters?.retry_after === "number" ? parameters.retry_after : NaN;
      }
    } catch {
      seconds = NaN;
    }
  }
  // Telegram normally supplies parameters.retry_after; one minute is the documented safe default.
  const deadline = Date.now() + seconds * 1000;
  return Number.isFinite(seconds) && seconds > 0 && Number.isFinite(deadline) && deadline <= MAX_DATE_MS
    ? Math.ceil(seconds)
    : 60;
}

async function holdUncertainAlert(
  env: TelegramReviewEnvironment,
  pageId: string,
  postId: string,
  reviewVersion: number,
  claimToken: string,
  errorCode: string,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE telegram_review_alerts SET status = 'held', claim_token = NULL,
       last_error_code = ?, updated_at = ?
     WHERE page_id = ? AND post_id = ? AND review_version = ? AND status = 'sending' AND claim_token = ?`,
  ).bind(errorCode, new Date().toISOString(), pageId, postId, reviewVersion, claimToken).run();
}

export async function retryDelayForAIJob(
  env: TelegramReviewEnvironment,
  pageId: string,
  postId: string,
  attemptVersion: number,
): Promise<number | null> {
  const job = await env.DB.prepare(
    `SELECT attempt_version, state FROM post_headline_jobs WHERE page_id = ? AND post_id = ?`,
  ).bind(pageId, postId).first<{ attempt_version: number; state: string }>();
  if (!job || job.attempt_version !== attemptVersion || job.state !== "pending") return null;
  const cooldown = await env.DB.prepare(
    `SELECT until_epoch_ms FROM ai_generation_cooldowns WHERE cooldown_key = 'gemini'`,
  ).first<{ until_epoch_ms: number }>();
  if (!cooldown || !Number.isSafeInteger(cooldown.until_epoch_ms)) return 0;
  const remaining = Math.ceil((cooldown.until_epoch_ms - Date.now()) / 1000);
  return remaining > 0 ? Math.min(MAX_QUEUE_DELAY_SECONDS, remaining) : 0;
}

export async function hasPendingManualAIRetry(
  env: TelegramReviewEnvironment,
  pageId: string,
  postId: string,
): Promise<boolean> {
  const job = await env.DB.prepare(
    `SELECT attempt_version FROM post_headline_jobs
     WHERE page_id = ? AND post_id = ? AND state = 'pending' AND attempt_version > 1`,
  ).bind(pageId, postId).first<{ attempt_version: number }>();
  return job !== null;
}

export function quotaCooldownDeadline(retryAfterSeconds: number | undefined, now = Date.now()): number {
  const requested = Number.isFinite(retryAfterSeconds) && retryAfterSeconds! > 0
    ? Math.ceil(retryAfterSeconds!)
    : QUOTA_COOLDOWN_DEFAULT_SECONDS;
  const requestedDeadline = now + requested * 1000;
  const seconds = Number.isFinite(requestedDeadline) && requestedDeadline <= MAX_DATE_MS
    ? requested
    : QUOTA_COOLDOWN_DEFAULT_SECONDS;
  return now + seconds * 1000;
}
