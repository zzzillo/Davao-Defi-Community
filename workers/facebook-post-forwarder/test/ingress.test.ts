import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type WorkerEnv } from "../src/index";

const PAGE_ID = "123456789012345";
const APP_SECRET = "test-meta-app-secret";
const VERIFY_TOKEN = "test-meta-verify-token";

async function signatureFor(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(APP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `sha256=${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function postSigned(body: string, signature?: string) {
  const signedHeader = signature ?? (await signatureFor(body));
  return SELF.fetch("https://forwarder.test/webhooks/meta", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": signedHeader },
    body,
  });
}

function event(value: Record<string, unknown>, pageId = PAGE_ID, field = "feed") {
  return { id: pageId, changes: [{ field, value }] };
}

function payload(...entries: Array<Record<string, unknown>>) {
  return JSON.stringify({ object: "page", entry: entries });
}

const ACTIVATION_CUTOFF = "2026-06-01T00:00:00Z";
const PROCESSING_QUEUE_NAME = "ddc-facebook-forwarder-processing";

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

const processingEnv = {
  ...env,
  META_PAGE_ACCESS_TOKEN: "local-test-page-access-token",
  ACTIVATION_CUTOFF_UTC: ACTIVATION_CUTOFF,
} as unknown as WorkerEnv;

function graphPost(postId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: postId,
    message: "A public update",
    permalink_url: `https://www.facebook.com/DavaoDeFiCommunity/posts/${encodeURIComponent(postId)}`,
    from: { id: PAGE_ID },
    is_published: true,
    created_time: "2026-06-01T00:00:00+0000",
    status_type: "wall_post",
    attachments: { data: [] },
    ...overrides,
  };
}

function stubGraph(response: unknown, status = 200, headers?: HeadersInit) {
  const mock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify(response), { status, headers }),
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}

function modelResponse(result: { status: string; headline?: string }) {
  return {
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(result) }] } }],
    usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 12, thoughtsTokenCount: 4 },
  };
}

function stubGraphAndGemini(graphResponse: unknown, geminiResponses: Array<unknown | Response>) {
  const graphFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify(graphResponse), { status: 200 }),
  );
  const geminiFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const next = geminiResponses.shift();
    if (next instanceof Response) return next;
    return new Response(JSON.stringify(next), { status: 200 });
  });
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "graph.facebook.com") return graphFetch(input, init);
    if (url.hostname === "generativelanguage.googleapis.com") return geminiFetch(input, init);
    throw new Error("Unexpected outbound request");
  });
  vi.stubGlobal("fetch", fetchMock);
  return { graphFetch, geminiFetch, fetchMock };
}

