import { afterEach, describe, expect, it, vi } from "vitest";
import previewWorker from "../tools/stage3-preview/worker";

const PAGE_ID = "104847879058768";
const POST_ID = "104847879058768_1139944915548652";
const NONCE = "01234567890123456789012345678901";
const IMAGE_URI = "https://scontent.fbcdn.net/stage3-image.jpg";
const PUBLIC_WORKER_URL = "https://ddc-facebook-forwarder.pzypzy321.workers.dev";

function previewEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    FACEBOOK_PAGE_ID: PAGE_ID,
    AI_HEADLINES_ENABLED: "true",
    GEMINI_FREE_TIER_VERIFIED: "true",
    META_PAGE_ACCESS_TOKEN: "preview-meta-token",
    GEMINI_API_KEY: "preview-gemini-key",
    TELEGRAM_BOT_TOKEN: "123456:preview-token",
    TELEGRAM_WEBHOOK_SECRET: "preview_webhook_secret_123",
    STAGE3_PREVIEW_NONCE: NONCE,
    ...overrides,
  };
}

function request(path: string, method = "POST", authorized = true, endpointVerified = false): Request {
  return new Request(`https://preview.invalid${path}`, {
    method,
    headers: {
      ...(authorized ? { "x-stage3-preview-nonce": NONCE } : {}),
      ...(endpointVerified ? { "x-stage3-production-endpoint-verified": "1" } : {}),
    },
  });
}

function graphResponse(overrides: Record<string, unknown> = {}) {
  return Response.json({
    id: POST_ID,
    message: "A public caption that stays private in the preview result.",
    permalink_url: "https://www.facebook.com/DavaoDeFiCommunity/posts/1139944915548652",
    from: { id: PAGE_ID },
    is_published: true,
    created_time: "2026-12-02T10:00:00+0000",
    attachments: {
      data: [{
        media_type: "album",
        subattachments: { data: [{ media: { image: { src: IMAGE_URI, width: 1200, height: 800 } } }] },
      }],
    },
    ...overrides,
  });
}

function geminiResponse(status: "ready" | "needs_image", headline?: string): Response {
  return Response.json({
    candidates: [{
      finishReason: "STOP",
      content: { parts: [{ text: JSON.stringify({ status, ...(headline ? { headline } : {}) }) }] },
    }],
    usageMetadata: { promptTokenCount: 123, candidatesTokenCount: 18, thoughtsTokenCount: 4 },
  });
}

