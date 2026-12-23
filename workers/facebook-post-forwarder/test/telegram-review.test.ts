import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { processQueueBatch } from "../src/post-processing";
import {
  handleTelegramReviewWebhook,
  retryDelayForAIJob,
  sendTelegramReviewAlert,
} from "../src/telegram-review";

const PAGE_ID = "123456789012345";
const CHAT_ID = "987654321";
const WEBHOOK_SECRET = "local-telegram-webhook-secret";
const PERMALINK = "https://www.facebook.com/DavaoDeFiCommunity/posts/review_target";

function ownerUpdate(updateId: number, text: string, overrides: Record<string, unknown> = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: 902,
      text,
      from: { id: Number(CHAT_ID) },
      chat: { id: Number(CHAT_ID), type: "private" },
      reply_to_message: { message_id: 7001 },
      ...overrides,
    },
  };
}

function reviewEnv(
  queue: { send: (...args: any[]) => unknown } = { send: vi.fn(async () => undefined) },
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    DB: env.DB,
    FACEBOOK_PAGE_ID: PAGE_ID,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_CHAT_ID: CHAT_ID,
    TELEGRAM_BOT_TOKEN: "123456:test-only-token",
    DELIVERY_ENABLED: "false",
    DELIVERY_MODE: "test",
    TEST_POST_IDS: "",
    ACTIVATION_CUTOFF_UTC: "2026-06-01T00:00:00Z",
    ...overrides,
    PROCESSING_QUEUE: queue,
  };
}

async function addHeldJob(postId = "review_target") {
  const now = new Date().toISOString();
  const messageId = postId === "review_target" ? "7001" : "7002";
  await env.DB.prepare(
    `INSERT INTO post_inbox (
      page_id, post_id, status, received_at, last_received_at, last_webhook_verb,
      last_webhook_item, canonical_created_time, canonical_from_id, canonical_is_published,
      canonical_type, canonical_permalink, normalized_message, hold_reason, created_at, updated_at
    ) VALUES (?, ?, 'held', ?, ?, 'add', 'post', '2026-06-01T00:00:00Z', ?, 1,
      'text', ?, NULL, 'ai_caption_needs_review', ?, ?)`
  ).bind(PAGE_ID, postId, now, now, PAGE_ID, PERMALINK, now, now).run();
  await env.DB.prepare(
    `INSERT INTO post_headline_jobs (
      page_id, post_id, state, processing_phase, frozen_caption, frozen_image_state,
      frozen_permalink, result_status, safe_reason, created_at, updated_at
    ) VALUES (?, ?, 'needs_review', 'complete', 'Frozen source caption', 'missing',
      ?, 'needs_review', 'ai_caption_needs_review', ?, ?)`
  ).bind(PAGE_ID, postId, PERMALINK, now, now).run();
  await env.DB.prepare(
    `INSERT INTO telegram_review_alerts (
      page_id, post_id, review_version, status, attempt_count, message_id, created_at, updated_at
    ) VALUES (?, ?, 1, 'sent', 1, ?, ?, ?)`
  ).bind(PAGE_ID, postId, messageId, now, now).run();
}