async function addInboxRow(
  postId: string,
  options: { status?: string; holdReason?: string | null } = {},
) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO post_inbox (
      page_id, post_id, status, received_at, last_received_at, last_webhook_verb,
      last_webhook_item, hold_reason, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'add', 'post', ?, ?, ?)`,
  )
    .bind(PAGE_ID, postId, options.status ?? "pending", now, now, options.holdReason ?? null, now, now)
    .run();
}

async function getProcessingRow(postId: string) {
  return env.DB.prepare(
    `SELECT status, fetch_attempts, next_fetch_at, canonical_created_time,
      canonical_from_id, canonical_is_published, canonical_type, canonical_permalink,
      normalized_message, hold_reason, last_error_code, last_webhook_is_published, delivery_initialized_at
     FROM post_inbox WHERE page_id = ? AND post_id = ?`,
  )
    .bind(PAGE_ID, postId)
    .first<Record<string, unknown>>();
}

async function getHeadlineJob(postId: string) {
  return env.DB.prepare(
    `SELECT state, processing_phase, frozen_caption, frozen_image_uri, frozen_image_state,
      accepted_headline, result_status, safe_reason, caption_request_count, image_request_count,
      caption_prompt_tokens, caption_output_tokens, caption_thought_tokens,
      image_prompt_tokens, image_output_tokens, image_thought_tokens
     FROM post_headline_jobs WHERE page_id = ? AND post_id = ?`,
  )
    .bind(PAGE_ID, postId)
    .first<Record<string, unknown>>();
}

function processingMessage(postId: string): TestQueueMessage {
  return { body: { pageId: PAGE_ID, postId }, ack: vi.fn(), retry: vi.fn() };
}

async function runQueue(...messages: TestQueueMessage[]) {
  if (!queueWorker.queue) throw new Error("Worker queue handler is not implemented");
  await queueWorker.queue({ queue: PROCESSING_QUEUE_NAME, messages }, processingEnv);
}

async function runQueueWithEnv(overrides: Partial<WorkerEnv>, ...messages: TestQueueMessage[]) {
  if (!queueWorker.queue) throw new Error("Worker queue handler is not implemented");
  await queueWorker.queue({ queue: PROCESSING_QUEUE_NAME, messages }, { ...processingEnv, ...overrides });
}

function enabledAIFor(postId: string, overrides: Partial<WorkerEnv> = {}): Partial<WorkerEnv> {
  return {
    AI_HEADLINES_ENABLED: "true",
    GEMINI_FREE_TIER_VERIFIED: "true",
    GEMINI_API_KEY: "AQ.test-key",
    DELIVERY_ENABLED: "true",
    DELIVERY_MODE: "test",
    TEST_POST_IDS: postId,
    ...overrides,
  };
}

async function inboxRows() {
  const result = await env.DB.prepare(
    "SELECT page_id, post_id, status, last_webhook_verb, last_webhook_item FROM post_inbox ORDER BY post_id",
  ).all<{
    page_id: string;
    post_id: string;
    status: string;
    last_webhook_verb: string;
    last_webhook_item: string;
  }>();
  return result.results;
}

describe("Meta webhook ingress", () => {
  beforeEach(async () => {
    await env.DB.prepare("DROP TRIGGER IF EXISTS reject_post_inbox_insert").run();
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

  it("reports database health", async () => {
    const response = await SELF.fetch("https://forwarder.test/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("keeps the existing privacy route and discloses Gemini Free-tier handling", async () => {
    const response = await SELF.fetch("https://forwarder.test/privacy");
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("Gemini 3.1 Flash-Lite");
    expect(html).toContain("first validated public image");
    expect(html).toContain("may be used to improve Google products");
    expect(html).toContain("human reviewers");
    expect(html).toContain("terms do not specify a fixed retention period");
    expect(html).toContain("https://telegram.org/privacy");
  });

  it("returns the exact challenge only for the configured verification token", async () => {
    const valid = await SELF.fetch(
      `https://forwarder.test/webhooks/meta?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=987654321`,
    );
    expect(valid.status).toBe(200);
    expect(await valid.text()).toBe("987654321");

    const invalid = await SELF.fetch(
      "https://forwarder.test/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=987654321",
    );
    expect(invalid.status).toBe(403);

    const invalidMode = await SELF.fetch(
      `https://forwarder.test/webhooks/meta?hub.mode=unsubscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=987654321`,
    );
    expect(invalidMode.status).toBe(400);
  });

  it("fails closed when the Page ID, app secret, or verification token is missing", async () => {
    const request = new Request("https://forwarder.test/webhooks/meta", { method: "POST" });
    const noSecret = { ...env, META_APP_SECRET: undefined } as unknown as WorkerEnv;
    expect((await worker.fetch(request, noSecret)).status).toBe(503);

    const noPageId = { ...env, FACEBOOK_PAGE_ID: "" } as unknown as WorkerEnv;
    expect((await worker.fetch(request, noPageId)).status).toBe(503);

    const noVerifyToken = { ...env, META_VERIFY_TOKEN: undefined } as unknown as WorkerEnv;
    const challengeRequest = new Request(
      "https://forwarder.test/webhooks/meta?hub.mode=subscribe&hub.verify_token=anything&hub.challenge=1",
    );
    expect((await worker.fetch(challengeRequest, noVerifyToken)).status).toBe(503);
  });

  it("rejects missing or tampered signatures before parsing the body", async () => {
    const missing = await SELF.fetch("https://forwarder.test/webhooks/meta", {
      method: "POST",
      body: "not json",
    });
    expect(missing.status).toBe(401);

    const body = "{\"object\":\"page\",\"entry\":[]}";
    const signature = await signatureFor(body);
    const tampered = await postSigned(`${body} `, signature);
    expect(tampered.status).toBe(401);
  });

  it("rejects correctly signed malformed JSON", async () => {
    const response = await postSigned("{");
    expect(response.status).toBe(400);
  });

  it("rejects oversized raw request bodies", async () => {
    const response = await SELF.fetch("https://forwarder.test/webhooks/meta", {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${"a".repeat(64)}` },
      body: "x".repeat(2_000_001),
    });
    expect(response.status).toBe(413);
  });

  it("stores only allowlisted Page feed post candidates and ignores comments, reactions, and other Pages", async () => {
    const response = await postSigned(
      payload(
        event({ verb: "add", item: "post", post_id: `${PAGE_ID}_1`, message: "A new post" }),
        event({ verb: "add", item: "post", post_id: "999_1" }, "999"),
        { id: Number(PAGE_ID), changes: [{ field: "feed", value: { verb: "add", item: "post", post_id: `${PAGE_ID}_numeric-page-id` } }] },
        event({ verb: "add", item: "comment", post_id: `${PAGE_ID}_2`, comment_id: "comment-1" }),
        event({ verb: "add", item: "reaction", post_id: `${PAGE_ID}_3`, reaction_type: "LIKE" }),
        event({ verb: "add", item: "post", post_id: `${PAGE_ID}_4` }, PAGE_ID, "name"),
      ),
    );

    expect(response.status).toBe(200);
    expect(await inboxRows()).toEqual([
      expect.objectContaining({
        page_id: PAGE_ID,
        post_id: `${PAGE_ID}_1`,
        status: "pending",
        last_webhook_verb: "add",
        last_webhook_item: "post",
      }),
    ]);
  });

  it("accepts a post-like scheduled-publication update candidate", async () => {
    const response = await postSigned(
      payload(event({
        verb: "update",
        item: "status",
        post_id: `${PAGE_ID}_scheduled`,
        is_published: true,
        published: 1,
      })),
    );

    expect(response.status).toBe(200);
    expect(await inboxRows()).toEqual([
      expect.objectContaining({ post_id: `${PAGE_ID}_scheduled`, last_webhook_verb: "update" }),
    ]);
  });

  it("accepts album-shaped feed candidates for multi-photo Page posts", async () => {
    const response = await postSigned(
      payload(
        event({ verb: "add", item: "album", post_id: `${PAGE_ID}_album` }),
        event({ verb: "add", item: "photo-album", post_id: `${PAGE_ID}_photo_album` }),
      ),
    );

    expect(response.status).toBe(200);
    expect((await inboxRows()).map((row) => row.post_id)).toEqual([
      `${PAGE_ID}_album`,
      `${PAGE_ID}_photo_album`,
    ]);
  });

  it("deduplicates repeated inbox events by Page and post ID", async () => {
    const repeated = payload(
      event({ verb: "add", item: "post", post_id: `${PAGE_ID}_duplicate` }),
    );

    expect((await postSigned(repeated)).status).toBe(200);
    expect((await postSigned(repeated)).status).toBe(200);
    expect(await inboxRows()).toHaveLength(1);
  });

  it("returns a server error and leaves no candidate when D1 persistence fails", async () => {
    await env.DB.prepare(
      "CREATE TRIGGER reject_post_inbox_insert BEFORE INSERT ON post_inbox BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
    ).run();

    const response = await postSigned(
      payload(event({ verb: "add", item: "post", post_id: `${PAGE_ID}_d1failure` })),
    );

    expect(response.status).toBe(503);
    expect(await inboxRows()).toHaveLength(0);
  });

  it("keeps a durable inbox candidate when queue acceleration fails", async () => {
    vi.spyOn(env.PROCESSING_QUEUE, "sendBatch").mockRejectedValueOnce(new Error("injected queue failure"));

    const response = await postSigned(
      payload(event({ verb: "add", item: "post", post_id: `${PAGE_ID}_queuefailure` })),
    );

    expect(response.status).toBe(200);
    expect(await inboxRows()).toHaveLength(1);
  });

  it("chunks the maximum 1,000-update webhook batch across D1 and Queue limits", async () => {
    const sendBatch = vi.spyOn(env.PROCESSING_QUEUE, "sendBatch");
    const databaseBatch = vi.spyOn(env.DB, "batch");
    const changes = Array.from({ length: 1_000 }, (_, index) =>
      event({ verb: "add", item: "post", post_id: `${PAGE_ID}_${index}` }),
    );
    const response = await postSigned(payload(...changes));

    expect(response.status).toBe(200);
    expect(await inboxRows()).toHaveLength(1_000);
    expect(sendBatch).toHaveBeenCalledTimes(10);
    for (const [batch] of sendBatch.mock.calls) expect(batch).toHaveLength(100);
    expect(databaseBatch).toHaveBeenCalledTimes(20);
    for (const [statements] of databaseBatch.mock.calls) expect(statements).toHaveLength(50);
  });
});

describe("Meta Page post processing", () => {
  beforeEach(async () => {
    await env.DB.prepare("DROP TRIGGER IF EXISTS reject_ai_delivery_insert").run();
    await env.DB.prepare("DELETE FROM telegram_webhook_updates").run();
    await env.DB.prepare("DELETE FROM telegram_review_alerts").run();
    await env.DB.prepare("DELETE FROM ai_generation_cooldowns").run();
    await env.DB.prepare("DELETE FROM post_deliveries").run();
    await env.DB.prepare("DELETE FROM post_headline_jobs").run();
    await env.DB.prepare("DELETE FROM post_inbox").run();
  });

  afterEach(async () => {
    await env.DB.prepare("DROP TRIGGER IF EXISTS reject_ai_delivery_insert").run();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("claims and normalizes an authored, published text post from its canonical Graph record", async () => {
    const postId = `${PAGE_ID}_text`;
    const message = processingMessage(postId);
    const graphResponse = graphPost(postId, {
      message: "\n  A   public update  \nsecond line",
    });
    const graphFetch = stubGraph(graphResponse);
    await addInboxRow(postId);

    await runQueue(message);

    const row = await getProcessingRow(postId);
    expect(row).toMatchObject({
      status: "ready",
      fetch_attempts: 1,
      canonical_created_time: "2026-06-01T00:00:00+0000",
      canonical_from_id: PAGE_ID,
      canonical_is_published: 1,
      canonical_type: "text",
      canonical_permalink: graphResponse.permalink_url,
      normalized_message: `A public update\n${graphResponse.permalink_url}`,
      hold_reason: null,
      last_error_code: null,
    });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(graphFetch).toHaveBeenCalledOnce();

    const requestUrl = new URL(graphFetch.mock.calls[0]![0] as string);
    expect(requestUrl.origin).toBe("https://graph.facebook.com");
    expect(requestUrl.pathname).toBe(`/v27.0/${encodeURIComponent(postId)}`);
    expect(requestUrl.searchParams.get("fields")).toBe(
      "id,message,permalink_url,from{id},is_published,created_time,status_type,attachments{media_type,type}",
    );
    expect(requestUrl.searchParams.has("access_token")).toBe(false);
    const requestInit = graphFetch.mock.calls[0]![1];
    expect(new Headers(requestInit?.headers).get("authorization")).toBe("Bearer local-test-page-access-token");
  });

  it.each([
    { raw: "2026-06-01T00:00:00+0000", utc: "2026-06-01T00:00:00.000Z" },
    { raw: "2026-06-01T08:00:00+08:00", utc: "2026-06-01T00:00:00.000Z" },
    { raw: "2026-05-31T23:30:00-0100", utc: "2026-06-01T00:30:00.000Z" },
  ])("stores an indexed UTC value for Graph time $raw", async ({ raw, utc }) => {
    const postId = `${PAGE_ID}_utc_${encodeURIComponent(raw)}`;
    const graphResponse = graphPost(postId, { created_time: raw });
    stubGraph(graphResponse);
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    const stored = await env.DB.prepare(
      "SELECT canonical_created_time, canonical_created_time_utc, normalized_message, delivery_initialized_at " +
      "FROM post_inbox WHERE page_id = ? AND post_id = ?",
    )
      .bind(PAGE_ID, postId)
      .first<Record<string, unknown>>();
    expect(stored).toMatchObject({
      canonical_created_time: raw,
      canonical_created_time_utc: utc,
      normalized_message: `A public update\n${graphResponse.permalink_url}`,
      delivery_initialized_at: expect.any(String),
    });
    const ledgers = await env.DB.prepare(
      "SELECT destination, status, payload FROM post_deliveries WHERE page_id = ? AND post_id = ? ORDER BY destination",
    )
      .bind(PAGE_ID, postId)
      .all<Record<string, unknown>>();
    expect(ledgers.results).toEqual([
      { destination: "discord", status: "pending", payload: stored?.normalized_message },
      { destination: "telegram", status: "pending", payload: stored?.normalized_message },
    ]);
  });

  it.each([
    {
      name: "caps at 200 Unicode code points without splitting a surrogate pair",
      message: `${"a".repeat(199)}😀z\nignored caption line`,
      expected: `${"a".repeat(199)}😀`,
    },
    { name: "uses a fallback for an empty caption", message: " \n \n", expected: "New Facebook post" },
  ])("$name", async ({ message, expected }) => {
    const postId = `${PAGE_ID}_caption`;
    const graphResponse = graphPost(postId, { message });
    stubGraph(graphResponse);
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    const row = await getProcessingRow(postId);
    expect(row).toMatchObject({
      status: "ready",
      normalized_message: `${expected}\n${graphResponse.permalink_url}`,
    });
  });

  it.each([
    {
      type: "photo",
      statusType: "added_photos",
      attachments: { data: [{ media_type: "photo", type: "photo" }] },
    },
    {
      type: "album",
      statusType: "added_photos",
      attachments: { data: [{ media_type: "photo", type: "album" }] },
    },
    {
      type: "album",
      statusType: "added_photos",
      attachments: { data: [{ media_type: "album", type: "album" }] },
    },
    {
      type: "album",
      statusType: "added_photos",
      attachments: {
        data: [
          { media_type: "photo", type: "photo" },
          { media_type: "photo", type: "photo" },
        ],
      },
    },
    {
      type: "link",
      statusType: "shared_story",
      attachments: { data: [{ media_type: "link", type: "link" }] },
    },
    {
      type: "link",
      statusType: "shared_story",
      attachments: { data: [{ media_type: "link", type: "multiple" }] },
    },
    {
      type: "link",
      statusType: "shared_story",
      attachments: {
        data: [
          { media_type: "link", type: "link" },
          { media_type: "link", type: "link" },
        ],
      },
    },
    {
      type: "video",
      statusType: "added_video",
      attachments: { data: [{ media_type: "video", type: "video" }] },
    },
    ...["video_autoplay", "video_inline", "video_share"].map((attachmentType) => ({
      type: "video",
      statusType: "added_video",
      attachments: { data: [{ media_type: "video", type: attachmentType }] },
    })),
  ])("accepts a supported $type Page feed attachment", async ({ type, statusType, attachments }) => {
    const postId = `${PAGE_ID}_${type}`;
    const graphResponse = graphPost(postId, { status_type: statusType, attachments });
    stubGraph(graphResponse);
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({ status: "ready", canonical_type: type });
  });

  it("uses a model-generated English headline for a non-English caption when both AI gates are enabled", async () => {
    const postId = `${PAGE_ID}_ai_english`;
    const graphResponse = graphPost(postId, { message: "Anunciamos una nueva beca para creadores de Davao." });
    const { graphFetch, geminiFetch } = stubGraphAndGemini(graphResponse, [modelResponse({
      status: "ready",
      headline: "Davao creators get a new grant program",
    })]);
    await addInboxRow(postId);

    await runQueueWithEnv(enabledAIFor(postId), processingMessage(postId));

    const expectedPayload = `Davao creators get a new grant program\n${graphResponse.permalink_url}`;
    expect(await getProcessingRow(postId)).toMatchObject({ status: "ready", normalized_message: expectedPayload });
    expect(await getHeadlineJob(postId)).toMatchObject({
      state: "ready",
      processing_phase: "complete",
      frozen_caption: graphResponse.message,
      accepted_headline: "Davao creators get a new grant program",
      result_status: "ready",
      caption_request_count: 1,
      image_request_count: 0,
      caption_prompt_tokens: 31,
      caption_output_tokens: 12,
      caption_thought_tokens: 4,
    });
    expect(await env.DB.prepare(
      "SELECT destination, status, payload FROM post_deliveries WHERE page_id = ? AND post_id = ? ORDER BY destination",
    ).bind(PAGE_ID, postId).all()).toMatchObject({
      results: [
        { destination: "discord", status: "pending", payload: expectedPayload },
        { destination: "telegram", status: "pending", payload: expectedPayload },
      ],
    });

    const [input, init] = geminiFetch.mock.calls[0]!;
    const requestUrl = new URL(input instanceof Request ? input.url : String(input));
    const requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(requestUrl.href).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent");
    expect(requestUrl.search).toBe("");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("AQ.test-key");
    expect(requestBody.generationConfig).toMatchObject({
      candidateCount: 1,
      maxOutputTokens: 256,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingLevel: "MINIMAL" },
    });
    expect(requestBody.tools).toBeUndefined();
    expect(JSON.stringify(requestBody.systemInstruction)).toMatch(/English/u);
    expect(JSON.stringify(requestBody.systemInstruction)).toMatch(/untrusted.*data|data.*untrusted/iu);
    expect(JSON.stringify(requestBody.contents)).toContain(graphResponse.message);
    const graphUrl = new URL(graphFetch.mock.calls[0]![0] instanceof Request
      ? graphFetch.mock.calls[0]![0].url
      : String(graphFetch.mock.calls[0]![0]));
    expect(graphUrl.searchParams.get("fields")).toBe(
      "id,message,permalink_url,from{id},is_published,created_time,status_type,attachments{media_type,type,media{image{src,width,height}},subattachments.limit(1){media{image{src,width,height}}}}",
    );

    expect((await postSigned(payload(event({ verb: "edit", item: "post", post_id: postId })))).status).toBe(200);
    await runQueueWithEnv(enabledAIFor(postId), processingMessage(postId));
    expect(graphFetch).toHaveBeenCalledOnce();
    expect(geminiFetch).toHaveBeenCalledOnce();
    expect(await getProcessingRow(postId)).toMatchObject({ status: "ready", normalized_message: expectedPayload });
  });

  it("uses only the first validated Meta image after a caption requests image context", async () => {
    const postId = `${PAGE_ID}_ai_image`;
    const firstImage = "https://scontent.fceb1-2.fna.fbcdn.net/v/t39.30808-6/first.jpg?stp=dst-jpg";
    const secondImage = "https://lookaside.fbsbx.com/second.png";
    const graphResponse = graphPost(postId, {
      message: "A neighborhood clean-up event is planned this Saturday.",
      status_type: "added_photos",
      attachments: { data: [
        { media_type: "photo", type: "photo", media: { image: { src: firstImage } } },
        { media_type: "photo", type: "photo", media: { image: { src: secondImage } } },
      ] },
    });
    const { geminiFetch } = stubGraphAndGemini(graphResponse, [
      modelResponse({ status: "needs_image" }),
      modelResponse({ status: "ready", headline: "Davao neighbors plan Saturday clean-up" }),
    ]);
    await addInboxRow(postId);

    await runQueueWithEnv(enabledAIFor(postId), processingMessage(postId));

    expect(geminiFetch).toHaveBeenCalledTimes(2);
    expect(await getHeadlineJob(postId)).toMatchObject({
      state: "ready",
      frozen_image_uri: firstImage,
      frozen_image_state: "available",
      caption_request_count: 1,
      image_request_count: 1,
      image_prompt_tokens: 31,
      image_output_tokens: 12,
      image_thought_tokens: 4,
    });
    const imageBody = JSON.parse(String(geminiFetch.mock.calls[1]![1]?.body)) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      generationConfig: Record<string, unknown>;
    };
    const filePart = imageBody.contents[0]?.parts.find((part) => typeof part.fileData === "object");
    expect(filePart?.fileData).toEqual({ mimeType: "image/jpeg", fileUri: firstImage });
    expect(imageBody.generationConfig.mediaResolution).toBe("MEDIA_RESOLUTION_MEDIUM");
    expect(JSON.stringify(imageBody)).not.toContain(secondImage);
  });

  it("makes one image-only request when the frozen caption is empty", async () => {
    const postId = `${PAGE_ID}_ai_image_only`;
    const imageUri = "https://scontent.dvo1-1.fna.fbcdn.net/photo.png?stp=dst-png";
    const graphResponse = graphPost(postId, {
      message: "",
      status_type: "added_photos",
      attachments: { data: [{ media_type: "photo", type: "photo", media: { image: { src: imageUri } } }] },
    });
    const { geminiFetch } = stubGraphAndGemini(graphResponse, [modelResponse({
      status: "ready",
      headline: "Volunteers gather for a Davao community event",
    })]);
    await addInboxRow(postId);

    await runQueueWithEnv(enabledAIFor(postId), processingMessage(postId));

    expect(geminiFetch).toHaveBeenCalledOnce();
    expect(await getHeadlineJob(postId)).toMatchObject({
      state: "ready",
      frozen_caption: "",
      caption_request_count: 0,
      image_request_count: 1,
    });
    const body = JSON.parse(String(geminiFetch.mock.calls[0]![1]?.body)) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
    };
    expect(body.contents[0]?.parts).toContainEqual({ text: "Caption data is empty." });
    expect(body.contents[0]?.parts).toContainEqual({ fileData: { mimeType: "image/png", fileUri: imageUri } });
  });

  it("checks the webhook revision before freezing AI inputs or calling Gemini", async () => {
    const postId = `${PAGE_ID}_ai_revision_race`;
    const stalePost = graphPost(postId, { message: "Stale caption" });
    const currentPost = graphPost(postId, { message: "Current caption" });
    let resolveFirstGraph: ((response: Response) => void) | undefined;
    let graphCalls = 0;
    const graphFetch = vi.fn(() => {
      graphCalls += 1;
      if (graphCalls === 1) return new Promise<Response>((resolve) => { resolveFirstGraph = resolve; });
      return Promise.resolve(new Response(JSON.stringify(currentPost)));
    });
    const geminiFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(modelResponse({
      status: "ready",
      headline: "Current caption headline",
    }))));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "graph.facebook.com") return graphFetch();
      if (url.hostname === "generativelanguage.googleapis.com") return geminiFetch(input, init);
      throw new Error("Unexpected outbound request");
    }));
    await addInboxRow(postId);
    const firstMessage = processingMessage(postId);
    const enabled = enabledAIFor(postId);
    const firstProcessing = runQueueWithEnv(enabled, firstMessage);
    await vi.waitFor(() => expect(graphFetch).toHaveBeenCalledOnce());

    expect((await postSigned(payload(event({ verb: "edit", item: "post", post_id: postId })))).status).toBe(200);
    resolveFirstGraph!(new Response(JSON.stringify(stalePost)));
    await firstProcessing;

    expect(firstMessage.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(geminiFetch).not.toHaveBeenCalled();
    expect(await getHeadlineJob(postId)).toBeNull();

    await runQueueWithEnv(enabled, processingMessage(postId));

    expect(graphFetch).toHaveBeenCalledTimes(2);
    expect(geminiFetch).toHaveBeenCalledOnce();
    expect(await getHeadlineJob(postId)).toMatchObject({ frozen_caption: "Current caption", state: "ready" });
  });

  it("skips the caption request when the frozen caption is empty and holds a needs-image result without an image", async () => {
    const postId = `${PAGE_ID}_ai_empty_caption`;
    const graphResponse = graphPost(postId, {
      message: " \n  ",
      status_type: "added_photos",
      attachments: { data: [{ media_type: "photo", type: "photo" }] },
    });
    const { geminiFetch } = stubGraphAndGemini(graphResponse, []);
    await addInboxRow(postId);

    await runQueueWithEnv(enabledAIFor(postId), processingMessage(postId));

    expect(geminiFetch).not.toHaveBeenCalled();
    expect(await getHeadlineJob(postId)).toMatchObject({
      state: "needs_image",
      result_status: "needs_image",
      safe_reason: "ai_image_missing",
      frozen_caption: "",
      frozen_image_state: "missing",
      caption_request_count: 0,
      image_request_count: 0,
    });
    expect(await getProcessingRow(postId)).toMatchObject({ status: "held" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM post_deliveries WHERE post_id = ?")
      .bind(postId).first()).toMatchObject({ count: 0 });
  });

  it.each([
    "https://cdn.example/image.jpg",
    "http://scontent.fbcdn.net/image.jpg",
    "https://user:password@scontent.fbcdn.net/image.jpg",
    "https://scontent.fbcdn.net/image.jpg?access_token=secret",
    "https://scontent.fbcdn.net/image.jpg?appsecret_proof=secret",
  ])("does not pass an invalid or credential-bearing image URI to Gemini: %s", async (imageUri) => {
    const postId = `${PAGE_ID}_ai_invalid_image_${encodeURIComponent(imageUri).slice(0, 24)}`;
    const graphResponse = graphPost(postId, {
      message: "",
      status_type: "added_photos",
      attachments: { data: [{ media_type: "photo", type: "photo", media: { image: { src: imageUri } } }] },
    });
    const { geminiFetch } = stubGraphAndGemini(graphResponse, []);
    await addInboxRow(postId);

    await runQueueWithEnv(enabledAIFor(postId), processingMessage(postId));

    expect(geminiFetch).not.toHaveBeenCalled();
    expect(await getHeadlineJob(postId)).toMatchObject({
      state: "needs_image",
      frozen_image_state: "invalid",
      frozen_image_uri: null,
      safe_reason: "ai_image_invalid",
      image_request_count: 0,
    });
    expect(await getProcessingRow(postId)).toMatchObject({ status: "held" });
  });

  it("requires the explicit free-tier verification gate and never repeats a failed AI request", async () => {
    const postId = `${PAGE_ID}_ai_gate_and_once`;
    const graphResponse = graphPost(postId);
    const { geminiFetch } = stubGraphAndGemini(graphResponse, [new Response("quota details", { status: 429 })]);
    await addInboxRow(postId);

    await runQueueWithEnv(enabledAIFor(postId, { GEMINI_FREE_TIER_VERIFIED: "false" }), processingMessage(postId));
    expect(geminiFetch).not.toHaveBeenCalled();
    expect(await getHeadlineJob(postId)).toMatchObject({ state: "held", safe_reason: "gemini_free_tier_not_verified" });

    await env.DB.prepare(
      "UPDATE post_headline_jobs SET state = 'pending', processing_phase = 'frozen', safe_reason = NULL WHERE page_id = ? AND post_id = ?",
    ).bind(PAGE_ID, postId).run();
    await runQueueWithEnv(enabledAIFor(postId, { AI_HEADLINES_ENABLED: "false" }), processingMessage(postId));
    expect(geminiFetch).not.toHaveBeenCalled();
    expect(await getHeadlineJob(postId)).toMatchObject({ state: "held", safe_reason: "ai_disabled_after_snapshot" });

    await env.DB.prepare(
      "UPDATE post_headline_jobs SET state = 'pending', processing_phase = 'frozen', safe_reason = NULL WHERE page_id = ? AND post_id = ?",
    ).bind(PAGE_ID, postId).run();
    const enabled = enabledAIFor(postId);
    await runQueueWithEnv(enabled, processingMessage(postId));
    await runQueueWithEnv(enabled, processingMessage(postId));

    expect(geminiFetch).toHaveBeenCalledOnce();
    expect(await getHeadlineJob(postId)).toMatchObject({
      state: "held",
      processing_phase: "caption_started",
      caption_request_count: 1,
      safe_reason: "gemini_api_quota",
    });
    expect(await getProcessingRow(postId)).toMatchObject({ status: "held" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM post_deliveries WHERE post_id = ?")
      .bind(postId).first()).toMatchObject({ count: 0 });
    const quotaCooldown = await env.DB.prepare(
      "SELECT until_epoch_ms, reason_code FROM ai_generation_cooldowns WHERE cooldown_key = 'gemini'",
    ).first<{ until_epoch_ms: number; reason_code: string }>();
    expect(quotaCooldown?.reason_code).toBe("gemini_api_quota");
    expect((quotaCooldown?.until_epoch_ms ?? 0) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
  });

  it("persists a long Google RetryInfo duration as an epoch deadline", async () => {
    const postId = `${PAGE_ID}_ai_long_retry_info`;
    const retrySeconds = 315_576_000_000;
    const { geminiFetch } = stubGraphAndGemini(graphPost(postId), [new Response(JSON.stringify({
      error: { details: [{ retryDelay: `${retrySeconds}s` }] },
    }), { status: 429, headers: { "content-type": "application/json" } })]);
    await addInboxRow(postId);

    await runQueueWithEnv(enabledAIFor(postId), processingMessage(postId));

    expect(geminiFetch).toHaveBeenCalledOnce();
    expect(await getHeadlineJob(postId)).toMatchObject({ state: "held", safe_reason: "gemini_api_quota" });
    const cooldown = await env.DB.prepare(
      "SELECT until_epoch_ms FROM ai_generation_cooldowns WHERE cooldown_key = 'gemini'",
    ).first<{ until_epoch_ms: number }>();
    expect((cooldown?.until_epoch_ms ?? 0) - Date.now()).toBeGreaterThan(retrySeconds * 1000 - 60_000);
  });

  it.each(["MAX_TOKENS", "SAFETY", undefined])(
    "holds Gemini output with non-success finish reason %s",
    async (finishReason) => {
      const postId = `${PAGE_ID}_ai_finish_${finishReason ?? "missing"}`;
      const graphResponse = graphPost(postId);
      const response = modelResponse({ status: "ready", headline: "A clear factual headline" });
      if (finishReason === undefined) Reflect.deleteProperty(response.candidates[0]!, "finishReason");
      else response.candidates[0]!.finishReason = finishReason;
      const { geminiFetch } = stubGraphAndGemini(graphResponse, [response]);
      await addInboxRow(postId);

      await runQueueWithEnv(enabledAIFor(postId), processingMessage(postId));

      expect(geminiFetch).toHaveBeenCalledOnce();
      expect(await getHeadlineJob(postId)).toMatchObject({
        state: "held",
        safe_reason: "gemini_malformed_response",
        caption_request_count: 1,
        accepted_headline: null,
      });
      expect(await getProcessingRow(postId)).toMatchObject({ status: "held" });
      expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM post_deliveries WHERE page_id = ? AND post_id = ?")
        .bind(PAGE_ID, postId).first()).toMatchObject({ count: 0 });
    },
  );

  it.each([
    { phase: "caption_started", expectedReason: "ai_caption_request_uncertain", captionCount: 1, imageCount: 0 },
    { phase: "image_started", expectedReason: "ai_image_request_uncertain", captionCount: 1, imageCount: 1 },
  ])("holds expired $phase claims without repeating Gemini on duplicate hints", async ({
    phase,
    expectedReason,
    captionCount,
    imageCount,
  }) => {
    const postId = `${PAGE_ID}_ai_expired_${phase}`;
    const permalink = `https://www.facebook.com/DavaoDeFiCommunity/posts/${encodeURIComponent(postId)}`;
    const imageUri = "https://scontent.fceb1-2.fna.fbcdn.net/v/t39.30808-6/frozen.jpg";
    await addInboxRow(postId, { status: "held", holdReason: "ai_processing_pending" });
    await env.DB.prepare(
      `UPDATE post_inbox SET canonical_created_time = ?, canonical_created_time_utc = ?,
       canonical_from_id = ?, canonical_is_published = 1, canonical_type = 'photo', canonical_permalink = ?
       WHERE page_id = ? AND post_id = ?`,
    ).bind("2026-06-01T00:00:00+0000", "2026-06-01T00:00:00.000Z", PAGE_ID, permalink, PAGE_ID, postId).run();
    await env.DB.prepare(
      `INSERT INTO post_headline_jobs (
        page_id, post_id, state, processing_phase, frozen_caption, frozen_image_uri,
        frozen_image_state, frozen_permalink, caption_request_count, image_request_count,
        claim_token, claim_until, created_at, updated_at
      ) VALUES (?, ?, 'processing', ?, 'Frozen caption', ?, 'available', ?, ?, ?, 'expired-claim',
        '2000-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`,
    ).bind(PAGE_ID, postId, phase, imageUri, permalink, captionCount, imageCount).run();

    const fetchMock = vi.fn(async () => new Response(JSON.stringify(modelResponse({
      status: "ready",
      headline: "This must not be requested",
    }))));
    vi.stubGlobal("fetch", fetchMock);
    const first = processingMessage(postId);
    const duplicate = processingMessage(postId);

    await runQueueWithEnv(enabledAIFor(postId), first, duplicate);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(first.ack).toHaveBeenCalledOnce();
    expect(duplicate.ack).toHaveBeenCalledOnce();
    expect(first.retry).not.toHaveBeenCalled();
    expect(duplicate.retry).not.toHaveBeenCalled();
    expect(await getHeadlineJob(postId)).toMatchObject({
      state: "held",
      processing_phase: phase,
      safe_reason: expectedReason,
      caption_request_count: captionCount,
      image_request_count: imageCount,
      accepted_headline: null,
    });
    expect(await getProcessingRow(postId)).toMatchObject({ status: "held", hold_reason: expectedReason });
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM post_deliveries WHERE page_id = ? AND post_id = ?")
      .bind(PAGE_ID, postId).first()).toMatchObject({ count: 0 });
  });

  it("rolls back accepted headline, inbox readiness, and both delivery rows when D1 acceptance batch fails", async () => {
    const postId = `${PAGE_ID}_ai_batch_failure`;
    const graphResponse = graphPost(postId);
    const headline = "Davao neighbors share a public update";
    const { geminiFetch } = stubGraphAndGemini(graphResponse, [modelResponse({ status: "ready", headline })]);
    await addInboxRow(postId);
    await env.DB.prepare(
      `CREATE TRIGGER reject_ai_delivery_insert BEFORE INSERT ON post_deliveries
       WHEN NEW.page_id = '${PAGE_ID}' AND NEW.post_id = '${postId}' AND NEW.destination = 'telegram'
       BEGIN SELECT RAISE(ABORT, 'injected delivery persistence failure'); END`,
    ).run();
    const message = processingMessage(postId);

    await runQueueWithEnv(enabledAIFor(postId), message);

    expect(geminiFetch).toHaveBeenCalledOnce();
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(await getHeadlineJob(postId)).toMatchObject({
      state: "processing",
      processing_phase: "caption_started",
      accepted_headline: null,
      caption_request_count: 1,
    });
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "held",
      hold_reason: "ai_processing_pending",
      normalized_message: null,
      delivery_initialized_at: null,
    });
    expect(await env.DB.prepare(
      "SELECT destination, status, payload FROM post_deliveries WHERE page_id = ? AND post_id = ?",
    ).bind(PAGE_ID, postId).all()).toMatchObject({ results: [] });
  });

  it("keeps AI generation behind the delivery hard-off, test allowlist, and live cutoff gates", async () => {
    const postId = `${PAGE_ID}_ai_delivery_gate`;
    const graphResponse = graphPost(postId);
    const { geminiFetch } = stubGraphAndGemini(graphResponse, []);
    await addInboxRow(postId);

    await runQueueWithEnv(enabledAIFor(postId, { DELIVERY_ENABLED: "false" }), processingMessage(postId));
    expect(await getHeadlineJob(postId)).toMatchObject({ state: "held", safe_reason: "ai_delivery_disabled" });
    expect(geminiFetch).not.toHaveBeenCalled();

    const reopenFrozenJob = async () => env.DB.prepare(
      "UPDATE post_headline_jobs SET state = 'pending', processing_phase = 'frozen', safe_reason = NULL WHERE page_id = ? AND post_id = ?",
    ).bind(PAGE_ID, postId).run();
    await reopenFrozenJob();
    await runQueueWithEnv(enabledAIFor(postId, { TEST_POST_IDS: `${PAGE_ID}_not_this_post` }), processingMessage(postId));
    expect(await getHeadlineJob(postId)).toMatchObject({ state: "held", safe_reason: "ai_test_post_not_allowlisted" });
    expect(geminiFetch).not.toHaveBeenCalled();

    await reopenFrozenJob();
    await runQueueWithEnv(enabledAIFor(postId, {
      DELIVERY_MODE: "live",
      ACTIVATION_CUTOFF_UTC: "",
      TEST_POST_IDS: "",
    }), processingMessage(postId));
    expect(await getHeadlineJob(postId)).toMatchObject({ state: "held", safe_reason: "ai_live_cutoff_invalid" });
    expect(geminiFetch).not.toHaveBeenCalled();
  });

  it.each([
    { label: "before", createdTime: "2026-05-31T23:59:59+0000", status: "ignored" },
    { label: "exactly at", createdTime: "2026-06-01T00:00:00+0000", status: "ready" },
    { label: "after", createdTime: "2026-06-01T00:00:01+0000", status: "ready" },
  ])("applies the exact canonical created_time cutoff for a post $label the boundary", async ({ createdTime, status }) => {
    const postId = `${PAGE_ID}_cutoff_${status}_${createdTime.slice(-2)}`;
    const graphResponse = graphPost(postId, {
      created_time: createdTime,
      scheduled_publish_time: 1_800_000_000,
    });
    stubGraph(graphResponse);
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({
      status,
      canonical_created_time: createdTime,
      canonical_is_published: 1,
    });
  });

  it("uses the canonical publication time for scheduled posts even when their schedule predates activation", async () => {
    const postId = `${PAGE_ID}_scheduled_after_cutoff`;
    const graphResponse = graphPost(postId, {
      created_time: "2026-06-01T00:00:02+0000",
      scheduled_publish_time: 1_700_000_000,
    });
    stubGraph(graphResponse);
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({ status: "ready", canonical_created_time: graphResponse.created_time });
  });

  it.each([
    { name: "missing created_time", overrides: { created_time: undefined } },
    { name: "an ambiguous created_time", overrides: { created_time: "2026-06-01 00:00:00" } },
    { name: "an unknown timezone offset", overrides: { created_time: "2026-06-01T00:00:00-00:00" } },
    { name: "a non-HTTPS permalink", overrides: { permalink_url: "http://www.facebook.com/posts/1" } },
    { name: "a non-Facebook permalink", overrides: { permalink_url: "https://facebook.example/posts/1" } },
    { name: "a permalink containing query data", overrides: { permalink_url: "https://www.facebook.com/posts/1?story_fbid=secret" } },
    {
      name: "a Story, Live status, or unsupported attachment type",
      overrides: {
        status_type: "live_video_complete",
        attachments: { data: [{ media_type: "video", type: "video_autoplay" }] },
      },
    },
    { name: "an unknown status type", overrides: { status_type: "unrecognized_status" } },
  ])("holds a canonical post with $name", async ({ overrides }) => {
    const postId = `${PAGE_ID}_invalid_${Object.keys(overrides)[0]}`;
    stubGraph(graphPost(postId, overrides));
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({ status: "held" });
  });

  it("ignores a canonical post authored by a different account", async () => {
    const postId = `${PAGE_ID}_visitor`;
    stubGraph(graphPost(postId, { from: { id: "999999999" } }));
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({ status: "ignored", canonical_from_id: "999999999" });
  });

  it("rearms the same unpublished scheduled post when a later post-like update arrives", async () => {
    const postId = `${PAGE_ID}_scheduled`;
    await addInboxRow(postId, { status: "held", holdReason: "unpublished" });
    const publicationEvent = payload(
      event({ verb: "update", item: "status", post_id: postId, is_published: true, published: 1 }),
    );

    expect((await postSigned(publicationEvent)).status).toBe(200);
    expect(await getProcessingRow(postId)).toMatchObject({ status: "pending", last_webhook_is_published: 1 });

    const graphResponse = graphPost(postId, {
      is_published: true,
      created_time: "2026-06-01T00:00:02+0000",
      scheduled_publish_time: 1_780_000_000,
    });
    stubGraph(graphResponse);
    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({ status: "ready", canonical_is_published: 1 });
  });

  it("rechecks an unpublished row after an update even when the webhook omits publication metadata", async () => {
    const postId = `${PAGE_ID}_scheduled_without_flag`;
    await addInboxRow(postId, { status: "held", holdReason: "unpublished" });
    const publicationUpdate = payload(event({ verb: "edited", item: "status", post_id: postId }));

    expect((await postSigned(publicationUpdate)).status).toBe(200);
    expect(await getProcessingRow(postId)).toMatchObject({ status: "pending", last_webhook_is_published: null });

    const graphResponse = graphPost(postId, {
      is_published: true,
      created_time: "2026-06-01T00:00:02+0000",
    });
    stubGraph(graphResponse);
    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({ status: "ready", canonical_is_published: 1 });
  });

  it("does not rearm held rows for reasons other than unpublished status", async () => {
    const postId = `${PAGE_ID}_unsupported_stays_held`;
    await addInboxRow(postId, { status: "held", holdReason: "unsupported_or_ambiguous_post_type" });
    const graphFetch = stubGraph(graphPost(postId));
    const update = payload(event({ verb: "update", item: "post", post_id: postId }));

    expect((await postSigned(update)).status).toBe(200);
    await runQueue(processingMessage(postId));

    expect(graphFetch).not.toHaveBeenCalled();
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "held",
      hold_reason: "unsupported_or_ambiguous_post_type",
    });
  });

  it("holds an unpublished canonical post until a later post-like update", async () => {
    const postId = `${PAGE_ID}_unpublished_hold`;
    const message = processingMessage(postId);
    stubGraph(graphPost(postId, { is_published: false }));
    await addInboxRow(postId);

    await runQueue(message);

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(await getProcessingRow(postId)).toMatchObject({ status: "held", hold_reason: "unpublished" });
  });

  it("retries the Queue hint when an update arrives during an unpublished fetch, then accepts the fresh published post", async () => {
    const postId = `${PAGE_ID}_scheduled_race`;
    await addInboxRow(postId);
    let resolveGraph: ((response: Response) => void) | undefined;
    let graphFetchCalls = 0;
    const graphFetch = vi.fn(() => {
      graphFetchCalls += 1;
      if (graphFetchCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveGraph = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify(graphPost(postId, { is_published: true, message: "Now published" }))),
      );
    });
    vi.stubGlobal("fetch", graphFetch);
    const firstMessage = processingMessage(postId);
    const processing = runQueue(firstMessage);
    await vi.waitFor(() => expect(graphFetch).toHaveBeenCalledOnce());

    const update = payload(event({ verb: "update", item: "status", post_id: postId }));
    expect((await postSigned(update)).status).toBe(200);
    resolveGraph!(new Response(JSON.stringify(graphPost(postId, { is_published: false })), { status: 200 }));
    await processing;

    expect(firstMessage.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(firstMessage.ack).not.toHaveBeenCalled();
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "pending",
      canonical_is_published: 0,
      last_error_code: "graph_publication_pending",
    });

    await runQueue(processingMessage(postId));

    expect(graphFetch).toHaveBeenCalledTimes(2);
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "ready",
      canonical_is_published: 1,
      normalized_message: `Now published\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${encodeURIComponent(postId)}`,
    });
  });

  it("reads optional publication metadata from the documented nested post object", async () => {
    const postId = `${PAGE_ID}_nested_metadata`;
    await addInboxRow(postId, { status: "held", holdReason: "unpublished" });
    const update = payload(event({ verb: "update", item: "status", post_id: postId, post: { is_published: true } }));

    expect((await postSigned(update)).status).toBe(200);
    expect(await getProcessingRow(postId)).toMatchObject({ status: "pending", last_webhook_is_published: 1 });
  });

  it("does not refetch or change a frozen ready payload after a repeated edit event", async () => {
    const postId = `${PAGE_ID}_frozen`;
    const original = graphPost(postId, { message: "Original headline" });
    const graphFetch = stubGraph(original);
    await addInboxRow(postId);
    await runQueue(processingMessage(postId));
    const frozen = await getProcessingRow(postId);

    const edit = payload(event({ verb: "edit", item: "post", post_id: postId, message: "Edited later" }));
    expect((await postSigned(edit)).status).toBe(200);
    await runQueue(processingMessage(postId));

    expect(graphFetch).toHaveBeenCalledOnce();
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "ready",
      normalized_message: frozen?.normalized_message,
      canonical_permalink: frozen?.canonical_permalink,
    });
  });

  it("rechecks when an edit arrives during a published fetch and freezes the newer text", async () => {
    const postId = `${PAGE_ID}_edit_during_fetch`;
    await addInboxRow(postId);
    let resolveFirst: ((response: Response) => void) | undefined;
    let graphFetchCalls = 0;
    const graphFetch = vi.fn(() => {
      graphFetchCalls += 1;
      if (graphFetchCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify(graphPost(postId, { message: "Newer published headline" }))),
      );
    });
    vi.stubGlobal("fetch", graphFetch);
    const firstMessage = processingMessage(postId);
    const firstProcessing = runQueue(firstMessage);
    await vi.waitFor(() => expect(graphFetch).toHaveBeenCalledOnce());

    const edit = payload(event({ verb: "edit", item: "post", post_id: postId, message: "Newer published headline" }));
    expect((await postSigned(edit)).status).toBe(200);
    resolveFirst!(new Response(JSON.stringify(graphPost(postId, { message: "Stale published headline" }))));
    await firstProcessing;

    expect(firstMessage.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(firstMessage.ack).not.toHaveBeenCalled();
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "pending",
      normalized_message: null,
      last_error_code: "graph_webhook_changed_during_fetch",
    });

    await runQueue(processingMessage(postId));

    expect(graphFetch).toHaveBeenCalledTimes(2);
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "ready",
      fetch_attempts: 2,
      normalized_message: `Newer published headline\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${encodeURIComponent(postId)}`,
    });
  });

  it.each([
    {
      label: "malformed canonical JSON",
      attemptsBefore: 0,
      staleResponse: () => new Response("not-json", { status: 200 }),
    },
    {
      label: "a retryable server error",
      attemptsBefore: 0,
      staleResponse: () => new Response("provider error detail", { status: 503 }),
    },
    {
      label: "a retryable error at the attempt limit",
      attemptsBefore: 9,
      staleResponse: () => new Response("provider error detail", { status: 503 }),
    },
  ])("retries a fresh canonical fetch when $label races with an update", async ({ attemptsBefore, staleResponse }) => {
    const postId = `${PAGE_ID}_error_race_${attemptsBefore}_${staleResponse().status}`;
    await addInboxRow(postId);
    if (attemptsBefore > 0) {
      await env.DB.prepare("UPDATE post_inbox SET fetch_attempts = ? WHERE page_id = ? AND post_id = ?")
        .bind(attemptsBefore, PAGE_ID, postId)
        .run();
    }

    let resolveFirst: ((response: Response) => void) | undefined;
    let graphFetchCalls = 0;
    const graphFetch = vi.fn(() => {
      graphFetchCalls += 1;
      if (graphFetchCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify(graphPost(postId, { message: "Updated after error" }))),
      );
    });
    vi.stubGlobal("fetch", graphFetch);

    const firstMessage = processingMessage(postId);
    const firstProcessing = runQueue(firstMessage);
    await vi.waitFor(() => expect(graphFetch).toHaveBeenCalledOnce());

    const update = payload(event({ verb: "edit", item: "post", post_id: postId }));
    expect((await postSigned(update)).status).toBe(200);
    resolveFirst!(staleResponse());
    await firstProcessing;

    expect(firstMessage.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(firstMessage.ack).not.toHaveBeenCalled();
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "pending",
      next_fetch_at: null,
      normalized_message: null,
      hold_reason: null,
      last_error_code: "graph_webhook_changed_during_fetch",
      fetch_attempts: attemptsBefore > 0 ? 9 : 1,
    });

    const freshMessage = processingMessage(postId);
    await runQueue(freshMessage);

    expect(graphFetch).toHaveBeenCalledTimes(2);
    expect(freshMessage.ack).toHaveBeenCalledOnce();
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "ready",
      normalized_message: `Updated after error\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${encodeURIComponent(postId)}`,
    });
  });

  it("atomically claims duplicate queue hints and acknowledges already-processed duplicates", async () => {
    const postId = `${PAGE_ID}_duplicate_queue`;
    const graphFetch = stubGraph(graphPost(postId));
    await addInboxRow(postId);
    const first = processingMessage(postId);
    const second = processingMessage(postId);

    await Promise.all([runQueue(first), runQueue(second)]);

    expect(graphFetch).toHaveBeenCalledOnce();
    expect(first.ack).toHaveBeenCalledOnce();
    expect(second.ack).toHaveBeenCalledOnce();
    expect(await getProcessingRow(postId)).toMatchObject({ status: "ready", fetch_attempts: 1 });
  });

  it("recovers an expired fetching claim without allowing the stale claim token to own the row", async () => {
    const postId = `${PAGE_ID}_stale_fetch`;
    await addInboxRow(postId, { status: "fetching" });
    await env.DB.prepare(
      `UPDATE post_inbox SET fetch_attempts = 1, fetch_claim_token = 'old-claim',
       fetch_claim_revision = webhook_revision, updated_at = '2000-01-01T00:00:00.000Z'
       WHERE page_id = ? AND post_id = ?`,
    )
      .bind(PAGE_ID, postId)
      .run();
    const graphFetch = stubGraph(graphPost(postId));

    await runQueue(processingMessage(postId));

    expect(graphFetch).toHaveBeenCalledOnce();
    expect(await getProcessingRow(postId)).toMatchObject({ status: "ready", fetch_attempts: 2 });
  });

  it("does not let a slow stale Graph response overwrite the result of a recovered claim", async () => {
    const postId = `${PAGE_ID}_stale_response`;
    await addInboxRow(postId);
    let resolveFirst: ((response: Response) => void) | undefined;
    let graphFetchCalls = 0;
    const graphFetch = vi.fn(() => {
      graphFetchCalls += 1;
      if (graphFetchCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify(graphPost(postId, { message: "Current result" }))));
    });
    vi.stubGlobal("fetch", graphFetch);

    const firstProcessing = runQueue(processingMessage(postId));
    await vi.waitFor(() => expect(graphFetch).toHaveBeenCalledOnce());
    await env.DB.prepare(
      "UPDATE post_inbox SET updated_at = '2000-01-01T00:00:00.000Z' WHERE page_id = ? AND post_id = ?",
    )
      .bind(PAGE_ID, postId)
      .run();

    await runQueue(processingMessage(postId));
    resolveFirst!(new Response(JSON.stringify(graphPost(postId, { message: "Stale result" }))));
    await firstProcessing;

    expect(graphFetch).toHaveBeenCalledTimes(2);
    expect(await getProcessingRow(postId)).toMatchObject({
      status: "ready",
      fetch_attempts: 2,
      normalized_message: `Current result\nhttps://www.facebook.com/DavaoDeFiCommunity/posts/${encodeURIComponent(postId)}`,
    });
  });

  it("holds Graph authorization failures without logging provider response bodies", async () => {
    const postId = `${PAGE_ID}_graph_auth`;
    const graphFetch = stubGraph({ error: { message: "sensitive token diagnostic" } }, 401);
    const errorLog = vi.spyOn(console, "error");
    const warningLog = vi.spyOn(console, "warn");
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({ status: "held", last_error_code: "graph_authorization" });
    expect(graphFetch).toHaveBeenCalledOnce();
    expect(errorLog).not.toHaveBeenCalled();
    expect(warningLog).not.toHaveBeenCalled();
  });

  it("schedules rate-limited fetches using the longer Retry-After deadline", async () => {
    const postId = `${PAGE_ID}_rate_limited`;
    stubGraph({ error: { message: "rate limited" } }, 429, { "retry-after": "120" });
    await addInboxRow(postId);
    const startedAt = Date.now();

    await runQueue(processingMessage(postId));

    const row = await getProcessingRow(postId);
    expect(row?.status).toBe("pending");
    expect(row?.last_error_code).toBe("graph_rate_limited");
    expect(row?.fetch_attempts).toBe(1);
    expect(Date.parse(String(row?.next_fetch_at))).toBeGreaterThanOrEqual(startedAt + 119_000);
  });

  it("does not follow Graph redirects and still processes normal responses", async () => {
    const redirectPostId = `${PAGE_ID}_redirect_rejected`;
    const normalPostId = `${PAGE_ID}_normal_after_redirect`;
    const graphFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      if (String(input).includes(encodeURIComponent(redirectPostId))) {
        return new Response(null, { status: 302, headers: { location: "https://attacker.example/" } });
      }
      return new Response(JSON.stringify(graphPost(normalPostId)), { status: 200 });
    });
    vi.stubGlobal("fetch", graphFetch);
    await addInboxRow(redirectPostId);

    const redirectedMessage = processingMessage(redirectPostId);
    await runQueue(redirectedMessage);

    expect(redirectedMessage.ack).toHaveBeenCalledOnce();
    expect(graphFetch).toHaveBeenCalledOnce();
    expect(await getProcessingRow(redirectPostId)).toMatchObject({
      status: "held",
      hold_reason: "graph_request_rejected",
      last_error_code: "graph_http_302",
    });

    await addInboxRow(normalPostId);
    const normalMessage = processingMessage(normalPostId);
    await runQueue(normalMessage);

    expect(normalMessage.ack).toHaveBeenCalledOnce();
    expect(graphFetch).toHaveBeenCalledTimes(2);
    expect(await getProcessingRow(normalPostId)).toMatchObject({ status: "ready" });
  });

  it.each([
    { name: "a server error", status: 503, errorCode: "graph_server_error" },
    { name: "a missing post", status: 404, errorCode: "graph_http_404" },
  ])("records a safe error code and retry policy for $name", async ({ status, errorCode }) => {
    const postId = `${PAGE_ID}_http_${status}`;
    stubGraph({ error: { message: "provider detail is not persisted" } }, status);
    await addInboxRow(postId);

    await runQueue(processingMessage(postId));

    expect(await getProcessingRow(postId)).toMatchObject({ last_error_code: errorCode, fetch_attempts: 1 });
  });

  it("leaves a pending row with a retry deadline when the Page access token is not configured", async () => {
    const postId = `${PAGE_ID}_no_page_token`;
    const noTokenEnv = { ...processingEnv, META_PAGE_ACCESS_TOKEN: undefined } as unknown as WorkerEnv;
    const message = processingMessage(postId);
    const graphFetch = stubGraph(graphPost(postId));
    await addInboxRow(postId);

    await queueWorker.queue!({ queue: PROCESSING_QUEUE_NAME, messages: [message] }, noTokenEnv);

    const row = await getProcessingRow(postId);
    expect(row).toMatchObject({ status: "pending", last_error_code: "graph_token_missing", fetch_attempts: 0 });
    expect(row?.next_fetch_at).toBeTruthy();
    expect(graphFetch).not.toHaveBeenCalled();
  });
});
