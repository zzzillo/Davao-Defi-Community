import { afterEach, describe, expect, it, vi } from "vitest";
import { requestGemini } from "../src/gemini-client";
import { quotaCooldownDeadline } from "../src/telegram-review";

describe("Gemini quota guidance", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns a bounded Retry-After header without exposing provider text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("private provider detail", {
      status: 429,
      headers: { "retry-after": "120" },
    })));

    const result = await requestGemini(
      { GEMINI_API_KEY: "test-key" },
      { frozen_caption: "A caption", frozen_image_uri: null },
      false,
    );

    expect(result).toEqual({ error: "gemini_api_quota", retryAfterSeconds: 120 });
    expect(JSON.stringify(result)).not.toContain("private provider detail");
  });

  it("reads only the structured Google retry duration when no header is present", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: {
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "18.5s" }],
      },
    }), { status: 429, headers: { "content-type": "application/json" } })));

    const result = await requestGemini(
      { GEMINI_API_KEY: "test-key" },
      { frozen_caption: "A caption", frozen_image_uri: null },
      false,
    );

    expect(result).toEqual({ error: "gemini_api_quota", retryAfterSeconds: 19 });
  });

  it("preserves long valid RetryInfo durations and rounds fractional nanoseconds upward", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { details: [{ retryDelay: "100000000.000000001s" }] },
    }), { status: 429, headers: { "content-type": "application/json" } })));

    const result = await requestGemini(
      { GEMINI_API_KEY: "test-key" },
      { frozen_caption: "A caption", frozen_image_uri: null },
      false,
    );

    expect(result).toEqual({ error: "gemini_api_quota", retryAfterSeconds: 100000001 });
  });

  it("preserves valid Google retry deadlines longer than the queue delay cap", () => {
    const now = Date.UTC(2026, 0, 1);
    const deadline = quotaCooldownDeadline(48 * 60 * 60, now);

    expect(deadline).toBe(now + 48 * 60 * 60 * 1000);
    expect(quotaCooldownDeadline(100_000_001, now)).toBe(now + 100_000_001 * 1000);
  });
});
