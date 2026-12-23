import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type WorkerEnv } from "../src/index";

const PAGE_ID = "123456789012345";
const DISCORD_URL = "https://discord.com/api/webhooks/123456789012345678/test-token";
const BOT_TOKEN = "123456:test-token-for-tests-only";
const CHAT_ID = "987654321";
const CUTOFF = "2026-06-01T00:00:00Z";
const QUEUE_NAME = "ddc-facebook-forwarder-processing";

interface TestQueueMessage {
  body: unknown;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
}

const queueWorker = worker as typeof worker & {
  queue?: (
    batch: { queue: string; messages: TestQueueMessage[] },
    env: WorkerEnv,
  ) => Promise<void>;
};

function payload(postId: string): string {
  return `Ready caption\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${postId}`;
}

async function addReadyPost(postId: string) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO post_inbox (
      page_id, post_id, status, received_at, last_received_at, last_webhook_verb,
      last_webhook_item, canonical_created_time, canonical_from_id, canonical_is_published,
      canonical_type, canonical_permalink, normalized_message, created_at, updated_at
    ) VALUES (?, ?, 'ready', ?, ?, 'add', 'post', ?, ?, 1, 'text', ?, ?, ?, ?)`,
  )
    .bind(
      PAGE_ID,
      postId,
      now,
      now,
      "2026-06-01T00:00:00Z",
      PAGE_ID,
      `https://www.facebook.com/DavaoDeFiCommunity/posts/${postId}`,
      payload(postId),
      now,
      now,
    )
    .run();
}

function queueMessage(postId: string): TestQueueMessage {
  return { body: { pageId: PAGE_ID, postId }, ack: vi.fn(), retry: vi.fn() };
}

function deliveryEnv(postId: string, overrides: Record<string, unknown> = {}) {
  return {
    ...env,
    FACEBOOK_PAGE_ID: PAGE_ID,
    DELIVERY_ENABLED: "true",
    DELIVERY_MODE: "test",
    TEST_POST_IDS: postId,
    ACTIVATION_CUTOFF_UTC: CUTOFF,
    DISCORD_WEBHOOK_URL: DISCORD_URL,
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_CHAT_ID: CHAT_ID,
    ...overrides,
  } as unknown as WorkerEnv;
}

async function runQueue(message: TestQueueMessage, processingEnv?: WorkerEnv) {
  if (!queueWorker.queue) throw new Error("Worker queue handler is not implemented");
  await queueWorker.queue(
    { queue: QUEUE_NAME, messages: [message] },
    processingEnv ?? deliveryEnv(String((message.body as { postId: string }).postId)),
  );
}

async function getDelivery(postId: string, destination: "discord" | "telegram") {
  return env.DB.prepare(
    `SELECT status, payload, attempt_count, next_attempt_at, claim_token, message_id, last_error_code
     FROM post_deliveries WHERE page_id = ? AND post_id = ? AND destination = ?`,
  )
    .bind(PAGE_ID, postId, destination)
    .first<Record<string, unknown>>();
}