describe("isolated Stage 3 preview harness", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("requires the generated preview nonce before provider access", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/validate", "POST", false), previewEnv() as never);

    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checks the existing Graph sample and makes caption first, then at most one image request", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith("https://graph.facebook.com/")) return graphResponse();
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        return calls.filter((call) => call.url.startsWith("https://generativelanguage.googleapis.com/")).length === 1
          ? geminiResponse("needs_image")
          : geminiResponse("ready", "Community members discuss the proposal");
      }
      throw new Error("unexpected preview fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/validate"), previewEnv() as never);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true });
    const graphCall = calls[0]!;
    const modelCalls = calls.filter((call) => call.url.startsWith("https://generativelanguage.googleapis.com/"));
    const firstModelBody = JSON.parse(String(modelCalls[0]!.init?.body)) as { contents: Array<{ parts: Array<Record<string, unknown>> }> };
    const secondModelBody = JSON.parse(String(modelCalls[1]!.init?.body)) as { contents: Array<{ parts: Array<Record<string, unknown>> }> };

    expect(response.status).toBe(200);
    expect(new URL(graphCall.url).pathname).toBe(`/v27.0/${POST_ID}`);
    expect(new URL(graphCall.url).searchParams.get("fields")).toContain("subattachments.limit(1)");
    expect(modelCalls).toHaveLength(2);
    expect((firstModelBody.contents[0]!.parts[1] ?? {}).fileData).toBeUndefined();
    expect(secondModelBody.contents[0]!.parts[1]).toEqual({ fileData: { mimeType: "image/jpeg", fileUri: IMAGE_URI } });
    expect(body).toMatchObject({
      ok: true,
      source: { captionCodePoints: expect.any(Number), imageState: "available" },
      result: { status: "ready", requests: 2, headline: "Community members discuss the proposal",
        usage: { caption: { promptTokens: 123 }, image: { promptTokens: 123 } } },
    });
    const rendered = JSON.stringify(body);
    expect(rendered).not.toContain("public caption");
    expect(rendered).not.toContain(IMAGE_URI);
    expect(rendered).not.toContain("preview-meta-token");
    expect(rendered).not.toContain("preview-gemini-key");
  });

  it("uses one direct image request when the existing post has an empty caption", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith("https://graph.facebook.com/")) return graphResponse({ message: "" });
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        return geminiResponse("ready", "Residents meet for a community event");
      }
      throw new Error("unexpected preview fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/validate"), previewEnv() as never);
    const body = await response.json() as Record<string, unknown>;
    const modelCalls = calls.filter((call) => call.url.startsWith("https://generativelanguage.googleapis.com/"));
    const modelBody = JSON.parse(String(modelCalls[0]!.init?.body)) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
    };

    expect(response.status).toBe(200);
    expect(modelCalls).toHaveLength(1);
    expect(modelBody.contents[0]!.parts[1]).toEqual({ fileData: { mimeType: "image/jpeg", fileUri: IMAGE_URI } });
    expect(body).toMatchObject({
      ok: true,
      source: { captionCodePoints: 0, imageState: "available" },
      result: { status: "ready", requests: 1, headline: "Residents meet for a community event",
        usage: { caption: null, image: { promptTokens: 123 } } },
    });
  });

  it("returns a diagnostic failure for an empty caption without a valid image", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://graph.facebook.com/")) {
        return graphResponse({ message: "", attachments: { data: [] } });
      }
      throw new Error("Gemini must not be called without an image");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/validate"), previewEnv() as never);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      ok: false,
      stage: "empty_caption_without_validated_image",
      result: { status: "needs_review", requests: 0 },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("downgrades image-ready output with an invalid headline to needs_review", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://graph.facebook.com/")) return graphResponse();
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        return calls.filter((call) => call.startsWith("https://generativelanguage.googleapis.com/")).length === 1
          ? geminiResponse("needs_image")
          : geminiResponse("ready", "Headline\nwith a line break");
      }
      throw new Error("unexpected preview fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/validate"), previewEnv() as never);

    expect(await response.json()).toMatchObject({
      ok: true,
      result: { status: "needs_review", requests: 2 },
    });
  });

  it("returns held after an uncertain caption request without repeating it", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://graph.facebook.com/")) return graphResponse();
      throw new Error("provider outcome uncertain");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/validate"), previewEnv() as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      result: { status: "held", safeReason: "gemini_network_uncertain", requests: 1 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses an existing different Telegram webhook without changing it", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/getWebhookInfo")) {
        return Response.json({ ok: true, result: { url: "https://example.invalid/other", allowed_updates: ["message"] } });
      }
      throw new Error("unexpected Telegram call");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/set-webhook", "POST", true, true), previewEnv() as never);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ stage: "telegram_webhook_already_configured" });
    expect(fetchMock.mock.calls.map(([input]) => String(input))).not.toContain("deleteWebhook");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("requires the nonce-protected local production endpoint preflight before Telegram calls", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/set-webhook"), previewEnv() as never);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, stage: "telegram_endpoint_not_verified" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not trust the endpoint marker without the generated nonce", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(
      request("/_stage3/set-webhook", "POST", false, true),
      previewEnv() as never,
    );

    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sets only the fixed production webhook with message updates and no pending-update drop", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let configuredUrl = "";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === `${PUBLIC_WORKER_URL}/webhooks/telegram`) {
        return new Response(null, { status: 405, headers: { allow: "POST" } });
      }
      if (url.endsWith("/getWebhookInfo")) {
        return Response.json({ ok: true, result: { url: configuredUrl, allowed_updates: configuredUrl ? ["message"] : [] } });
      }
      if (url.endsWith("/setWebhook")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        configuredUrl = String(body.url);
        return Response.json({ ok: true, result: true });
      }
      throw new Error("unexpected Telegram call");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await previewWorker.fetch(request("/_stage3/set-webhook", "POST", true, true), previewEnv() as never);
    const setCall = calls.find((call) => call.url.endsWith("/setWebhook"))!;
    const setBody = JSON.parse(String(setCall.init?.body)) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, registered: true, messageUpdatesEnabled: true });
    expect(setBody).toMatchObject({
      url: `${PUBLIC_WORKER_URL}/webhooks/telegram`,
      allowed_updates: ["message"],
    });
    expect(setBody).not.toHaveProperty("drop_pending_updates");
    expect(calls.some((call) => call.url.includes("deleteWebhook"))).toBe(false);
  });
});
