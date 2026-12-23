import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type WorkerEnv } from "../src/index";

const PAGE_ID = "123456789012345";
const WEBHOOK_URL = "https://discord.com/api/webhooks/123456789012345678/test-token";
const QUEUE_NAME = "ddc-facebook-forwarder-processing";
const CUTOFF = "2026-06-01T00:00:00Z";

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

async function addPost(
  postId: string,
  status: "pending" | "ready" = "ready",
  createdTime = "2026-06-01T00:00:00Z",
  payload = `Ready caption\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${postId}`,
) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO post_inbox (
      page_id, post_id, status, received_at, last_received_at, last_webhook_verb,
      last_webhook_item, canonical_created_time, canonical_from_id, canonical_is_published,
      canonical_type, canonical_permalink, normalized_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'add', 'post', ?, ?, 1, 'text', ?, ?, ?, ?)`,
  )
    .bind(
      PAGE_ID,
      postId,
      status,
      now,
      now,
      createdTime,
      PAGE_ID,
      `https://www.facebook.com/DavaoDeFiCommunity/posts/${postId}`,
      status === "ready" ? payload : null,
      now,
      now,
    )
    .run();
}

async function seedDelivery(
  postId: string,
  options: {
    status?: string;
    attempts?: number;
    nextAttemptAt?: string | null;
    claimToken?: string | null;
  } = {},
) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO post_deliveries (
      page_id, post_id, destination, status, payload, attempt_count, next_attempt_at,
      claim_token, created_at, updated_at
    ) VALUES (?, ?, 'discord', ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      PAGE_ID,
      postId,
      options.status ?? "pending",
      `Seeded caption\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${postId}`,
      options.attempts ?? 0,
      options.nextAttemptAt ?? null,
      options.claimToken ?? null,
      now,
      now,
    )
    .run();
}

async function getDelivery(postId: string) {
  return env.DB.prepare(
    `SELECT status, payload, attempt_count, next_attempt_at, claim_token, message_id, last_error_code
     FROM post_deliveries WHERE page_id = ? AND post_id = ? AND destination = 'discord'`,
  )
    .bind(PAGE_ID, postId)
    .first<Record<string, unknown>>();
}

function queueMessage(postId: string): TestQueueMessage {
  return { body: { pageId: PAGE_ID, postId }, ack: vi.fn(), retry: vi.fn() };
}

function deliveryEnv(postId: string, overrides: Record<string, unknown> = {}) {
  return {
    ...env,
    FACEBOOK_PAGE_ID: PAGE_ID,
    DELIVERY_ENABLED: "true",
    TEST_POST_IDS: postId,
    DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    ACTIVATION_CUTOFF_UTC: CUTOFF,
    ...overrides,
  } as unknown as WorkerEnv;
}

async function runQueue(message: TestQueueMessage, processingEnv = deliveryEnv(String((message.body as { postId: string }).postId))) {
  if (!queueWorker.queue) throw new Error("Worker queue handler is not implemented");
  await queueWorker.queue({ queue: QUEUE_NAME, messages: [message] }, processingEnv);
}