function discordAccepted() {
  return new Response(JSON.stringify({ id: "987654321098765432" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function telegramAccepted(
  chatId = Number(CHAT_ID),
  messageId = 1234,
  chatType: string | undefined = "private",
) {
  return new Response(
    JSON.stringify({
      ok: true,
      result: {
        message_id: messageId,
        chat: { id: chatId, ...(chatType === undefined ? {} : { type: chatType }) },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function telegramResponse(response: () => Response) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "api.telegram.org") return response();
    if (url.hostname === "discord.com") return discordAccepted();
    throw new Error("Unexpected test destination");
  });
}

describe("Telegram destination delivery", () => {
  beforeEach(async () => {
    await env.DB.prepare("DROP TRIGGER IF EXISTS fail_telegram_delivery_confirmation").run();
    await env.DB.prepare("DELETE FROM telegram_webhook_updates").run();
    await env.DB.prepare("DELETE FROM telegram_review_alerts").run();
    await env.DB.prepare("DELETE FROM ai_generation_cooldowns").run();
    await env.DB.prepare("DELETE FROM post_deliveries").run();
    await env.DB.prepare("DELETE FROM post_headline_jobs").run();
    await env.DB.prepare("DELETE FROM post_inbox").run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends the frozen headline and Facebook link as plain text and confirms the private chat message", async () => {
    const postId = "telegram_ready_path";
    await addReadyPost(postId);
    const fetchMock = telegramResponse(() => telegramAccepted());
    vi.stubGlobal("fetch", fetchMock);

    const message = queueMessage(postId);
    await runQueue(message);

    const telegramCall = fetchMock.mock.calls.find(([input]) => new URL(String(input)).hostname === "api.telegram.org");
    expect(telegramCall).toBeDefined();
    const [requestUrl, requestInit] = telegramCall!;
    expect(new URL(String(requestUrl)).pathname).toMatch(/\/sendMessage$/);
    expect(requestInit).toMatchObject({ method: "POST", redirect: "manual" });
    expect(JSON.parse(String(requestInit?.body))).toEqual({ chat_id: Number(CHAT_ID), text: payload(postId) });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await getDelivery(postId, "telegram")).toMatchObject({
      status: "sent",
      attempt_count: 1,
      message_id: "1234",
      payload: payload(postId),
    });
  });

  it("accepts the matching positive chat ID when Telegram omits chat.type", async () => {
    const postId = "telegram_private_type_optional";
    await addReadyPost(postId);
    vi.stubGlobal("fetch", telegramResponse(() => telegramAccepted(Number(CHAT_ID), 12, undefined)));

    await runQueue(queueMessage(postId));

    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "sent", message_id: "12" });
  });

  it.each([
    ["missing token", { TELEGRAM_BOT_TOKEN: undefined }],
    ["malformed token", { TELEGRAM_BOT_TOKEN: "not-a-bot-token" }],
    ["missing chat ID", { TELEGRAM_CHAT_ID: undefined }],
    ["nonpositive chat ID", { TELEGRAM_CHAT_ID: "0" }],
    ["noninteger chat ID", { TELEGRAM_CHAT_ID: "123abc" }],
    ["unsafe chat ID", { TELEGRAM_CHAT_ID: "9007199254740992" }],
  ])("skips Telegram without creating an attempt for %s configuration", async (_label, overrides) => {
    const postId = `telegram_invalid_${String(_label).replace(/\W+/g, "_")}`;
    await addReadyPost(postId);
    const fetchMock = telegramResponse(() => telegramAccepted());
    vi.stubGlobal("fetch", fetchMock);

    await runQueue(queueMessage(postId), deliveryEnv(postId, overrides));

    expect(fetchMock.mock.calls.filter(([input]) => new URL(String(input)).hostname === "api.telegram.org")).toHaveLength(0);
    expect(await getDelivery(postId, "telegram")).toBeNull();
    expect(await getDelivery(postId, "discord")).toMatchObject({ status: "sent", attempt_count: 1 });
  });

  it.each([
    ["message ID missing", { ok: true, result: { chat: { id: Number(CHAT_ID), type: "private" } } }],
    ["message ID invalid", { ok: true, result: { message_id: "12", chat: { id: Number(CHAT_ID), type: "private" } } }],
    ["chat ID mismatched", { ok: true, result: { message_id: 12, chat: { id: 12, type: "private" } } }],
    ["nonprivate chat", { ok: true, result: { message_id: 12, chat: { id: Number(CHAT_ID), type: "group" } } }],
    ["success envelope malformed", { ok: "true", result: {} }],
  ])("holds an accepted response with %s without resending", async (_label, responseBody) => {
    const postId = `telegram_malformed_${String(_label).replace(/\W+/g, "_")}`;
    await addReadyPost(postId);
    const fetchMock = telegramResponse(
      () => new Response(JSON.stringify(responseBody), { status: 200, headers: { "content-type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = queueMessage(postId);
    await runQueue(first);
    const duplicate = queueMessage(postId);
    await runQueue(duplicate);

    expect(fetchMock.mock.calls.filter(([input]) => new URL(String(input)).hostname === "api.telegram.org")).toHaveLength(1);
    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "held", attempt_count: 1 });
    expect(first.ack).toHaveBeenCalledOnce();
    expect(duplicate.ack).toHaveBeenCalledOnce();
  });

  it.each([
    ["redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.invalid/" } })],
    ["server error", () => new Response("provider detail", { status: 503 })],
    ["invalid success JSON", () => new Response("not-json", { status: 200 })],
    ["network failure", () => Promise.reject(new Error("injected network failure"))],
  ])("holds a Telegram %s without automatic resend", async (_label, responseFactory) => {
    const postId = `telegram_uncertain_${String(_label).replace(/\W+/g, "_")}`;
    await addReadyPost(postId);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input)).hostname === "api.telegram.org") return responseFactory();
      return discordAccepted();
    });
    vi.stubGlobal("fetch", fetchMock);

    await runQueue(queueMessage(postId));
    await runQueue(queueMessage(postId));

    expect(fetchMock.mock.calls.filter(([input]) => new URL(String(input)).hostname === "api.telegram.org")).toHaveLength(1);
    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "held", attempt_count: 1 });
  });

  it.each([400, 401, 403, 404])("blocks a definite Telegram HTTP %i response", async (status) => {
    const postId = `telegram_blocked_${status}`;
    await addReadyPost(postId);
    const fetchMock = telegramResponse(() => new Response("untrusted provider body", { status }));
    vi.stubGlobal("fetch", fetchMock);

    await runQueue(queueMessage(postId));

    expect(await getDelivery(postId, "telegram")).toMatchObject({
      status: "blocked",
      attempt_count: 1,
      last_error_code: `telegram_http_${status}`,
    });
    expect(String((await getDelivery(postId, "telegram"))?.last_error_code)).not.toContain("untrusted");
  });

  it.each([
    [401, "blocked", "telegram_api_401"],
    [500, "held", "telegram_api_uncertain"],
  ] as const)("classifies an API error envelope with code %i as %s", async (errorCode, status, errorMarker) => {
    const postId = `telegram_api_error_${errorCode}`;
    await addReadyPost(postId);
    const fetchMock = telegramResponse(
      () => new Response(JSON.stringify({ ok: false, error_code: errorCode, description: "private provider detail" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await runQueue(queueMessage(postId));

    expect(await getDelivery(postId, "telegram")).toMatchObject({
      status,
      attempt_count: 1,
      last_error_code: errorMarker,
    });
  });

  it("schedules a Telegram 429 using its long retry_after and does not resend confirmed Discord", async () => {
    const postId = "telegram_rate_limit";
    await addReadyPost(postId);
    const startedAt = Date.now();
    let telegramCalls = 0;
    let discordCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input)).hostname === "api.telegram.org") {
        telegramCalls += 1;
        if (telegramCalls === 1) {
          return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 25 * 60 * 60 } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return telegramAccepted();
      }
      discordCalls += 1;
      return discordAccepted();
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = queueMessage(postId);
    await runQueue(first);
    const telegramRow = await getDelivery(postId, "telegram");
    expect(telegramRow).toMatchObject({ status: "pending", attempt_count: 1, last_error_code: "telegram_rate_limited" });
    expect(Date.parse(String(telegramRow?.next_attempt_at))).toBeGreaterThanOrEqual(startedAt + 25 * 60 * 60 * 1000 - 1_000);
    expect(first.retry).toHaveBeenCalledOnce();
    expect(first.retry.mock.calls[0]![0].delaySeconds).toBe(86_400);
    expect(await getDelivery(postId, "discord")).toMatchObject({ status: "sent", attempt_count: 1 });

    await env.DB.prepare(
      "UPDATE post_deliveries SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE page_id = ? AND post_id = ? AND destination = 'telegram'",
    )
      .bind(PAGE_ID, postId)
      .run();
    const second = queueMessage(postId);
    await runQueue(second);

    expect(telegramCalls).toBe(2);
    expect(discordCalls).toBe(1);
    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "sent", attempt_count: 2, message_id: "1234" });
    expect(second.ack).toHaveBeenCalledOnce();
  });

  it("delivers Telegram even when Discord is blocked", async () => {
    const postId = "telegram_partial_discord_blocked";
    await addReadyPost(postId);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input)).hostname === "api.telegram.org") return telegramAccepted();
      return new Response("untrusted provider body", { status: 400 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const message = queueMessage(postId);
    await runQueue(message);

    expect(await getDelivery(postId, "discord")).toMatchObject({ status: "blocked", attempt_count: 1 });
    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "sent", attempt_count: 1, message_id: "1234" });
    expect(message.ack).toHaveBeenCalledOnce();
  });

  it("preserves Discord success when Telegram needs a later retry", async () => {
    const postId = "telegram_partial_telegram_retry";
    await addReadyPost(postId);
    let telegramCalls = 0;
    let discordCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input)).hostname === "api.telegram.org") {
        telegramCalls += 1;
        return telegramCalls === 1
          ? new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 120 } }), { status: 429 })
          : telegramAccepted();
      }
      discordCalls += 1;
      return discordAccepted();
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = queueMessage(postId);
    await runQueue(first);
    expect(await getDelivery(postId, "discord")).toMatchObject({ status: "sent", attempt_count: 1 });
    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "pending", attempt_count: 1 });
    expect(first.retry).toHaveBeenCalledOnce();

    await env.DB.prepare(
      "UPDATE post_deliveries SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE page_id = ? AND post_id = ? AND destination = 'telegram'",
    )
      .bind(PAGE_ID, postId)
      .run();
    const second = queueMessage(postId);
    await runQueue(second);

    expect(discordCalls).toBe(1);
    expect(telegramCalls).toBe(2);
    expect(await getDelivery(postId, "discord")).toMatchObject({ status: "sent", attempt_count: 1 });
    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "sent", attempt_count: 2 });
  });

  it("claims both destination rows once under concurrent duplicate hints", async () => {
    const postId = "telegram_concurrent";
    await addReadyPost(postId);
    const fetchMock = telegramResponse(() => telegramAccepted());
    vi.stubGlobal("fetch", fetchMock);
    const first = queueMessage(postId);
    const second = queueMessage(postId);

    await Promise.all([runQueue(first), runQueue(second)]);

    expect(fetchMock.mock.calls.filter(([input]) => new URL(String(input)).hostname === "api.telegram.org")).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([input]) => new URL(String(input)).hostname === "discord.com")).toHaveLength(1);
    expect(await getDelivery(postId, "discord")).toMatchObject({ status: "sent", attempt_count: 1 });
    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "sent", attempt_count: 1 });
  });

  it("does not resend after Telegram accepted but D1 could not confirm its message ID", async () => {
    const postId = "telegram_confirmation_uncertain";
    await addReadyPost(postId);
    await env.DB.prepare(
      `CREATE TRIGGER fail_telegram_delivery_confirmation
       BEFORE UPDATE ON post_deliveries
       WHEN NEW.status = 'sent' AND NEW.destination = 'telegram'
       BEGIN SELECT RAISE(ABORT, 'injected Telegram confirmation failure'); END`,
    ).run();
    const fetchMock = telegramResponse(() => telegramAccepted());
    vi.stubGlobal("fetch", fetchMock);

    const first = queueMessage(postId);
    await runQueue(first);
    expect(first.retry).toHaveBeenCalledOnce();
    expect(await getDelivery(postId, "telegram")).toMatchObject({
      status: "held",
      attempt_count: 1,
      last_error_code: "telegram_confirmation_uncertain",
    });

    await env.DB.prepare("DROP TRIGGER fail_telegram_delivery_confirmation").run();
    await runQueue(queueMessage(postId));
    expect(fetchMock.mock.calls.filter(([input]) => new URL(String(input)).hostname === "api.telegram.org")).toHaveLength(1);
    expect(await getDelivery(postId, "telegram")).toMatchObject({ status: "held", attempt_count: 1 });
  });
});
