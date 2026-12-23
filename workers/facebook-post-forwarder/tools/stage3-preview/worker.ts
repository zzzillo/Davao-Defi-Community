import { freezeCaption, validateMetaImageUri } from "../../src/ai-headline-input";
import { requestGemini, validHeadline } from "../../src/gemini-client";

const PAGE_ID = "104847879058768";
const POST_ID = "104847879058768_1139944915548652";
const GRAPH_API_VERSION = "v27.0";
const GRAPH_API_ORIGIN = "https://graph.facebook.com";
const PUBLIC_WORKER_URL = "https://ddc-facebook-forwarder.pzypzy321.workers.dev";
const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
const MAX_GRAPH_RESPONSE_BYTES = 1_000_000;
const MAX_TELEGRAM_RESPONSE_BYTES = 65_536;

interface PreviewEnvironment {
  FACEBOOK_PAGE_ID?: string;
  META_PAGE_ACCESS_TOKEN?: string;
  AI_HEADLINES_ENABLED?: string;
  GEMINI_FREE_TIER_VERIFIED?: string;
  GEMINI_API_KEY?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  STAGE3_PREVIEW_NONCE?: string;
}

interface ImageReference {
  uri: string | null;
  state: "available" | "missing" | "invalid";
}

interface Usage {
  promptTokens: number | null;
  outputTokens: number | null;
  thoughtTokens: number | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

function authorized(request: Request, env: PreviewEnvironment): boolean {
  const expected = env.STAGE3_PREVIEW_NONCE;
  const supplied = request.headers.get("x-stage3-preview-nonce") ?? "";
  return typeof expected === "string" && expected.length >= 32 && constantTimeEqual(expected, supplied);
}

async function boundedJson(response: Response, maximumBytes: number): Promise<unknown | null> {
  try {
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

function firstImageReference(attachments: unknown): ImageReference {
  if (!isObject(attachments) || !Array.isArray(attachments.data)) {
    return { uri: null, state: "missing" };
  }
  for (const attachment of attachments.data) {
    if (!isObject(attachment)) continue;
    const media = isObject(attachment.media) ? attachment.media : null;
    const image = media && isObject(media.image) ? media.image : null;
    if (typeof image?.src === "string") {
      const uri = validateMetaImageUri(image.src);
      return uri ? { uri, state: "available" } : { uri: null, state: "invalid" };
    }
    const subattachments = isObject(attachment.subattachments) && Array.isArray(attachment.subattachments.data)
      ? attachment.subattachments.data
      : [];
    const first = subattachments.find(isObject);
    const subMedia = first && isObject(first.media) ? first.media : null;
    const subImage = subMedia && isObject(subMedia.image) ? subMedia.image : null;
    if (typeof subImage?.src === "string") {
      const uri = validateMetaImageUri(subImage.src);
      return uri ? { uri, state: "available" } : { uri: null, state: "invalid" };
    }
  }
  return { uri: null, state: "missing" };
}

function validFacebookPermalink(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "www.facebook.com" &&
      !url.port && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

async function validateGraphSample(env: PreviewEnvironment): Promise<Response> {
  if (env.AI_HEADLINES_ENABLED !== "true" || env.GEMINI_FREE_TIER_VERIFIED !== "true" ||
      env.FACEBOOK_PAGE_ID !== PAGE_ID || !env.META_PAGE_ACCESS_TOKEN || !env.GEMINI_API_KEY) {
    return json({ ok: false, stage: "preview_gates_not_ready" }, 503);
  }

  const fields = "id,message,permalink_url,from{id},is_published,created_time,status_type,attachments{media_type,type,media{image{src,width,height}},subattachments.limit(1){media{image{src,width,height}}}}";
  const url = new URL(`${GRAPH_API_ORIGIN}/${GRAPH_API_VERSION}/${encodeURIComponent(POST_ID)}`);
  url.searchParams.set("fields", fields);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json", authorization: `Bearer ${env.META_PAGE_ACCESS_TOKEN}` },
    });
  } catch {
    return json({ ok: false, stage: "graph_request_uncertain" }, 502);
  }
  if (!response.ok || response.status >= 300) return json({ ok: false, stage: "graph_request_rejected" }, 502);
  const graph = await boundedJson(response, MAX_GRAPH_RESPONSE_BYTES);
  if (!isObject(graph)) return json({ ok: false, stage: "graph_response_invalid" }, 502);

  const ownershipValid = graph.id === POST_ID && isObject(graph.from) && graph.from.id === PAGE_ID;
  const publicationValid = graph.is_published === true;
  const timeValid = typeof graph.created_time === "string" && Number.isFinite(Date.parse(graph.created_time));
  const permalinkValid = validFacebookPermalink(graph.permalink_url);
  if (!ownershipValid || !publicationValid || !timeValid || !permalinkValid) {
    return json({ ok: false, stage: "graph_sample_validation_failed" }, 422);
  }

  const caption = freezeCaption(graph.message);
  const image = firstImageReference(graph.attachments);
  if (!caption) {
    if (image.state !== "available" || !image.uri) {
      return json({
        ok: false,
        stage: "empty_caption_without_validated_image",
        graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
        source: { captionCodePoints: 0, imageState: image.state },
        result: { status: "needs_review", requests: 0, usage: { caption: null, image: null } },
      }, 422);
    }

    let imageOnlyResult;
    try {
      imageOnlyResult = await requestGemini(env, { frozen_caption: "", frozen_image_uri: image.uri }, true);
    } catch {
      return json({
        ok: true,
        graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
        source: { captionCodePoints: 0, imageState: image.state },
        result: { status: "held", safeReason: "gemini_request_uncertain", requests: 1,
          usage: { caption: null, image: null } },
      });
    }
    if ("error" in imageOnlyResult) {
      return json({
        ok: true,
        graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
        source: { captionCodePoints: 0, imageState: image.state },
        result: { status: "held", safeReason: imageOnlyResult.error, requests: 1,
          usage: { caption: null, image: null } },
      });
    }
    const headline = imageOnlyResult.status === "ready" ? validHeadline(imageOnlyResult.headline ?? "") : null;
    return json({
      ok: true,
      graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
      source: { captionCodePoints: 0, imageState: image.state },
      result: {
        status: headline ? "ready" : "needs_review",
        ...(headline ? { headline } : {}),
        requests: 1,
        usage: { caption: null, image: {
          promptTokens: imageOnlyResult.promptTokens,
          outputTokens: imageOnlyResult.outputTokens,
          thoughtTokens: imageOnlyResult.thoughtTokens,
        } },
      },
    });
  }

  const input = { frozen_caption: caption, frozen_image_uri: image.uri };
  let captionResult;
  try {
    captionResult = await requestGemini(env, input, false);
  } catch {
    return json({ ok: false, stage: "gemini_request_uncertain", requests: 1 }, 502);
  }
  if ("error" in captionResult) {
    return json({
      ok: true,
      graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
      source: { captionCodePoints: Array.from(caption).length, imageState: image.state },
      result: { status: "held", safeReason: captionResult.error, requests: 1, usage: { caption: null, image: null } },
    });
  }

  const captionUsage: Usage = {
    promptTokens: captionResult.promptTokens,
    outputTokens: captionResult.outputTokens,
    thoughtTokens: captionResult.thoughtTokens,
  };
  if (captionResult.status === "ready") {
    const headline = validHeadline(captionResult.headline ?? "");
    return json({
      ok: true,
      graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
      source: { captionCodePoints: Array.from(caption).length, imageState: image.state },
      result: { status: headline ? "ready" : "needs_review", ...(headline ? { headline } : {}), requests: 1,
        usage: { caption: captionUsage, image: null } },
    });
  }
  if (captionResult.status !== "needs_image" || image.state !== "available" || !image.uri) {
    return json({
      ok: true,
      graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
      source: { captionCodePoints: Array.from(caption).length, imageState: image.state },
      result: { status: captionResult.status, requests: 1, usage: { caption: captionUsage, image: null } },
    });
  }

  let imageResult;
  try {
    imageResult = await requestGemini(env, input, true);
  } catch {
    return json({
      ok: true,
      graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
      source: { captionCodePoints: Array.from(caption).length, imageState: image.state },
      result: { status: "held", safeReason: "gemini_request_uncertain", requests: 2,
        usage: { caption: captionUsage, image: null } },
    });
  }
  if ("error" in imageResult) {
    return json({
      ok: true,
      graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
      source: { captionCodePoints: Array.from(caption).length, imageState: image.state },
      result: { status: "held", safeReason: imageResult.error, requests: 2,
        usage: { caption: captionUsage, image: null } },
    });
  }
  const imageUsage: Usage = {
    promptTokens: imageResult.promptTokens,
    outputTokens: imageResult.outputTokens,
    thoughtTokens: imageResult.thoughtTokens,
  };
  const headline = imageResult.status === "ready" ? validHeadline(imageResult.headline ?? "") : null;
  return json({
    ok: true,
    graph: { fieldsValid: true, ownershipValid, publicationValid, timeValid, permalinkValid },
    source: { captionCodePoints: Array.from(caption).length, imageState: image.state },
    result: { status: headline ? "ready" : imageResult.status === "ready" ? "needs_review" : imageResult.status,
      ...(headline ? { headline } : {}), requests: 2, usage: { caption: captionUsage, image: imageUsage } },
  });
}

async function telegramJson(env: PreviewEnvironment, method: string, body?: unknown): Promise<unknown | null> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) return null;
  let response: Response;
  try {
    response = await fetch(`${TELEGRAM_API_ORIGIN}/bot${token}/${method}`, {
      method: body === undefined ? "GET" : "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: body === undefined ? { accept: "application/json" } : {
        accept: "application/json", "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    return null;
  }
  if (!response.ok || response.status >= 300) return null;
  return boundedJson(response, MAX_TELEGRAM_RESPONSE_BYTES);
}

function telegramWebhookState(value: unknown): { url: string; allowedUpdates: string[] } | null {
  if (!isObject(value) || value.ok !== true || !isObject(value.result) ||
      typeof value.result.url !== "string") return null;
  const updates = value.result.allowed_updates;
  return { url: value.result.url, allowedUpdates: Array.isArray(updates)
    ? updates.filter((item): item is string => typeof item === "string")
    : [] };
}

async function registerTelegramWebhook(env: PreviewEnvironment, productionEndpointVerified: boolean): Promise<Response> {
  if (!productionEndpointVerified) return json({ ok: false, stage: "telegram_endpoint_not_verified" }, 409);
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET)) {
    return json({ ok: false, stage: "telegram_secrets_missing" }, 503);
  }

  const current = telegramWebhookState(await telegramJson(env, "getWebhookInfo"));
  if (!current) return json({ ok: false, stage: "telegram_webhook_info_unavailable" }, 502);
  if (current.url && current.url !== `${PUBLIC_WORKER_URL}/webhooks/telegram`) {
    return json({ ok: false, stage: "telegram_webhook_already_configured" }, 409);
  }
  if (current.url === `${PUBLIC_WORKER_URL}/webhooks/telegram` && current.allowedUpdates.includes("message")) {
    return json({ ok: true, registered: true, alreadyConfigured: true, messageUpdatesEnabled: true });
  }

  const registration = await telegramJson(env, "setWebhook", {
    url: `${PUBLIC_WORKER_URL}/webhooks/telegram`,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message"],
  });
  if (!isObject(registration) || registration.ok !== true) {
    return json({ ok: false, stage: "telegram_webhook_registration_failed" }, 502);
  }
  const verified = telegramWebhookState(await telegramJson(env, "getWebhookInfo"));
  const expectedUrl = `${PUBLIC_WORKER_URL}/webhooks/telegram`;
  const confirmed = verified?.url === expectedUrl && verified.allowedUpdates.includes("message");
  return json({ ok: confirmed, registered: confirmed, alreadyConfigured: false, messageUpdatesEnabled: confirmed }, confirmed ? 200 : 502);
}

export default {
  async fetch(request: Request, env: PreviewEnvironment): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/_stage3/health" && url.pathname !== "/_stage3/validate" &&
        url.pathname !== "/_stage3/set-webhook") return new Response("Not Found", { status: 404 });
    if (!authorized(request, env)) return json({ ok: false }, 401);
    if (url.pathname === "/_stage3/health" && request.method === "GET") return json({ ok: true });
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
    if (url.pathname === "/_stage3/validate") return validateGraphSample(env);
    if (url.pathname === "/_stage3/set-webhook") {
      const endpointVerified = request.headers.get("x-stage3-production-endpoint-verified") === "1";
      return registerTelegramWebhook(env, endpointVerified);
    }
    return new Response("Not Found", { status: 404 });
  },
};
