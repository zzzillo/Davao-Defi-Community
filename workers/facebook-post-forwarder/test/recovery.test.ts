import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type WorkerEnv } from "../src/index";
import { processFailedQueueBatch, type FailedQueueMessage } from "../src/recovery";

const PAGE_ID = "123456789012345";
const QUEUE_NAME = "ddc-facebook-forwarder-processing";
const WEBHOOK_URL = "https://discord.com/api/webhooks/123456789012345678/test-token";
let alertMessageCounter = 0;

interface TestQueueMessage {
  body: unknown;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
}

const scheduledWorker = worker as typeof worker & {
  scheduled?: (_event: unknown, env: WorkerEnv) => Promise<void>;
};
const queueWorker = worker as typeof worker & {
  queue?: (batch: { queue: string; messages: TestQueueMessage[] }, env: WorkerEnv) => Promise<void>;
};

function readyId(index: number): string {
  return "ready_" + String(index).padStart(3, "0");
}

async function addPost(postId: string, options: {
  status?: "pending" | "fetching" | "ready" | "held";
  createdAt?: string;
  receivedAt?: string;
  updatedAt?: string;
  nextFetchAt?: string | null;
  rawCreatedTime?: string | null;
  utcCreatedTime?: string | null;
  deliveryInitialized?: boolean;
} = {}) {
  const now = new Date().toISOString();
  const status = options.status ?? "pending";
  const hasCanonical = status === "ready" || status === "held";
  const rawTime = "rawCreatedTime" in options ? options.rawCreatedTime : (hasCanonical ? "2026-06-01T00:00:00+0000" : null);
  const utcTime = "utcCreatedTime" in options ? options.utcCreatedTime : (hasCanonical ? "2026-06-01T00:00:00.000Z" : null);
  const permalink = "https://www.facebook.com/DavaoDeFiCommunity/posts/" + postId;
  await env.DB.prepare(
    "INSERT INTO post_inbox (page_id, post_id, status, received_at, last_received_at, " +
    "last_webhook_verb, last_webhook_item, next_fetch_at, canonical_created_time, " +
    "canonical_created_time_utc, canonical_from_id, canonical_is_published, canonical_type, " +
    "canonical_permalink, normalized_message, delivery_initialized_at, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, 'add', 'post', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    PAGE_ID, postId, status, options.receivedAt ?? now, now, options.nextFetchAt ?? null,
    rawTime, utcTime, hasCanonical ? PAGE_ID : null, hasCanonical ? 1 : null,
    hasCanonical ? "text" : null, hasCanonical ? permalink : null,
    status === "ready" ? "Caption " + postId + "\n" + permalink : null,
    options.deliveryInitialized ? (options.createdAt ?? now) : null,
    options.createdAt ?? now, options.updatedAt ?? now,
  ).run();
}

async function addHeadlineJob(postId: string, options: {
  state?: "pending" | "processing" | "needs_review" | "held";
  phase?: "frozen" | "caption_started" | "image_pending" | "image_started" | "complete";
  attemptVersion?: number;
  reviewVersion?: number;
  claimUntil?: string | null;
  alertMarker?: number | null;
} = {}) {
  const now = new Date().toISOString();
  const state = options.state ?? "pending";
  await addPost(postId, { status: "held" });
  await env.DB.prepare(
    `UPDATE post_inbox SET hold_reason = 'ai_processing_pending', last_error_code = NULL,
       normalized_message = NULL WHERE page_id = ? AND post_id = ?`,
  ).bind(PAGE_ID, postId).run();
  await env.DB.prepare(
    `INSERT INTO post_headline_jobs (
       page_id, post_id, state, processing_phase, frozen_caption, frozen_image_state,
       frozen_permalink, result_status, safe_reason, claim_token, claim_until,
       review_version, attempt_version, missing_alert_version, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'Frozen public caption', 'missing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    PAGE_ID,
    postId,
    state,
    options.phase ?? (state === "needs_review" ? "complete" : "frozen"),
    "https://www.facebook.com/DavaoDeFiCommunity/posts/" + postId,
    state === "needs_review" ? "needs_review" : null,
    state === "held" ? "ai_caption_request_uncertain" : null,
    state === "processing" ? "active-ai-claim" : null,
    options.claimUntil ?? null,
    options.reviewVersion ?? 1,
    options.attemptVersion ?? 1,
    options.alertMarker ?? null,
    now,
    now,
  ).run();
}

async function addReviewAlert(postId: string, options: {
  status?: "pending" | "sending" | "sent" | "held" | "blocked";
  nextAttemptAtMs?: number | null;
  messageId?: string | null;
  attempts?: number;
  reviewVersion?: number;
  updatedAt?: string;
} = {}) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO telegram_review_alerts (
       page_id, post_id, review_version, status, attempt_count, next_attempt_at_ms,
       message_id, claim_token, safe_reason, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ai_caption_needs_review', ?, ?)`,
  ).bind(
    PAGE_ID,
    postId,
    options.reviewVersion ?? 1,
    options.status ?? "sent",
    options.attempts ?? (options.status === "pending" ? 0 : 1),
    options.nextAttemptAtMs ?? null,
    options.messageId ?? (options.status === "pending" ? null : String(9_000_000 + ++alertMessageCounter)),
    options.status === "sending" ? "alert-claim" : null,
    now,
    options.updatedAt ?? now,
  ).run();
}

