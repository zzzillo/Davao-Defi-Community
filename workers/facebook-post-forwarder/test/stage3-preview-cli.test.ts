import { describe, expect, it } from "vitest";
import { isPreviewSuccess, isTelegramEndpointReady } from "../tools/stage3-preview/contract.mjs";

const ready = (headline: unknown = "A valid factual headline") => ({
  ok: true,
  result: { status: "ready", headline, requests: 1 },
});

describe("Stage 3 preview CLI success contract", () => {
  it("accepts a successful validation only with a usable ready headline", () => {
    expect(isPreviewSuccess("validate", 200, ready())).toBe(true);
  });

  it.each([
    ["API auth failure", { ok: true, result: { status: "held", safeReason: "gemini_api_auth", requests: 1 } }],
    ["held uncertainty", { ok: true, result: { status: "held", safeReason: "gemini_network_uncertain", requests: 1 } }],
    ["needs image", { ok: true, result: { status: "needs_image", requests: 1 } }],
    ["needs review", { ok: true, result: { status: "needs_review", requests: 1 } }],
    ["empty result", { ok: true }],
    ["ready without headline", { ok: true, result: { status: "ready", requests: 1 } }],
    ["ready with empty headline", ready("   ")],
    ["ready with multiline headline", ready("Headline\ncontinued")],
    ["ready headline over limit", ready("h".repeat(121))],
    ["non-success HTTP status", ready()],
    ["zero generation requests", { ok: true, result: { status: "ready", headline: "A headline", requests: 0 } }],
  ])("rejects %s", (_label, body) => {
    const status = _label === "non-success HTTP status" ? 502 : 200;
    expect(isPreviewSuccess("validate", status, body)).toBe(false);
  });

  it("accepts a confirmed webhook registration", () => {
    expect(isPreviewSuccess("set-webhook", 200, {
      ok: true, registered: true, messageUpdatesEnabled: true,
    })).toBe(true);
  });

  it("requires the exact production 405 with POST in the Allow method list", () => {
    expect(isTelegramEndpointReady(405, "POST")).toBe(true);
    expect(isTelegramEndpointReady(405, "GET, POST")).toBe(true);
    expect(isTelegramEndpointReady(200, "POST")).toBe(false);
    expect(isTelegramEndpointReady(405, null)).toBe(false);
    expect(isTelegramEndpointReady(405, "GET, POSTX")).toBe(false);
  });
});
