import { processQueueBatch } from "./post-processing";
import { privacyPolicyResponse } from "./privacy-policy";
import { processFailedQueueBatch, runScheduledRecovery } from "./recovery";
import { sendTelegramReviewAlert, handleTelegramReviewWebhook, type TelegramReviewQueueMessage } from "./telegram-review";

const MAX_WEBHOOK_BYTES = 2_000_000;
const MAX_WEBHOOK_CHANGES = 1_000;
const D1_STATEMENT_CHUNK_SIZE = 50;
const QUEUE_SEND_BATCH_SIZE = 100;

const POST_LIKE_ITEMS = new Set([
  "post",
  "status",
  "photo",
  "picture",
  "link",
  "video",
  "album",
  "photo-album",
]);
const POST_LIKE_VERBS = new Set(["add", "edit", "edited", "update"]);

interface InboxCandidate {
  pageId: string;
  postId: string;
  verb: string;
  item: string;
  receivedAt: string;
  lastWebhookIsPublished: number | null;
}

interface ProcessingMessage {
  pageId: string;
  postId: string;
}

export type WorkerEnv = Omit<
  Cloudflare.Env,
  | "FACEBOOK_PAGE_ID"
  | "DELIVERY_ENABLED"
  | "DELIVERY_MODE"
  | "AI_HEADLINES_ENABLED"
  | "GEMINI_FREE_TIER_VERIFIED"
> & {
  FACEBOOK_PAGE_ID: string;
  META_APP_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  ACTIVATION_CUTOFF_UTC?: string;
  DELIVERY_ENABLED?: string;
  DELIVERY_MODE?: string;
  AI_HEADLINES_ENABLED?: string;
  GEMINI_FREE_TIER_VERIFIED?: string;
  GEMINI_API_KEY?: string;
  TEST_POST_IDS?: string;
  DISCORD_WEBHOOK_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
};

function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

function textResponse(value: string, status = 200): Response {
  return new Response(value, {
    status,
    headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
  });
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

function decodeHex(value: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(value)) return null;
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function hasValidSignature(
  rawBody: Uint8Array,
  header: string | null,
  appSecret: string,
): Promise<boolean> {
  const suppliedHex = header?.match(/^sha256=([0-9a-f]{64})$/i)?.[1];
  if (!suppliedHex) return false;
  const supplied = decodeHex(suppliedHex);
  if (!supplied) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array(rawBody)));
  return equalBytes(expected, supplied);
}