async function addCanonicalInbox(postId: string, createdTime: string, permalink: string, status = "ready") {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO post_inbox (
      page_id, post_id, status, received_at, last_received_at, last_webhook_verb,
      last_webhook_item, canonical_created_time, canonical_created_time_utc, canonical_from_id, canonical_is_published,
      canonical_type, canonical_permalink, normalized_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'add', 'post', ?, ?, ?, 1, 'text', ?, ?, ?, ?)`
  ).bind(PAGE_ID, postId, status, now, now, createdTime, new Date(createdTime).toISOString(), PAGE_ID, permalink,
    status === "ready" ? `Saved headline\n${permalink}` : null, now, now).run();
}

async function postUpdate(update: unknown, options: {
  secret?: string;
  chatId?: string;
  queue?: { send: (...args: any[]) => unknown };
} = {}) {
  const response = await handleTelegramReviewWebhook(
    new Request("https://worker.test/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": options.secret ?? WEBHOOK_SECRET,
      },
      body: JSON.stringify(update),
    }),
    { ...reviewEnv(options.queue), ...(options.chatId ? { TELEGRAM_CHAT_ID: options.chatId } : {}) } as never,
  );
  return response;
}

async function statusRows(query: string): Promise<Record<string, unknown>[]> {
  const result = await env.DB.prepare(query).all<Record<string, unknown>>();
  return result.results;
}

async function job(postId = "review_target") {
  return env.DB.prepare(
    `SELECT state, review_status, accepted_headline, review_version, attempt_version
     FROM post_headline_jobs WHERE page_id = ? AND post_id = ?`
  ).bind(PAGE_ID, postId).first<Record<string, unknown>>();
}

async function inbox(postId = "review_target") {
  return env.DB.prepare(
    "SELECT status, normalized_message, hold_reason FROM post_inbox WHERE page_id = ? AND post_id = ?"
  ).bind(PAGE_ID, postId).first<Record<string, unknown>>();
}

describe("private Telegram headline review", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM telegram_status_replies").run();
    await env.DB.prepare("DELETE FROM telegram_webhook_updates").run();
    await env.DB.prepare("DELETE FROM telegram_review_alerts").run();
    await env.DB.prepare("DELETE FROM post_deliveries").run();
    await env.DB.prepare("DELETE FROM post_headline_jobs").run();
    await env.DB.prepare("DELETE FROM post_inbox").run();
  });

  afterEach(() => vi.restoreAllMocks());

  it("answers a standalone private /status while content delivery is paused without changing content state", async () => {
    await addHeldJob();
    await env.DB.prepare(
      `UPDATE post_headline_jobs SET caption_request_count = 1, caption_prompt_tokens = 20,
         caption_output_tokens = 8, caption_thought_tokens = NULL, image_request_count = 1,
         image_prompt_tokens = NULL, image_output_tokens = NULL, image_thought_tokens = NULL,
         frozen_image_uri = 'https://cdn.example.invalid/private-image-token'
       WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").run();
    const latestPermalink = "https://www.facebook.com/DavaoDeFiCommunity/posts/latest_target";
    await addCanonicalInbox("latest_target", "2026-06-02T00:00:00Z", latestPermalink);
    await addCanonicalInbox("stale_delivery", "2026-06-01T12:00:00Z", PERMALINK);
    await env.DB.prepare("UPDATE post_inbox SET updated_at = '2099-01-01T00:00:00Z' WHERE post_id = 'stale_delivery'").run();
    const attentionTime = new Date(Date.now() - 11 * 60_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO post_deliveries (
         page_id, post_id, destination, status, payload, attempt_count, claim_token, created_at, updated_at
       ) VALUES (?, 'review_target', 'discord', 'held', 'private payload', 1, NULL, ?, ?),
         (?, 'review_target', 'telegram', 'blocked', 'private payload', 1, NULL, ?, ?),
         (?, 'stale_delivery', 'discord', 'sending', 'private payload', 1, 'claim', ?, ?)`,
    ).bind(PAGE_ID, attentionTime, attentionTime, PAGE_ID, attentionTime, attentionTime,
      PAGE_ID, attentionTime, attentionTime).run();

    const before = {
      inbox: await statusRows("SELECT post_id, status, updated_at FROM post_inbox ORDER BY post_id"),
      jobs: await statusRows("SELECT post_id, state, review_status, updated_at FROM post_headline_jobs ORDER BY post_id"),
      deliveries: await statusRows("SELECT post_id, destination, status, attempt_count, updated_at FROM post_deliveries ORDER BY post_id, destination"),
      alerts: await statusRows("SELECT post_id, status, attempt_count, updated_at FROM telegram_review_alerts ORDER BY post_id"),
    };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const requestUrl = String(_input);
      expect(requestUrl).toMatch(/^https:\/\/api\.telegram\.org\/bot\d+:test-only-token\/sendMessage$/);
      const payload = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
      expect(payload.chat_id).toBe(CHAT_ID);
      expect(payload.text).toContain("Forwarding: OFF");
      expect(payload.text).toContain("AI headlines: OFF");
      expect(payload.text).toContain("Held posts: 1");
      expect(payload.text).toContain("Open AI reviews: 1");
      expect(payload.text).toContain("Latest canonical post: Jun 2, 2026, 8:00 AM");
      expect(payload.text).toContain(latestPermalink);
      expect(payload.text).toContain("Telegram: held 0, blocked 1, stale sending 0");
      expect(payload.text).toContain("Discord: held 1, blocked 0, stale sending 1");
      expect(payload.text).toContain("Caption requests: 1");
      expect(payload.text).toContain("input 20");
      expect(payload.text).toContain("output 8");
      expect(payload.text).toContain("thinking unknown (1 request)");
      expect(payload.text).toContain("Image requests: 1");
      expect(payload.text).toContain("input unknown (1 request)");
      expect(payload.text).not.toContain("private-image-token");
      return Response.json({ ok: true, result: { message_id: 9002, chat: { id: Number(CHAT_ID), type: "private" } } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await postUpdate(ownerUpdate(61, "  /status  ", { reply_to_message: undefined }));

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await env.DB.prepare("SELECT count(*) AS count FROM telegram_status_replies WHERE update_id = '61'").first())
      .toMatchObject({ count: 1 });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM telegram_webhook_updates").first())
      .toMatchObject({ count: 0 });
    expect({
      inbox: await statusRows("SELECT post_id, status, updated_at FROM post_inbox ORDER BY post_id"),
      jobs: await statusRows("SELECT post_id, state, review_status, updated_at FROM post_headline_jobs ORDER BY post_id"),
      deliveries: await statusRows("SELECT post_id, destination, status, attempt_count, updated_at FROM post_deliveries ORDER BY post_id, destination"),
      alerts: await statusRows("SELECT post_id, status, attempt_count, updated_at FROM telegram_review_alerts ORDER BY post_id"),
    }).toEqual(before);
  });

  it("only sends status to the authenticated configured private owner, never a bot or group", async () => {
    await addHeldJob();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect((await postUpdate(ownerUpdate(62, "/status", { reply_to_message: undefined }), { secret: "wrong" })).status)
      .toBe(401);
    await postUpdate(ownerUpdate(63, "/status", { from: { id: 123 }, reply_to_message: undefined }));
    await postUpdate(ownerUpdate(64, "/status", {
      chat: { id: -100, type: "supergroup" }, reply_to_message: undefined,
    }));
    await postUpdate(ownerUpdate(65, "/status", {
      from: { id: Number(CHAT_ID), is_bot: true }, reply_to_message: undefined,
    }));
    await postUpdate(ownerUpdate(66, "/status extra", { reply_to_message: undefined }));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT count(*) AS count FROM telegram_status_replies").first()).toMatchObject({ count: 0 });
    expect(await job()).toMatchObject({ state: "needs_review", review_status: "open" });
  });

  it("claims a status update before sending and never resends after an uncertain outcome", async () => {
    await addHeldJob();
    const fetchMock = vi.fn(async () => { throw new Error("network outcome unknown"); });
    vi.stubGlobal("fetch", fetchMock);
    const update = ownerUpdate(67, "/status", { reply_to_message: undefined });

    await postUpdate(update);
    await postUpdate(update);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await env.DB.prepare(
      "SELECT send_state, report_text FROM telegram_status_replies WHERE update_id = '67'",
    ).first<{ send_state: string; report_text: string }>()).toMatchObject({
      send_state: "held",
      report_text: expect.stringContaining("Held posts: 1"),
    });
    expect(await job()).toMatchObject({ state: "needs_review", review_status: "open" });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM post_deliveries").first()).toMatchObject({ count: 0 });
  });

  it("accepts an owner correction once and atomically creates both frozen delivery rows", async () => {
    await addHeldJob();

    const response = await postUpdate(ownerUpdate(44, "A factual corrected headline"));

    expect(response.status).toBe(200);
    expect(await job()).toMatchObject({
      state: "ready",
      review_status: "released",
      accepted_headline: "A factual corrected headline",
      review_version: 1,
    });
    expect(await inbox()).toMatchObject({
      status: "ready",
      normalized_message: `A factual corrected headline\n${PERMALINK}`,
    });
    expect(await env.DB.prepare(
      "SELECT destination, status, payload FROM post_deliveries ORDER BY destination"
    ).all()).toMatchObject({
      results: [
        { destination: "discord", status: "pending", payload: `A factual corrected headline\n${PERMALINK}` },
        { destination: "telegram", status: "pending", payload: `A factual corrected headline\n${PERMALINK}` },
      ],
    });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM telegram_webhook_updates").first()).toMatchObject({ count: 1 });
  });

  it("mounts the authenticated Telegram webhook at the Worker route", async () => {
    await addHeldJob();
    const queue = { send: vi.fn(async () => undefined) };
    const route = worker as unknown as {
      fetch: (request: Request, environment: unknown) => Promise<Response>;
    };
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await route.fetch(
      new Request("https://worker.test/webhooks/telegram", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": WEBHOOK_SECRET },
        body: JSON.stringify(ownerUpdate(440, "A factual corrected headline")),
      }),
      reviewEnv(queue),
    );

    expect(response.status).toBe(200);
    expect(await job()).toMatchObject({ state: "ready", review_status: "released" });
    expect(queue.send).toHaveBeenCalledWith({ pageId: PAGE_ID, postId: "review_target" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rolls back update dedup when an atomic release batch fails, then accepts the same update ID", async () => {
    await addHeldJob();
    await env.DB.prepare(
      `CREATE TRIGGER fail_manual_headline_delivery BEFORE INSERT ON post_deliveries
       WHEN NEW.destination = 'telegram'
       BEGIN SELECT RAISE(ABORT, 'test trigger'); END`,
    ).run();

    const failed = await postUpdate(ownerUpdate(441, "A factual corrected headline"));

    expect(failed.status).toBe(503);
    expect(await job()).toMatchObject({ state: "needs_review", review_status: "open", accepted_headline: null });
    expect(await inbox()).toMatchObject({ status: "held", normalized_message: null });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM telegram_webhook_updates").first()).toMatchObject({ count: 0 });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM post_deliveries").first()).toMatchObject({ count: 0 });

    await env.DB.prepare("DROP TRIGGER fail_manual_headline_delivery").run();
    const replayed = await postUpdate(ownerUpdate(441, "A factual corrected headline"));

    expect(replayed.status).toBe(200);
    expect(await job()).toMatchObject({ state: "ready", review_status: "released", accepted_headline: "A factual corrected headline" });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM telegram_webhook_updates").first()).toMatchObject({ count: 1 });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM post_deliveries").first()).toMatchObject({ count: 2 });
  });

  it("rejects bad credentials and non-owner or non-private replies without releasing the job", async () => {
    await addHeldJob();

    expect((await postUpdate(ownerUpdate(45, "A headline"), { secret: "wrong" })).status).toBe(401);
    await postUpdate(ownerUpdate(46, "A headline", { from: { id: 123 } }));
    await postUpdate(ownerUpdate(47, "A headline", { chat: { id: 123, type: "private" } }));
    await postUpdate(ownerUpdate(48, "A headline", { chat: { id: -100, type: "supergroup" } }));

    expect(await job()).toMatchObject({ state: "needs_review", accepted_headline: null });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM post_deliveries").first()).toMatchObject({ count: 0 });
  });

  it("ignores old alert replies and deduplicates repeated update IDs", async () => {
    await addHeldJob();
    await env.DB.prepare("UPDATE telegram_review_alerts SET status = 'closed' WHERE page_id = ? AND post_id = ?")
      .bind(PAGE_ID, "review_target").run();

    await postUpdate(ownerUpdate(48, "A factual headline"));
    await postUpdate(ownerUpdate(48, "Another factual headline"));

    expect(await job()).toMatchObject({ state: "needs_review", accepted_headline: null });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM telegram_webhook_updates").first()).toMatchObject({ count: 1 });
  });

  it("returns fixed errors for malformed and oversized webhook bodies", async () => {
    const malformed = await handleTelegramReviewWebhook(
      new Request("https://worker.test/webhooks/telegram", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": WEBHOOK_SECRET },
        body: "not json",
      }),
      reviewEnv() as never,
    );
    const oversized = await handleTelegramReviewWebhook(
      new Request("https://worker.test/webhooks/telegram", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": WEBHOOK_SECRET },
        body: "x".repeat(64 * 1024 + 1),
      }),
      reviewEnv() as never,
    );

    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ ok: false });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ ok: false });
  });

  it("skips only the selected held job while delivery is disabled", async () => {
    await addHeldJob();
    await addHeldJob("other_held_job");

    await postUpdate(ownerUpdate(49, "/skip"));

    expect(await job()).toMatchObject({ state: "held", review_status: "skipped" });
    expect(await inbox()).toMatchObject({ status: "ignored", hold_reason: "ai_review_skipped" });
    expect(await job("other_held_job")).toMatchObject({ state: "needs_review", review_status: "open" });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM post_deliveries").first()).toMatchObject({ count: 0 });
  });

  it("retries the failed image phase from saved inputs and advances the review version once", async () => {
    await addHeldJob();
    await env.DB.prepare(
      `UPDATE post_headline_jobs SET frozen_image_uri = 'https://scontent.fcdn.net/image.jpg',
         frozen_image_state = 'available', processing_phase = 'image_started', safe_reason = 'gemini_api_quota',
         result_status = NULL, caption_request_count = 1, image_request_count = 1,
         caption_prompt_tokens = 20 WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").run();
    const queue = { send: vi.fn(async () => undefined) };

    await postUpdate(ownerUpdate(50, "/retry"), { queue });

    expect(await job()).toMatchObject({ state: "pending", review_status: "open", review_version: 2, attempt_version: 2 });
    const saved = await env.DB.prepare(
      `SELECT processing_phase, frozen_caption, frozen_image_uri, frozen_permalink,
         caption_request_count, image_request_count, caption_prompt_tokens
       FROM post_headline_jobs WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").first<Record<string, unknown>>();
    expect(saved).toMatchObject({
      processing_phase: "image_pending",
      frozen_caption: "Frozen source caption",
      frozen_image_uri: "https://scontent.fcdn.net/image.jpg",
      frozen_permalink: PERMALINK,
      caption_request_count: 1,
      image_request_count: 0,
      caption_prompt_tokens: 20,
    });
    expect(queue.send).toHaveBeenCalledWith({ pageId: PAGE_ID, postId: "review_target", aiRetryVersion: 2 });
    expect(await env.DB.prepare("SELECT status FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?")
      .bind(PAGE_ID, "review_target").first()).toMatchObject({ status: "closed" });
  });

  it("defers a deliberate retry until the shared Gemini quota cooldown ends", async () => {
    await addHeldJob();
    await postUpdate(ownerUpdate(51, "/retry"));
    expect(await retryDelayForAIJob(reviewEnv() as never, PAGE_ID, "review_target", 2)).toBe(0);
    expect(await retryDelayForAIJob(reviewEnv() as never, PAGE_ID, "review_target", 1)).toBeNull();
    const until = new Date(Date.now() + 5 * 60_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO ai_generation_cooldowns (cooldown_key, until_epoch_ms, reason_code, updated_at)
       VALUES ('gemini', ?, 'gemini_api_quota', ?)`,
    ).bind(Date.parse(until), new Date().toISOString()).run();

    const delay = await retryDelayForAIJob(reviewEnv() as never, PAGE_ID, "review_target", 2);

    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(300);
    expect(await job()).toMatchObject({ state: "pending", attempt_version: 2 });
  });

  it("ignores old unversioned and stale-version hints while a manual retry waits on quota", async () => {
    await addHeldJob();
    await postUpdate(ownerUpdate(52, "/retry"));
    await env.DB.prepare("DELETE FROM ai_generation_cooldowns").run();
    await env.DB.prepare(
      `INSERT INTO ai_generation_cooldowns (cooldown_key, until_epoch_ms, reason_code, updated_at)
       VALUES ('gemini', ?, 'gemini_api_quota', ?)`,
    ).bind(Date.now() + 60_000, new Date().toISOString()).run();
    const messages = [
      { body: { pageId: PAGE_ID, postId: "review_target" }, ack: vi.fn(), retry: vi.fn() },
      { body: { pageId: PAGE_ID, postId: "review_target", aiRetryVersion: 1 }, ack: vi.fn(), retry: vi.fn() },
      { body: { pageId: PAGE_ID, postId: "review_target", aiRetryVersion: 2 }, ack: vi.fn(), retry: vi.fn() },
    ];
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const workerEnv = {
      ...reviewEnv(),
      AI_HEADLINES_ENABLED: "true",
      GEMINI_FREE_TIER_VERIFIED: "true",
      GEMINI_API_KEY: "test-key-only",
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "test",
      TEST_POST_IDS: "review_target",
      META_PAGE_ACCESS_TOKEN: "test-meta-token-only",
    };

    await processQueueBatch({ messages } as never, workerEnv as never);

    expect(messages[0].ack).toHaveBeenCalledOnce();
    expect(messages[0].retry).not.toHaveBeenCalled();
    expect(messages[1].ack).toHaveBeenCalledOnce();
    expect(messages[1].retry).not.toHaveBeenCalled();
    expect(messages[2].retry).toHaveBeenCalledWith({ delaySeconds: expect.any(Number) });
    expect(messages[2].ack).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await job()).toMatchObject({ state: "pending", attempt_version: 2, review_version: 2 });

    await env.DB.prepare("UPDATE ai_generation_cooldowns SET until_epoch_ms = ? WHERE cooldown_key = 'gemini'")
      .bind(Date.now() - 1).run();
    const headline = "Community members share a public update";
    const dueFetch = vi.fn(async () => Response.json({
      candidates: [{
        finishReason: "STOP",
        content: { parts: [{ text: JSON.stringify({ status: "ready", headline }) }] },
      }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, thoughtsTokenCount: 2 },
    }));
    vi.stubGlobal("fetch", dueFetch);
    const dueHint = { body: { pageId: PAGE_ID, postId: "review_target", aiRetryVersion: 2 }, ack: vi.fn(), retry: vi.fn() };

    await processQueueBatch({ messages: [dueHint] } as never, {
      ...workerEnv,
      AI_HEADLINES_ENABLED: "true",
      GEMINI_FREE_TIER_VERIFIED: "true",
      GEMINI_API_KEY: "test-key-only",
      DELIVERY_ENABLED: "true",
      DELIVERY_MODE: "test",
      TEST_POST_IDS: "review_target",
      TELEGRAM_BOT_TOKEN: undefined,
      TELEGRAM_CHAT_ID: undefined,
    } as never);

    expect(dueFetch).toHaveBeenCalledOnce();
    expect(dueHint.ack).toHaveBeenCalledOnce();
    expect(dueHint.retry).not.toHaveBeenCalled();
    expect(await job()).toMatchObject({
      state: "ready", accepted_headline: headline, attempt_version: 2, review_version: 2,
    });
  });

  it("keeps review alerts outside content delivery and records confirmed Telegram rate limits", async () => {
    await addHeldJob();
    await env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'pending', attempt_count = 0, message_id = NULL
       WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").run();
    const queue = { send: vi.fn(async () => undefined) };
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 25 * 60 * 60 } }),
      { status: 429, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);

    await sendTelegramReviewAlert(reviewEnv(queue, {
      DELIVERY_ENABLED: "true",
      TEST_POST_IDS: "review_target",
      TELEGRAM_BOT_TOKEN: "123456:test-only-token-abcdefghijkl",
    }) as never, PAGE_ID, "review_target", 1);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare(
      `SELECT status, attempt_count, next_attempt_at_ms, last_error_code
       FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").first()).toMatchObject({
      status: "pending",
      attempt_count: 1,
      last_error_code: "telegram_review_rate_limited",
    });
    expect(queue.send).toHaveBeenCalledWith(
      { kind: "ai-review-alert", pageId: PAGE_ID, postId: "review_target", reviewVersion: 1 },
      { delaySeconds: 86_400 },
    );
    const deadline = await env.DB.prepare(
      "SELECT next_attempt_at_ms FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?",
    ).bind(PAGE_ID, "review_target").first<{ next_attempt_at_ms: number }>();
    expect((deadline?.next_attempt_at_ms ?? 0) - Date.now()).toBeGreaterThan(24 * 60 * 60 * 1000);
    expect(await env.DB.prepare("SELECT count(*) AS count FROM post_deliveries").first()).toMatchObject({ count: 0 });
  });

  it("never sends a review alert while delivery is hard-disabled", async () => {
    await addHeldJob();
    await env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'pending', attempt_count = 0, message_id = NULL
       WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").run();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await sendTelegramReviewAlert(reviewEnv() as never, PAGE_ID, "review_target", 1);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT status, attempt_count FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?")
      .bind(PAGE_ID, "review_target").first()).toMatchObject({ status: "pending", attempt_count: 0 });
  });

  it.each([
    { DELIVERY_ENABLED: "true", DELIVERY_MODE: "test", TEST_POST_IDS: "other_post" },
    { DELIVERY_ENABLED: "true", DELIVERY_MODE: "live", ACTIVATION_CUTOFF_UTC: "invalid" },
  ])("keeps review sends behind the existing allowlist/cutoff gates: %o", async (gates) => {
    await addHeldJob();
    await env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'pending', attempt_count = 0, message_id = NULL
       WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").run();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await sendTelegramReviewAlert(reviewEnv(undefined, {
      ...gates,
      TELEGRAM_BOT_TOKEN: "123456:test-only-token-abcdefghijkl",
    }) as never, PAGE_ID, "review_target", 1);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT status, attempt_count FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?")
      .bind(PAGE_ID, "review_target").first()).toMatchObject({ status: "pending", attempt_count: 0 });
  });

  it("sends a clearly private alert and stores its reply-mapping message ID separately", async () => {
    await addHeldJob();
    await env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'pending', attempt_count = 0, message_id = NULL
       WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").run();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const alert = JSON.parse(String(init?.body)) as { text: string; chat_id: string };
      expect(alert.chat_id).toBe(CHAT_ID);
      expect(alert.text).toContain("PRIVATE AI HEADLINE REVIEW");
      expect(alert.text).toContain(PERMALINK);
      expect(alert.text).toContain("Reply /skip");
      return new Response(JSON.stringify({
        ok: true,
        result: { message_id: 9001, chat: { id: Number(CHAT_ID), type: "private" } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await sendTelegramReviewAlert(reviewEnv(undefined, {
      DELIVERY_ENABLED: "true",
      TEST_POST_IDS: "review_target",
      TELEGRAM_BOT_TOKEN: "123456:test-only-token-abcdefghijkl",
    }) as never, PAGE_ID, "review_target", 1);

    expect(await env.DB.prepare(
      "SELECT status, message_id, attempt_count FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?",
    ).bind(PAGE_ID, "review_target").first()).toMatchObject({ status: "sent", message_id: "9001", attempt_count: 1 });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM post_deliveries").first()).toMatchObject({ count: 0 });
  });

  it("never resends a review alert after an uncertain Telegram outcome", async () => {
    await addHeldJob();
    await env.DB.prepare(
      `UPDATE telegram_review_alerts SET status = 'pending', attempt_count = 0, message_id = NULL
       WHERE page_id = ? AND post_id = ?`,
    ).bind(PAGE_ID, "review_target").run();
    const fetchMock = vi.fn(async () => { throw new Error("connection closed after send"); });
    vi.stubGlobal("fetch", fetchMock);
    const configured = reviewEnv(undefined, {
      DELIVERY_ENABLED: "true",
      TEST_POST_IDS: "review_target",
      TELEGRAM_BOT_TOKEN: "123456:test-only-token-abcdefghijkl",
    }) as never;

    await sendTelegramReviewAlert(configured, PAGE_ID, "review_target", 1);
    await sendTelegramReviewAlert(configured, PAGE_ID, "review_target", 1);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await env.DB.prepare(
      "SELECT status, attempt_count, last_error_code FROM telegram_review_alerts WHERE page_id = ? AND post_id = ?",
    ).bind(PAGE_ID, "review_target").first()).toMatchObject({
      status: "held",
      attempt_count: 1,
      last_error_code: "telegram_review_send_uncertain",
    });
  });
});