function confirmedResponse(messageId = "987654321098765432") {
  return new Response(JSON.stringify({ id: messageId }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function graphPost(postId: string) {
  return {
    id: postId,
    message: "A public update",
    permalink_url: `https://www.facebook.com/DavaoDeFiCommunity/posts/${postId}`,
    from: { id: PAGE_ID },
    is_published: true,
    created_time: "2026-06-01T00:00:00Z",
    status_type: "wall_post",
    attachments: { data: [] },
  };
}

describe("Discord destination delivery", () => {
  beforeEach(async () => {
    await env.DB.prepare("DROP TRIGGER IF EXISTS fail_discord_delivery_confirmation").run();
    await env.DB.prepare("DELETE FROM telegram_webhook_updates").run();
    await env.DB.prepare("DELETE FROM telegram_review_alerts").run();
    await env.DB.prepare("DELETE FROM ai_generation_cooldowns").run();
    await env.DB.prepare("DELETE FROM post_deliveries").run();
    await env.DB.prepare("DELETE FROM post_headline_jobs").run();
    await env.DB.prepare("DELETE FROM post_inbox").run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends a ready post once with wait=true and all mentions disabled", async () => {
    const postId = "delivery_ready_path";
    await addPost(postId);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => confirmedResponse());
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(message, deliveryEnv(postId, { DELIVERY_MODE: undefined }));

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    const [requestUrl, requestInit] = fetchMock.mock.calls[0]!;
    expect(new URL(String(requestUrl)).searchParams.get("wait")).toBe("true");
    expect(requestInit).toMatchObject({ method: "POST", redirect: "manual" });
    expect(JSON.parse(String(requestInit?.body))).toEqual({
      content: `Ready caption\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${postId}`,
      allowed_mentions: { parse: [] },
    });
    expect(await getDelivery(postId)).toMatchObject({
      status: "sent",
      attempt_count: 1,
      message_id: "987654321098765432",
    });
  });

  it("atomically sends only once under concurrent duplicate hints", async () => {
    const postId = "delivery_concurrent";
    await addPost(postId);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => confirmedResponse());
    vi.stubGlobal("fetch", fetchMock);
    const first = queueMessage(postId);
    const second = queueMessage(postId);

    await Promise.all([runQueue(first), runQueue(second)]);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(first.ack).toHaveBeenCalledOnce();
    expect(second.ack).toHaveBeenCalledOnce();
    expect(await getDelivery(postId)).toMatchObject({ status: "sent", attempt_count: 1 });
  });

  it("does not send when the hard switch is off even if a test ID is allowlisted", async () => {
    const postId = "delivery_hard_off";
    await addPost(postId);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(message, deliveryEnv(postId, { DELIVERY_ENABLED: "false", DELIVERY_MODE: "test" }));

    expect(message.ack).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getDelivery(postId)).toBeNull();
  });

  it("requires an exact test post ID and skips a missing allowlist without burning an attempt", async () => {
    const postId = "delivery_allowlist_exact";
    await addPost(postId);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(message, deliveryEnv(postId, { TEST_POST_IDS: `${postId}_suffix` }));

    expect(message.ack).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getDelivery(postId)).toBeNull();

    const missingListMessage = queueMessage(postId);
    await runQueue(missingListMessage, deliveryEnv(postId, { TEST_POST_IDS: undefined }));
    expect(missingListMessage.ack).toHaveBeenCalledOnce();
    expect(await getDelivery(postId)).toBeNull();

    const invalidModeMessage = queueMessage(postId);
    await runQueue(invalidModeMessage, deliveryEnv(postId, { DELIVERY_MODE: "staging" }));
    expect(invalidModeMessage.ack).toHaveBeenCalledOnce();
    expect(await getDelivery(postId)).toBeNull();
  });

  it("rechecks the live cutoff for an already-ready post and records it skipped without an attempt", async () => {
    const postId = "delivery_live_cutoff";
    await addPost(postId, "ready", "2026-06-01T00:00:00Z");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(
      message,
      deliveryEnv(postId, { DELIVERY_MODE: "live", ACTIVATION_CUTOFF_UTC: "2026-07-01T00:00:00Z" }),
    );

    expect(message.ack).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getDelivery(postId)).toMatchObject({ status: "skipped", attempt_count: 0 });
  });

  it("fails closed on missing live cutoff or malformed webhook URL without creating an attempt", async () => {
    const missingCutoffId = "delivery_missing_cutoff";
    await addPost(missingCutoffId);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await runQueue(
      queueMessage(missingCutoffId),
      deliveryEnv(missingCutoffId, { DELIVERY_MODE: "live", ACTIVATION_CUTOFF_UTC: undefined }),
    );
    expect(await getDelivery(missingCutoffId)).toBeNull();

    const invalidCutoffId = "delivery_invalid_cutoff";
    await addPost(invalidCutoffId);
    await runQueue(
      queueMessage(invalidCutoffId),
      deliveryEnv(invalidCutoffId, { DELIVERY_MODE: "live", ACTIVATION_CUTOFF_UTC: "2026-06-01T00:00:00+00:00" }),
    );
    expect(await getDelivery(invalidCutoffId)).toBeNull();

    const invalidWebhookId = "delivery_invalid_webhook";
    await addPost(invalidWebhookId);
    await runQueue(
      queueMessage(invalidWebhookId),
      deliveryEnv(invalidWebhookId, {
        DISCORD_WEBHOOK_URL: "https://discord.com.evil.invalid/api/webhooks/123/secret",
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getDelivery(invalidWebhookId)).toBeNull();
  });

  it("schedules only a definitive 429 using the longer JSON or header deadline", async () => {
    const postId = "delivery_rate_limit";
    await addPost(postId);
    const startedAt = Date.now();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ retry_after: 25 * 60 * 60 }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "1" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(message);

    const row = await getDelivery(postId);
    expect(row).toMatchObject({ status: "pending", attempt_count: 1, last_error_code: "discord_rate_limited" });
    expect(Date.parse(String(row?.next_attempt_at))).toBeGreaterThanOrEqual(startedAt + 25 * 60 * 60 * 1000 - 1_000);
    expect(message.retry).toHaveBeenCalledOnce();
    expect(message.retry.mock.calls[0]![0].delaySeconds).toBe(86_400);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not claim a rate-limited row before its D1 deadline", async () => {
    const postId = "delivery_not_due";
    await addPost(postId);
    const deadline = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    await seedDelivery(postId, { status: "pending", attempts: 1, nextAttemptAt: deadline });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(message);

    expect(message.retry).toHaveBeenCalledOnce();
    expect(message.retry.mock.calls[0]![0].delaySeconds).toBeLessThanOrEqual(86_400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getDelivery(postId)).toMatchObject({ status: "pending", attempt_count: 1, next_attempt_at: deadline });
  });

  it("blocks after the tenth definitive rate-limited attempt", async () => {
    const postId = "delivery_tenth_attempt";
    await addPost(postId);
    await seedDelivery(postId, { attempts: 9 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ retry_after: 1 }), { status: 429 })));
    const message = queueMessage(postId);

    await runQueue(message);

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await getDelivery(postId)).toMatchObject({
      status: "blocked",
      attempt_count: 10,
      next_attempt_at: null,
      last_error_code: "discord_retry_exhausted",
    });
  });

  it.each([400, 401, 403, 404])("blocks a definitive Discord %i response", async (status) => {
    const postId = `delivery_blocked_${status}`;
    await addPost(postId);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("provider detail", { status })));
    const message = queueMessage(postId);

    await runQueue(message);

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await getDelivery(postId)).toMatchObject({ status: "blocked", attempt_count: 1 });
  });

  it.each([
    ["redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.invalid/" } })],
    ["server error", () => new Response("provider detail", { status: 503 })],
    ["invalid success JSON", () => new Response("not-json", { status: 200 })],
    ["missing success message ID", () => new Response("{}", { status: 200 })],
    ["malformed success message ID", () => new Response(JSON.stringify({ id: "not-numeric" }), { status: 200 })],
    ["empty success response", () => new Response(null, { status: 204 })],
  ])("holds %s without automatically resending", async (_label, responseFactory) => {
    const postId = `delivery_uncertain_${String(_label).replace(/\W+/g, "_")}`;
    await addPost(postId);
    const fetchMock = vi.fn(async () => responseFactory());
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(message);
    const duplicate = queueMessage(postId);
    await runQueue(duplicate);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(message.ack).toHaveBeenCalledOnce();
    expect(duplicate.ack).toHaveBeenCalledOnce();
    expect(await getDelivery(postId)).toMatchObject({ status: "held", attempt_count: 1 });
  });

  it("holds a network failure and an unreclaimed stale sending row", async () => {
    const networkFailureId = "delivery_network_failure";
    await addPost(networkFailureId);
    const networkFetch = vi.fn(async () => {
      throw new Error("injected network failure");
    });
    vi.stubGlobal("fetch", networkFetch);
    await runQueue(queueMessage(networkFailureId));
    expect(await getDelivery(networkFailureId)).toMatchObject({ status: "held", attempt_count: 1 });
    await runQueue(queueMessage(networkFailureId));
    expect(networkFetch).toHaveBeenCalledOnce();

    const staleId = "delivery_stale_sending";
    await addPost(staleId);
    await seedDelivery(staleId, { status: "sending", attempts: 1, claimToken: "old-claim" });
    const staleFetch = vi.fn();
    vi.stubGlobal("fetch", staleFetch);
    const staleMessage = queueMessage(staleId);
    await runQueue(staleMessage);
    expect(staleMessage.ack).toHaveBeenCalledOnce();
    expect(staleFetch).not.toHaveBeenCalled();
    expect(await getDelivery(staleId)).toMatchObject({ status: "sending", attempt_count: 1 });
  });

  it("does not resend after Discord accepted but D1 could not confirm the message ID", async () => {
    const postId = "delivery_confirm_failure";
    await addPost(postId);
    await env.DB.prepare(
      `CREATE TRIGGER fail_discord_delivery_confirmation
       BEFORE UPDATE ON post_deliveries
       WHEN NEW.status = 'sent'
       BEGIN SELECT RAISE(ABORT, 'injected delivery confirmation failure'); END`,
    ).run();
    const fetchMock = vi.fn(async () => confirmedResponse());
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(message);

    expect(message.retry).toHaveBeenCalledOnce();
    expect(await getDelivery(postId)).toMatchObject({
      status: "held",
      attempt_count: 1,
      last_error_code: "discord_confirmation_uncertain",
    });
    await env.DB.prepare("DROP TRIGGER fail_discord_delivery_confirmation").run();
    const duplicate = queueMessage(postId);
    await runQueue(duplicate);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(duplicate.ack).toHaveBeenCalledOnce();
    expect(await getDelivery(postId)).toMatchObject({
      status: "held",
      attempt_count: 1,
      last_error_code: "discord_confirmation_uncertain",
    });
  });

  it("freezes the first payload snapshot across a later retry", async () => {
    const postId = "delivery_frozen_payload";
    await addPost(postId);
    const fetchMock = vi
      .fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ retry_after: 60 }), { status: 429 }))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ retry_after: 60 }), { status: 429 }))
      .mockImplementationOnce(async () => confirmedResponse());
    vi.stubGlobal("fetch", fetchMock);
    await runQueue(queueMessage(postId));
    await env.DB.prepare("UPDATE post_inbox SET normalized_message = 'edited after snapshot' WHERE page_id = ? AND post_id = ?")
      .bind(PAGE_ID, postId)
      .run();
    await env.DB.prepare("UPDATE post_deliveries SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE page_id = ? AND post_id = ?")
      .bind(PAGE_ID, postId)
      .run();
    const retryMessage = queueMessage(postId);

    await runQueue(retryMessage);

    const [, requestInit] = fetchMock.mock.calls[1]!;
    expect(JSON.parse(String(requestInit?.body))).toMatchObject({ content: `Ready caption\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${postId}` });
    expect(await getDelivery(postId)).toMatchObject({ status: "sent", attempt_count: 2 });
  });

  it("fetches a pending canonical post then delivers it on the same queue hint", async () => {
    const postId = "delivery_after_canonical_fetch";
    await addPost(postId, "pending");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input)).hostname === "graph.facebook.com") {
        return new Response(JSON.stringify(graphPost(postId)), { status: 200 });
      }
      return confirmedResponse();
    });
    vi.stubGlobal("fetch", fetchMock);
    const message = queueMessage(postId);

    await runQueue(
      message,
      deliveryEnv(postId, { META_PAGE_ACCESS_TOKEN: "local-test-page-access-token" }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(await getDelivery(postId)).toMatchObject({ status: "sent", attempt_count: 1 });
  });
});