async function readRawBody(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_WEBHOOK_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectCandidates(
  parsed: unknown,
  allowedPageId: string,
  receivedAt: string,
): InboxCandidate[] | null {
  if (!isObject(parsed) || parsed.object !== "page" || !Array.isArray(parsed.entry)) return null;

  let changeCount = 0;
  const candidates = new Map<string, InboxCandidate>();

  for (const entry of parsed.entry) {
    if (!isObject(entry) || !Array.isArray(entry.changes)) continue;

    for (const change of entry.changes) {
      changeCount += 1;
      if (changeCount > MAX_WEBHOOK_CHANGES) return null;
      if (typeof entry.id !== "string" || entry.id !== allowedPageId) continue;
      if (!isObject(change) || change.field !== "feed" || !isObject(change.value)) continue;

      const { item, verb, post_id: postId } = change.value;
      if (
        typeof item !== "string" ||
        typeof verb !== "string" ||
        typeof postId !== "string" ||
        postId.length === 0 ||
        postId.length > 512 ||
        !POST_LIKE_ITEMS.has(item) ||
        !POST_LIKE_VERBS.has(verb)
      ) {
        continue;
      }

      const postMetadata = isObject(change.value.post) ? change.value.post : null;
      const publishedValue =
        typeof postMetadata?.is_published === "boolean"
          ? postMetadata.is_published
          : typeof change.value.is_published === "boolean"
            ? change.value.is_published
            : typeof change.value.published === "boolean"
              ? change.value.published
              : null;

      const candidate: InboxCandidate = {
        pageId: allowedPageId,
        postId,
        verb,
        item,
        receivedAt,
        lastWebhookIsPublished: publishedValue === null ? null : Number(publishedValue),
      };
      candidates.set(`${allowedPageId}:${postId}`, candidate);
    }
  }

  return [...candidates.values()];
}

async function persistCandidates(db: D1Database, candidates: InboxCandidate[]): Promise<void> {
  for (let offset = 0; offset < candidates.length; offset += D1_STATEMENT_CHUNK_SIZE) {
    const chunk = candidates.slice(offset, offset + D1_STATEMENT_CHUNK_SIZE);
    const statements = chunk.map((candidate) =>
      db
        .prepare(
          `INSERT INTO post_inbox (
            page_id, post_id, status, received_at, last_received_at,
            last_webhook_verb, last_webhook_item, last_webhook_is_published, created_at, updated_at
          ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(page_id, post_id) DO UPDATE SET
            last_received_at = excluded.last_received_at,
            last_webhook_verb = excluded.last_webhook_verb,
            last_webhook_item = excluded.last_webhook_item,
            last_webhook_is_published = excluded.last_webhook_is_published,
            webhook_revision = post_inbox.webhook_revision + 1,
            status = CASE
              WHEN post_inbox.status = 'held' AND post_inbox.hold_reason = 'unpublished'
                AND excluded.last_webhook_verb IN ('edit', 'edited', 'update') THEN 'pending'
              ELSE post_inbox.status
            END,
            next_fetch_at = CASE
              WHEN post_inbox.status = 'held' AND post_inbox.hold_reason = 'unpublished'
                AND excluded.last_webhook_verb IN ('edit', 'edited', 'update') THEN NULL
              ELSE post_inbox.next_fetch_at
            END,
            hold_reason = CASE
              WHEN post_inbox.status = 'held' AND post_inbox.hold_reason = 'unpublished'
                AND excluded.last_webhook_verb IN ('edit', 'edited', 'update') THEN NULL
              ELSE post_inbox.hold_reason
            END,
            updated_at = excluded.updated_at`,
        )
        .bind(
          candidate.pageId,
          candidate.postId,
          candidate.receivedAt,
          candidate.receivedAt,
          candidate.verb,
          candidate.item,
          candidate.lastWebhookIsPublished,
          candidate.receivedAt,
          candidate.receivedAt,
        ),
    );
    await db.batch(statements);
  }
}

async function enqueueCandidates(
  queue: Queue<ProcessingMessage>,
  candidates: InboxCandidate[],
): Promise<void> {
  const messages = candidates.map(({ pageId, postId }) => ({ body: { pageId, postId } }));
  for (let offset = 0; offset < messages.length; offset += QUEUE_SEND_BATCH_SIZE) {
    await queue.sendBatch(messages.slice(offset, offset + QUEUE_SEND_BATCH_SIZE));
  }
}

async function verifyChallenge(request: Request, env: WorkerEnv): Promise<Response> {
  const verifyToken = env.META_VERIFY_TOKEN;
  if (!verifyToken) return textResponse("Webhook verification is not configured", 503);

  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const suppliedToken = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  if (mode !== "subscribe" || !suppliedToken || challenge === null || challenge.length === 0) {
    return textResponse("Invalid verification request", 400);
  }

  if (!equalBytes(new TextEncoder().encode(verifyToken), new TextEncoder().encode(suppliedToken))) {
    return textResponse("Forbidden", 403);
  }
  return textResponse(challenge);
}

async function handleWebhookPost(request: Request, env: WorkerEnv): Promise<Response> {
  const appSecret = env.META_APP_SECRET;
  const allowedPageId = env.FACEBOOK_PAGE_ID;
  if (!appSecret || !/^\d+$/.test(allowedPageId)) {
    return jsonResponse({ error: "Webhook ingress is not configured" }, 503);
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_WEBHOOK_BYTES) {
    return jsonResponse({ error: "Webhook body is too large" }, 413);
  }

  const signatureHeader = request.headers.get("x-hub-signature-256");
  if (!signatureHeader) return jsonResponse({ error: "Invalid webhook signature" }, 401);

  const rawBody = await readRawBody(request);
  if (rawBody === null) return jsonResponse({ error: "Webhook body is too large" }, 413);
  if (!(await hasValidSignature(rawBody, signatureHeader, appSecret))) {
    return jsonResponse({ error: "Invalid webhook signature" }, 401);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return jsonResponse({ error: "Malformed webhook JSON" }, 400);
  }

  const receivedAt = new Date().toISOString();
  const candidates = collectCandidates(parsed, allowedPageId, receivedAt);
  if (!candidates) return jsonResponse({ error: "Malformed or oversized webhook payload" }, 400);

  try {
    await persistCandidates(env.DB, candidates);
  } catch {
    return jsonResponse({ error: "Inbox persistence failed" }, 503);
  }

  try {
    await enqueueCandidates(env.PROCESSING_QUEUE, candidates);
  } catch {
    // D1 is authoritative. Stage 6's scheduled recovery sweep requeues pending inbox rows.
    console.warn("webhook_queue_enqueue_failed");
  }

  return jsonResponse({ accepted: true });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/privacy") {
      if (request.method === "GET" || request.method === "HEAD") {
        return privacyPolicyResponse(request.method);
      }
      return new Response("Method Not Allowed", {
        status: 405,
        headers: {
          allow: "GET, HEAD",
          "cache-control": "no-store",
          "content-type": "text/plain; charset=utf-8",
        },
      });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      try {
        await env.DB.prepare("SELECT 1 AS ok FROM post_inbox LIMIT 0").first();
        return jsonResponse({ ok: true });
      } catch {
        return jsonResponse({ ok: false }, 503);
      }
    }

    if (url.pathname === "/webhooks/meta" && request.method === "GET") {
      return verifyChallenge(request, env);
    }
    if (url.pathname === "/webhooks/meta" && request.method === "POST") {
      return handleWebhookPost(request, env);
    }
    if (url.pathname === "/webhooks/telegram" && request.method === "POST") {
      return handleTelegramReviewWebhook(request, env);
    }
    if (url.pathname === "/health" || url.pathname === "/webhooks/meta" || url.pathname === "/webhooks/telegram") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: url.pathname === "/health" ? "GET" : url.pathname === "/webhooks/meta" ? "GET, POST" : "POST" },
      });
    }
    return textResponse("Not Found", 404);
  },
  async queue(batch: MessageBatch<ProcessingMessage | TelegramReviewQueueMessage>, env: WorkerEnv): Promise<void> {
    if (batch.queue === "ddc-facebook-forwarder-failed") {
      await processFailedQueueBatch(batch.messages as MessageBatch<ProcessingMessage>["messages"], env);
      return;
    }
    const reviewMessages = batch.messages.filter((message) =>
      (message.body as Partial<TelegramReviewQueueMessage>)?.kind === "ai-review-alert",
    );
    for (const message of reviewMessages) {
      const body = message.body as TelegramReviewQueueMessage;
      try {
        if (
          body.kind === "ai-review-alert" && typeof body.pageId === "string" &&
          body.pageId === env.FACEBOOK_PAGE_ID && typeof body.postId === "string" &&
          Number.isSafeInteger(body.reviewVersion) && body.reviewVersion > 0
        ) {
          await sendTelegramReviewAlert(env, body.pageId, body.postId, body.reviewVersion);
        }
        message.ack();
      } catch {
        message.retry({ delaySeconds: 60 });
      }
    }
    const processingMessages = batch.messages.filter((message) =>
      (message.body as Partial<TelegramReviewQueueMessage>)?.kind !== "ai-review-alert",
    );
    if (processingMessages.length > 0) {
      await processQueueBatch({ ...batch, messages: processingMessages } as MessageBatch<ProcessingMessage>, env);
    }
  },
  async scheduled(_controller: ScheduledController, env: WorkerEnv): Promise<void> {
    await runScheduledRecovery(env);
  },
};