async function addDelivery(postId: string, options: {
  destination?: "discord" | "telegram";
  status?: string;
  attempts?: number;
  nextAttemptAt?: string | null;
  updatedAt?: string;
  messageId?: string | null;
} = {}) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO post_deliveries (page_id, post_id, destination, status, payload, " +
    "attempt_count, next_attempt_at, claim_token, message_id, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    PAGE_ID, postId, options.destination ?? "discord", options.status ?? "pending",
    "Frozen " + postId + "\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/" + postId,
    options.attempts ?? 0, options.nextAttemptAt ?? null,
    options.status === "sending" ? "seeded-claim" : null, options.messageId ?? null,
    now, options.updatedAt ?? now,
  ).run();
}

function recoveryEnv(send: (body: unknown) => Promise<void>, overrides: Record<string, unknown> = {}) {
  return {
    ...env,
    FACEBOOK_PAGE_ID: PAGE_ID,
    DELIVERY_ENABLED: "false",
    PROCESSING_QUEUE: { send: vi.fn(send) },
    ...overrides,
  } as unknown as WorkerEnv;
}

interface ResourceMetrics {
  d1Calls: number;
  queueCalls: number;
}

function instrumentD1(database: D1Database, metrics: ResourceMetrics): D1Database {
  const statements = new WeakMap<object, object>();
  const wrapStatement = (statement: object): object => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === "bind" && typeof value === "function") {
          return (...args: unknown[]) => wrapStatement(value.apply(target, args));
        }
        if (["first", "all", "run"].includes(String(property)) && typeof value === "function") {
          return (...args: unknown[]) => {
            metrics.d1Calls += 1;
            return value.apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    statements.set(proxy, statement);
    return proxy;
  };
  return new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => wrapStatement(target.prepare(query));
      }
      if (property === "batch") {
        return (batch: object[]) => {
          metrics.d1Calls += 1;
          return target.batch(batch.map((statement) => statements.get(statement) ?? statement) as D1PreparedStatement[]);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function resourceMeasuredEnv(metrics: ResourceMetrics, send: (body: unknown) => Promise<void>, allowlist: string) {
  return {
    ...env,
    DB: instrumentD1(env.DB, metrics),
    FACEBOOK_PAGE_ID: PAGE_ID,
    DELIVERY_ENABLED: "true",
    DELIVERY_MODE: "test",
    TEST_POST_IDS: allowlist,
    DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    TELEGRAM_BOT_TOKEN: "123456:abcdef_TEST-token",
    TELEGRAM_CHAT_ID: "123456789",
    PROCESSING_QUEUE: {
      send: vi.fn(async (body: unknown) => {
        metrics.queueCalls += 1;
        await send(body);
      }),
    },
  } as unknown as WorkerEnv;
}

async function runCron(testEnv: WorkerEnv) {
  if (!scheduledWorker.scheduled) throw new Error("scheduled handler is missing");
  await scheduledWorker.scheduled({}, testEnv);
}

function failedMessage(body: unknown, attempts = 10) {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() } as TestQueueMessage & { attempts: number };
}

describe("scheduled and failed-queue recovery", () => {
  beforeEach(async () => {
    alertMessageCounter = 0;
    await env.DB.prepare("DROP TRIGGER IF EXISTS fail_failed_queue_audit_insert").run();
    await env.DB.prepare("DELETE FROM failed_queue_audit").run();
    await env.DB.prepare("DELETE FROM telegram_webhook_updates").run();
    await env.DB.prepare("DELETE FROM telegram_review_alerts").run();
    await env.DB.prepare("DELETE FROM ai_generation_cooldowns").run();
    await env.DB.prepare("DELETE FROM post_deliveries").run();
    await env.DB.prepare("DELETE FROM post_headline_jobs").run();
    await env.DB.prepare("DELETE FROM post_inbox").run();
  });

  afterEach(() => vi.restoreAllMocks());

  it("caps canonical, AI, alert, and delivery selections at 8 total items", async () => {
    for (let index = 0; index < 8; index += 1) {
      await addPost("pending_" + String(index).padStart(3, "0"), { receivedAt: "2026-12-02T00:00:00.000Z" });
    }
    for (let index = 0; index < 10; index += 1) {
      await addPost(readyId(index), { status: "ready", createdAt: "2026-11-30T00:00:00.000Z" });
    }
    const queued: unknown[] = [];
    const allowlist = Array.from({ length: 10 }, (_, index) => readyId(index)).join(",");
    await runCron(recoveryEnv(async (body) => { queued.push(body); }, {
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "test",
      TEST_POST_IDS: allowlist,
      DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    }));

    expect(queued).toHaveLength(8);
    expect(new Set(queued.map((body) => (body as { postId: string }).postId)).size).toBe(8);
    expect(queued.filter((body) => (body as { postId: string }).postId.startsWith("ready_")).length).toBe(7);
    expect(queued.filter((body) => (body as { postId: string }).postId.startsWith("pending_")).length).toBe(1);
  });

  it("gives each recovery kind a place before filling the eight item budget", async () => {
    for (let index = 0; index < 8; index += 1) {
      await addPost("old_canonical_" + String(index).padStart(2, "0"), { receivedAt: "2020-01-01T00:00:00.000Z" });
    }
    await addHeadlineJob("fair_ai_retry");
    await addHeadlineJob("fair_alert", { state: "needs_review" });
    await addReviewAlert("fair_alert", { status: "pending", attempts: 0, nextAttemptAtMs: null });

    const metrics = { d1Calls: 0, queueCalls: 0 };
    const queued: unknown[] = [];
    await runCron(resourceMeasuredEnv(metrics, async (body) => { queued.push(body); }, [
      ...Array.from({ length: 8 }, (_, index) => "old_canonical_" + String(index).padStart(2, "0")),
      "fair_ai_retry", "fair_alert",
    ].join(",")));

    expect(queued).toHaveLength(8);
    expect(queued.some((body) => (body as { postId?: string }).postId === "fair_ai_retry")).toBe(true);
    expect(queued.some((body) => (body as { kind?: string; postId?: string }).kind === "ai-review-alert" &&
      (body as { postId?: string }).postId === "fair_alert")).toBe(true);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
  });

  it("keeps the maximum delivery burst below the Free 50-call ceiling", async () => {
    const postIds = Array.from({ length: 8 }, (_, index) => readyId(index));
    for (const postId of postIds) {
      await addPost(postId, { status: "ready", deliveryInitialized: true });
      await addDelivery(postId, { destination: "discord" });
      await addDelivery(postId, { destination: "telegram" });
    }
    const metrics = { d1Calls: 0, queueCalls: 0 };
    await runCron(resourceMeasuredEnv(metrics, async () => undefined, postIds.join(",")));

    expect(metrics.queueCalls).toBe(8);
    expect(metrics.d1Calls).toBeLessThanOrEqual(42);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
  });

  it("keeps an enqueue-failure burst within the Free 50-call ceiling", async () => {
    const postIds = Array.from({ length: 8 }, (_, index) => readyId(index));
    for (const postId of postIds) {
      await addPost(postId, { status: "ready", deliveryInitialized: true });
      await addDelivery(postId, { destination: "discord" });
      await addDelivery(postId, { destination: "telegram" });
    }
    const metrics = { d1Calls: 0, queueCalls: 0 };
    await runCron(resourceMeasuredEnv(metrics, async () => {
      if (metrics.queueCalls === 8) throw new Error("queue unavailable");
    }, postIds.join(",")));

    expect(metrics.queueCalls).toBe(8);
    expect(metrics.d1Calls).toBeLessThanOrEqual(42);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
  });

  it("recovers only materialized missing alerts and advances through them without scanning alerted history", async () => {
    for (let index = 0; index < 20; index += 1) {
      const postId = "historical_alerted_" + String(index).padStart(2, "0");
      await addHeadlineJob(postId, { state: "needs_review", alertMarker: null });
      await addReviewAlert(postId, { status: "sent" });
    }
    const missingIds = Array.from({ length: 9 }, (_, index) => "missing_alert_" + String(index).padStart(2, "0"));
    for (const postId of missingIds) {
      await addHeadlineJob(postId, { state: "needs_review", alertMarker: 1 });
    }
    const queued: unknown[] = [];
    const metrics = { d1Calls: 0, queueCalls: 0 };
    const testEnv = resourceMeasuredEnv(metrics, async (body) => { queued.push(body); },
      [...missingIds, ...Array.from({ length: 20 }, (_, index) => "historical_alerted_" + String(index).padStart(2, "0"))].join(","));

    await runCron(testEnv);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
    expect(metrics.queueCalls).toBe(8);
    expect(queued).toHaveLength(8);
    expect(queued.every((body) => (body as { kind?: string }).kind === "ai-review-alert")).toBe(true);
    expect(new Set(queued.map((body) => (body as { postId: string }).postId)).size).toBe(8);
    expect(await env.DB.prepare(
      "SELECT count(*) AS count FROM telegram_review_alerts WHERE post_id LIKE 'missing_alert_%'",
    ).first()).toEqual({ count: 8 });
    expect(await env.DB.prepare(
      "SELECT count(*) AS count FROM post_headline_jobs WHERE post_id LIKE 'missing_alert_%' AND missing_alert_version IS NOT NULL",
    ).first()).toEqual({ count: 1 });

    metrics.d1Calls = 0;
    metrics.queueCalls = 0;
    await runCron(testEnv);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
    expect(queued).toHaveLength(16);
    expect(queued.slice(8).some((body) => (body as { postId: string }).postId === missingIds[8])).toBe(true);
    const plan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN SELECT page_id, post_id FROM post_headline_jobs
       INDEXED BY post_headline_jobs_missing_alert_idx
       WHERE page_id = ? AND missing_alert_version IS NOT NULL
         AND missing_alert_version = review_version AND review_status = 'open'
         AND accepted_headline IS NULL AND state IN ('held', 'needs_image', 'needs_review')
         AND NOT EXISTS (SELECT 1 FROM telegram_review_alerts a
           WHERE a.page_id = post_headline_jobs.page_id AND a.post_id = post_headline_jobs.post_id
             AND a.review_version = post_headline_jobs.review_version)
       ORDER BY updated_at, post_id LIMIT 8`,
    ).bind(PAGE_ID).all<{ detail: string }>();
    expect(plan.results.some((row) => row.detail.includes("post_headline_jobs_missing_alert_idx"))).toBe(true);
    const stalePlan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN SELECT page_id, post_id FROM post_headline_jobs
       INDEXED BY post_headline_jobs_stale_started_idx
       WHERE page_id = ? AND state = 'processing' AND processing_phase IN ('caption_started', 'image_started')
         AND (claim_until IS NULL OR claim_until <= ?)
       ORDER BY claim_until, post_id LIMIT 8`,
    ).bind(PAGE_ID, new Date().toISOString()).all<{ detail: string }>();
    expect(stalePlan.results.some((row) => row.detail.includes("post_headline_jobs_stale_started_idx"))).toBe(true);
  });

  it("holds an expired started AI request without calling a provider or requeueing it", async () => {
    const postId = "stale_ai_started";
    await addHeadlineJob(postId, {
      state: "processing",
      phase: "caption_started",
      claimUntil: new Date(Date.now() - 60_000).toISOString(),
    });
    const queued: unknown[] = [];
    await runCron(recoveryEnv(async (body) => { queued.push(body); }));

    expect(queued.some((body) => (body as { postId?: string }).postId === postId)).toBe(false);
    expect(await env.DB.prepare(
      "SELECT state, processing_phase, safe_reason, claim_token FROM post_headline_jobs WHERE post_id = ?",
    ).bind(postId).first()).toEqual({
      state: "held",
      processing_phase: "caption_started",
      safe_reason: "ai_caption_request_uncertain",
      claim_token: null,
    });
    expect(await env.DB.prepare(
      "SELECT status, hold_reason FROM post_inbox WHERE post_id = ?",
    ).bind(postId).first()).toEqual({ status: "held", hold_reason: "ai_caption_request_uncertain" });
  });

  it("waits for the saved Gemini cooldown and includes the manual retry attempt version", async () => {
    const postId = "quota_retry";
    await addHeadlineJob(postId, { state: "pending", attemptVersion: 2 });
    const cooldown = Date.now() + 60_000;
    await env.DB.prepare(
      `INSERT INTO ai_generation_cooldowns (cooldown_key, until_epoch_ms, reason_code, updated_at)
       VALUES ('gemini', ?, 'gemini_api_quota', ?)`,
    ).bind(cooldown, new Date().toISOString()).run();
    const queued: unknown[] = [];
    const testEnv = recoveryEnv(async (body) => { queued.push(body); });

    await runCron(testEnv);
    expect(queued).toHaveLength(0);
    await env.DB.prepare("UPDATE ai_generation_cooldowns SET until_epoch_ms = ? WHERE cooldown_key = 'gemini'")
      .bind(Date.now() - 1).run();
    await runCron(testEnv);

    expect(queued).toEqual([expect.objectContaining({
      pageId: PAGE_ID,
      postId,
      aiRetryVersion: 2,
      recoveryClaimToken: expect.any(String),
    })]);
  });

  it("keeps an eight item manual AI retry burst within the combined call guard", async () => {
    const postIds = Array.from({ length: 8 }, (_, index) => "manual_ai_" + String(index).padStart(2, "0"));
    for (const postId of postIds) await addHeadlineJob(postId, { state: "pending", attemptVersion: 2 });
    const metrics = { d1Calls: 0, queueCalls: 0 };
    const queued: unknown[] = [];

    await runCron(resourceMeasuredEnv(metrics, async (body) => { queued.push(body); }, postIds.join(",")));

    expect(queued).toHaveLength(8);
    expect(queued.every((body) => (body as { aiRetryVersion?: number }).aiRetryVersion === 2)).toBe(true);
    expect(metrics.queueCalls).toBe(8);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
  });

  it("keeps an eight item due alert burst within the combined call guard", async () => {
    const postIds = Array.from({ length: 8 }, (_, index) => "due_alert_" + String(index).padStart(2, "0"));
    for (const postId of postIds) {
      await addHeadlineJob(postId, { state: "needs_review" });
      await addReviewAlert(postId, { status: "pending", attempts: 2, nextAttemptAtMs: Date.now() - 1 });
    }
    const metrics = { d1Calls: 0, queueCalls: 0 };
    const queued: unknown[] = [];

    await runCron(resourceMeasuredEnv(metrics, async (body) => { queued.push(body); }, postIds.join(",")));

    expect(queued).toHaveLength(8);
    expect(queued.every((body) => (body as { kind?: string }).kind === "ai-review-alert")).toBe(true);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
  });

  it("keeps an eight item stale AI hold burst within the combined call guard", async () => {
    const postIds = Array.from({ length: 8 }, (_, index) => "stale_ai_" + String(index).padStart(2, "0"));
    const expired = new Date(Date.now() - 11 * 60_000).toISOString();
    for (const postId of postIds) {
      await addHeadlineJob(postId, { state: "processing", phase: "image_started", claimUntil: expired });
    }
    const metrics = { d1Calls: 0, queueCalls: 0 };

    await runCron(resourceMeasuredEnv(metrics, async () => undefined, postIds.join(",")));

    expect(metrics.queueCalls).toBe(0);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
    expect(await env.DB.prepare(
      "SELECT count(*) AS count FROM post_headline_jobs WHERE state = 'held' AND safe_reason = 'ai_image_request_uncertain'",
    ).first()).toEqual({ count: 8 });
  });

  it("keeps an eight item stale alert hold burst within the combined call guard", async () => {
    const postIds = Array.from({ length: 8 }, (_, index) => "stale_alert_" + String(index).padStart(2, "0"));
    const stale = new Date(Date.now() - 11 * 60_000).toISOString();
    for (const postId of postIds) {
      await addHeadlineJob(postId, { state: "needs_review" });
      await addReviewAlert(postId, { status: "sending", updatedAt: stale });
    }
    const metrics = { d1Calls: 0, queueCalls: 0 };

    await runCron(resourceMeasuredEnv(metrics, async () => undefined, postIds.join(",")));

    expect(metrics.queueCalls).toBe(0);
    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
    expect(await env.DB.prepare(
      "SELECT count(*) AS count FROM telegram_review_alerts WHERE status = 'held' AND last_error_code = 'telegram_review_send_uncertain'",
    ).first()).toEqual({ count: 8 });
  });

  it("recovers a newly materialized alert after its first enqueue fails", async () => {
    const postId = "missing_alert_enqueue_failure";
    await addHeadlineJob(postId, { state: "needs_review", alertMarker: 1 });
    const failedMetrics = { d1Calls: 0, queueCalls: 0 };
    await runCron(resourceMeasuredEnv(failedMetrics, async () => { throw new Error("queue unavailable"); }, postId));
    expect(failedMetrics.d1Calls + failedMetrics.queueCalls).toBeLessThanOrEqual(50);
    expect(await env.DB.prepare(
      "SELECT status, attempt_count FROM telegram_review_alerts WHERE post_id = ?",
    ).bind(postId).first()).toEqual({ status: "pending", attempt_count: 0 });

    const recovered: unknown[] = [];
    const recoveryMetrics = { d1Calls: 0, queueCalls: 0 };
    await runCron(resourceMeasuredEnv(recoveryMetrics, async (body) => { recovered.push(body); }, postId));
    expect(recovered).toEqual([expect.objectContaining({ kind: "ai-review-alert", postId })]);
    expect(recoveryMetrics.d1Calls + recoveryMetrics.queueCalls).toBeLessThanOrEqual(50);
  });

  it("requeues only due pending alerts and holds stale sending alerts without resending them", async () => {
    const dueId = "alert_due";
    const futureId = "alert_future";
    const sendingId = "alert_uncertain";
    const heldId = "alert_held_uncertain";
    const doneId = "alert_three_attempts";
    for (const postId of [dueId, futureId, sendingId, heldId, doneId]) {
      await addHeadlineJob(postId, { state: "needs_review" });
    }
    const stale = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    await addReviewAlert(dueId, { status: "pending", attempts: 2, nextAttemptAtMs: Date.now() - 1000 });
    await addReviewAlert(futureId, { status: "pending", attempts: 1, nextAttemptAtMs: Date.now() + 60_000 });
    await addReviewAlert(sendingId, { status: "sending", updatedAt: stale });
    await addReviewAlert(heldId, { status: "held" });
    await addReviewAlert(doneId, { status: "blocked", attempts: 3 });
    const queued: unknown[] = [];
    await runCron(recoveryEnv(async (body) => { queued.push(body); }, {
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "test",
      TEST_POST_IDS: [dueId, futureId, sendingId, heldId, doneId].join(","),
      TELEGRAM_BOT_TOKEN: "123456:abcdef_TEST-token",
      TELEGRAM_CHAT_ID: "123456789",
    }));

    expect(queued).toEqual([expect.objectContaining({ kind: "ai-review-alert", postId: dueId, reviewVersion: 1 })]);
    expect(await env.DB.prepare("SELECT status, attempt_count FROM telegram_review_alerts WHERE post_id = ?")
      .bind(dueId).first()).toEqual({ status: "pending", attempt_count: 2 });
    expect(await env.DB.prepare("SELECT status, claim_token, last_error_code FROM telegram_review_alerts WHERE post_id = ?")
      .bind(sendingId).first()).toEqual({ status: "held", claim_token: null, last_error_code: "telegram_review_send_uncertain" });
    expect(await env.DB.prepare("SELECT status FROM telegram_review_alerts WHERE post_id = ?")
      .bind(heldId).first()).toEqual({ status: "held" });
  });

  it("compensates an AI recovery lease when queue enqueue fails and leaves it recoverable", async () => {
    const postId = "ai_enqueue_failure";
    await addHeadlineJob(postId);
    const metrics = { d1Calls: 0, queueCalls: 0 };
    await runCron(resourceMeasuredEnv(metrics, async () => { throw new Error("queue unavailable"); }, postId));

    expect(metrics.d1Calls + metrics.queueCalls).toBeLessThanOrEqual(50);
    expect(await env.DB.prepare(
      "SELECT recovery_claim_token, recovery_claim_until FROM post_inbox WHERE post_id = ?",
    ).bind(postId).first()).toEqual({ recovery_claim_token: null, recovery_claim_until: null });
  });

  it("compares normalized UTC dates for Graph +0000, +08:00, and +0530 values", async () => {
    await addPost("before_cutoff", { status: "ready", rawCreatedTime: "2026-05-31T23:00:00+0000", utcCreatedTime: "2026-05-31T23:00:00.000Z" });
    await addPost("equal_cutoff", { status: "ready", rawCreatedTime: "2026-06-01T08:00:00+08:00", utcCreatedTime: "2026-06-01T00:00:00.000Z" });
    await addPost("after_cutoff", { status: "ready", rawCreatedTime: "2026-06-01T05:30:01+0530", utcCreatedTime: "2026-06-01T00:00:01.000Z" });
    const queued: unknown[] = [];
    await runCron(recoveryEnv(async (body) => { queued.push(body); }, {
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "live",
      ACTIVATION_CUTOFF_UTC: "2026-06-01T00:00:00Z",
      DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    }));
    expect(queued.map((body) => (body as { postId: string }).postId).sort()).toEqual(["after_cutoff", "equal_cutoff"]);
  });

  it("fails closed on unnormalized legacy timestamps without starving valid ready rows", async () => {
    await addPost("legacy_unparseable", { status: "ready", rawCreatedTime: "not-a-date", utcCreatedTime: null });
    for (let index = 0; index < 30; index += 1) {
      await addPost("legacy_before_" + String(index).padStart(2, "0"), {
        status: "ready",
        rawCreatedTime: "2026-05-31T23:00:00+0000",
        utcCreatedTime: "2026-05-31T23:00:00.000Z",
        createdAt: "2026-05-31T23:00:00.000Z",
      });
    }
    await addPost("legacy_valid", {
      status: "ready",
      rawCreatedTime: "2026-06-01T08:00:00+08:00",
      utcCreatedTime: "2026-06-01T00:00:00.000Z",
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    const queued: unknown[] = [];
    await runCron(recoveryEnv(async (body) => { queued.push(body); }, {
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "live",
      ACTIVATION_CUTOFF_UTC: "2026-06-01T00:00:00Z",
      DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    }));
    expect(queued.map((body) => (body as { postId: string }).postId)).toEqual(["legacy_valid"]);
  });

  it("keeps delivery backlog off while continuing canonical fetch recovery", async () => {
    await addPost("canonical_due");
    await addPost("delivery_due", { status: "ready" });
    await addDelivery("delivery_due", { attempts: 3 });
    const queued: unknown[] = [];
    await runCron(recoveryEnv(async (body) => { queued.push(body); }));
    expect(queued).toEqual([{ pageId: PAGE_ID, postId: "canonical_due", recoveryClaimToken: expect.any(String) }]);
    expect(await env.DB.prepare("SELECT status, attempt_count FROM post_deliveries WHERE post_id = 'delivery_due' AND destination = 'discord'").first())
      .toEqual({ status: "pending", attempt_count: 3 });
  });

  it("fails closed for missing allowlists, invalid modes, and invalid live cutoffs", async () => {
    await addPost("gate_post", { status: "ready" });
    const send = vi.fn(async (_body: unknown) => undefined);
    const invalidConfigs = [
      { DELIVERY_ENABLED: "true", DELIVERY_MODE: "test", TEST_POST_IDS: undefined, DISCORD_WEBHOOK_URL: WEBHOOK_URL },
      { DELIVERY_ENABLED: "true", DELIVERY_MODE: "staging", TEST_POST_IDS: "gate_post", DISCORD_WEBHOOK_URL: WEBHOOK_URL },
      { DELIVERY_ENABLED: "true", DELIVERY_MODE: "live", ACTIVATION_CUTOFF_UTC: undefined, DISCORD_WEBHOOK_URL: WEBHOOK_URL },
      { DELIVERY_ENABLED: "true", DELIVERY_MODE: "live", ACTIVATION_CUTOFF_UTC: "2026-06-01T00:00:00+00:00", DISCORD_WEBHOOK_URL: WEBHOOK_URL },
    ];
    for (const config of invalidConfigs) await runCron(recoveryEnv(send, config));
    expect(send).not.toHaveBeenCalled();
  });

  it("uses exact test allowlist IDs and ignores future D1 retry deadlines", async () => {
    await addPost("test_post", { status: "ready", deliveryInitialized: true });
    await addPost("test_post_suffix", { status: "ready" });
    const future = new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString();
    await addDelivery("test_post", { nextAttemptAt: future, attempts: 2 });
    const queued: unknown[] = [];
    const testEnv = recoveryEnv(async (body) => { queued.push(body); }, {
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "test",
      TEST_POST_IDS: "test_post",
      DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    });
    await runCron(testEnv);
    expect(queued).toHaveLength(0);
    await env.DB.prepare("UPDATE post_deliveries SET next_attempt_at = ? WHERE post_id = 'test_post' AND destination = 'discord'")
      .bind(new Date(Date.now() - 1000).toISOString()).run();
    await runCron(testEnv);
    expect(queued.map((body) => (body as { postId: string }).postId)).toEqual(["test_post"]);
  });

  it("turns stale sending into held uncertain state before any requeue", async () => {
    const postId = "stale_sending";
    await addPost(postId, { status: "ready" });
    await addDelivery(postId, { status: "sending", attempts: 1, updatedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() });
    let observedStatus: string | null = null;
    await runCron(recoveryEnv(async () => {
      const row = await env.DB.prepare("SELECT status FROM post_deliveries WHERE post_id = ? AND destination = 'discord'")
        .bind(postId).first<{ status: string }>();
      observedStatus = row?.status ?? null;
    }, {
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "test",
      TEST_POST_IDS: postId,
      DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    }));
    expect(observedStatus).toBe("held");
    expect(await env.DB.prepare("SELECT status, attempt_count, last_error_code FROM post_deliveries WHERE post_id = ? AND destination = 'discord'")
      .bind(postId).first()).toMatchObject({
        status: "held",
        attempt_count: 1,
        last_error_code: "delivery_stale_sending_uncertain",
      });
  });

  it("recovers an eligible ready row that has no destination ledger", async () => {
    const postId = "ready_without_ledger";
    await addPost(postId, { status: "ready" });
    const queued: unknown[] = [];
    await runCron(recoveryEnv(async (body) => {
      const ledgers = await env.DB.prepare("SELECT destination, status FROM post_deliveries WHERE post_id = ? ORDER BY destination")
        .bind(postId).all<{ destination: string; status: string }>();
      expect(ledgers.results).toEqual([
        { destination: "discord", status: "pending" },
        { destination: "telegram", status: "pending" },
      ]);
      queued.push(body);
    }, {
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "test",
      TEST_POST_IDS: postId,
      DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    }));
    expect(queued.map((body) => (body as { postId: string }).postId)).toEqual([postId]);
    expect(await env.DB.prepare("SELECT delivery_initialized_at FROM post_inbox WHERE post_id = ?").bind(postId).first())
      .toMatchObject({ delivery_initialized_at: expect.any(String) });
  });

  it("protects overlapping runs with leases and releases leases after send failure", async () => {
    await addPost("overlap_pending");
    let notifySendStarted: (() => void) | undefined;
    let releaseFirstSend: (() => void) | undefined;
    const sendStarted = new Promise<void>((resolve) => { notifySendStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseFirstSend = resolve; });
    const send = vi.fn(async () => {
      if (send.mock.calls.length === 1) {
        notifySendStarted?.();
        await release;
      }
    });
    const testEnv = recoveryEnv(send);
    const firstRun = runCron(testEnv);
    await sendStarted;
    await runCron(testEnv);
    releaseFirstSend?.();
    await firstRun;
    expect(send).toHaveBeenCalledOnce();

    await env.DB.prepare("UPDATE post_inbox SET recovery_claim_until = NULL, recovery_claim_token = NULL WHERE post_id = 'overlap_pending'").run();
    const failure = vi.fn(async () => { throw new Error("queue unavailable"); });
    await runCron(recoveryEnv(failure));
    expect(await env.DB.prepare("SELECT recovery_claim_until FROM post_inbox WHERE post_id = 'overlap_pending'").first())
      .toMatchObject({ recovery_claim_until: null });
    const recovered = vi.fn(async () => undefined);
    await runCron(recoveryEnv(recovered));
    expect(recovered).toHaveBeenCalledOnce();
  });

  it("clears cron lease when its hinted Worker message is consumed", async () => {
    await addPost("lease_release");
    let hint: unknown;
    await runCron(recoveryEnv(async (body) => { hint = body; }));
    const message = { body: hint, ack: vi.fn(), retry: vi.fn() };
    if (!queueWorker.queue) throw new Error("queue handler is missing");
    await queueWorker.queue({ queue: QUEUE_NAME, messages: [message] }, {
      ...env,
      FACEBOOK_PAGE_ID: PAGE_ID,
      DELIVERY_ENABLED: "false",
    } as unknown as WorkerEnv);
    expect(await env.DB.prepare("SELECT recovery_claim_until FROM post_inbox WHERE post_id = 'lease_release'").first())
      .toMatchObject({ recovery_claim_until: null });
  });

  it("persists failed-queue audit before ack and leaves delivery state untouched", async () => {
    const postId = "failed_message";
    await addPost(postId, { status: "ready" });
    await addDelivery(postId, { status: "sent", attempts: 1, messageId: "7654321" });
    const message = failedMessage({ pageId: PAGE_ID, postId });
    await processFailedQueueBatch([message, failedMessage({ pageId: PAGE_ID, postId })] as unknown as FailedQueueMessage[], {
      DB: env.DB,
      FACEBOOK_PAGE_ID: PAGE_ID,
    });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT failure_code, attempts FROM failed_queue_audit WHERE post_id = ?").bind(postId).first())
      .toEqual({ failure_code: "processing_queue_exhausted", attempts: 10 });
    expect(await env.DB.prepare("SELECT status, message_id FROM post_deliveries WHERE post_id = ? AND destination = 'discord'").bind(postId).first())
      .toEqual({ status: "sent", message_id: "7654321" });
  });

  it("retries failed-queue audit persistence when D1 fails", async () => {
    await env.DB.prepare(
      "CREATE TRIGGER fail_failed_queue_audit_insert BEFORE INSERT ON failed_queue_audit " +
      "BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END",
    ).run();
    const message = failedMessage({ pageId: PAGE_ID, postId: "audit_failure" });
    await processFailedQueueBatch([message] as unknown as FailedQueueMessage[], { DB: env.DB, FACEBOOK_PAGE_ID: PAGE_ID });
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 900 });
    await env.DB.prepare("DROP TRIGGER fail_failed_queue_audit_insert").run();
  });
});
