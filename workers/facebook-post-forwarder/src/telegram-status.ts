const MAX_TELEGRAM_MESSAGE_BYTES = 4096;
const MAX_TELEGRAM_RESPONSE_BYTES = 16 * 1024;
const STALE_DELIVERY_MS = 10 * 60_000;
const MAX_PERMALINK_LENGTH = 1024;

interface TelegramStatusEnvironment {
  DB: D1Database;
  FACEBOOK_PAGE_ID?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  DELIVERY_ENABLED?: string;
  DELIVERY_MODE?: string;
  AI_HEADLINES_ENABLED?: string;
  GEMINI_FREE_TIER_VERIFIED?: string;
}

interface LatestCanonicalPost {
  post_id: string;
  status: string;
  canonical_created_time_utc: string;
  canonical_permalink: string | null;
}

interface Counts {
  held_posts: number;
  open_reviews: number;
}

interface DeliveryAttentionRow {
  destination: string;
  status: string;
  count: number;
}

interface UsageTotals {
  caption_requests: number;
  caption_input: number;
  caption_input_unknown: number;
  caption_output: number;
  caption_output_unknown: number;
  caption_thinking: number;
  caption_thinking_unknown: number;
  image_requests: number;
  image_input: number;
  image_input_unknown: number;
  image_output: number;
  image_output_unknown: number;
  image_thinking: number;
  image_thinking_unknown: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBotToken(value: string | undefined): string | null {
  return value && /^\d+:[A-Za-z0-9_-]+$/.test(value) ? value : null;
}

function configuredPrivateChatId(value: string | undefined): string | null {
  if (!value || !/^[1-9]\d{0,15}$/.test(value)) return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? String(numeric) : null;
}

function positiveIntegerString(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9]\d{0,15}$/.test(value)) return value;
  return null;
}

function safeFacebookPermalink(value: string | null): string | null {
  if (!value || value.length > MAX_PERMALINK_LENGTH) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" || url.hostname !== "www.facebook.com" || url.port !== "" ||
      url.username !== "" || url.password !== "" || url.hash !== "" || url.search !== ""
    ) return null;
    return url.href;
  } catch {
    return null;
  }
}

function formatCount(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "unknown";
  return Math.floor(value).toLocaleString("en-US");
}

function formatTokenMetric(total: number, unknownRequests: number): string {
  if (unknownRequests > 0) {
    const unknown = formatCount(unknownRequests);
    return total > 0
      ? `${formatCount(total)} recorded + unknown (${unknown} ${unknownRequests === 1 ? "request" : "requests"})`
      : `unknown (${unknown} ${unknownRequests === 1 ? "request" : "requests"})`;
  }
  return formatCount(total);
}

function formatManilaDate(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "created time unknown";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(timestamp));
}

async function statusSnapshot(env: TelegramStatusEnvironment, pageId: string, now: Date): Promise<string> {
  const staleBefore = new Date(now.getTime() - STALE_DELIVERY_MS).toISOString();
  const [latest, counts, attention, usage] = await Promise.all([
    env.DB.prepare(
      `SELECT post_id, status, canonical_created_time_utc, canonical_permalink
       FROM post_inbox WHERE page_id = ? AND canonical_created_time_utc IS NOT NULL
       ORDER BY canonical_created_time_utc DESC, post_id DESC LIMIT 1`,
    ).bind(pageId).first<LatestCanonicalPost>(),
    env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM post_inbox WHERE page_id = ? AND status = 'held') AS held_posts,
         (SELECT COUNT(*) FROM post_headline_jobs WHERE page_id = ? AND review_status = 'open'
           AND accepted_headline IS NULL AND state IN ('held', 'needs_image', 'needs_review')) AS open_reviews`,
    ).bind(pageId, pageId).first<Counts>(),
    env.DB.prepare(
      `SELECT destination, status, count FROM (
         SELECT destination, status, COUNT(*) AS count FROM post_deliveries
         WHERE page_id = ? AND status IN ('held', 'blocked') GROUP BY destination, status
         UNION ALL
         SELECT destination, 'stale_sending' AS status, COUNT(*) AS count FROM post_deliveries
         WHERE page_id = ? AND status = 'sending' AND updated_at <= ? GROUP BY destination
       )`,
    ).bind(pageId, pageId, staleBefore).all<DeliveryAttentionRow>(),
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(caption_request_count), 0) AS caption_requests,
         COALESCE(SUM(caption_prompt_tokens), 0) AS caption_input,
         COALESCE(SUM(CASE WHEN caption_request_count > 0 AND caption_prompt_tokens IS NULL THEN caption_request_count ELSE 0 END), 0) AS caption_input_unknown,
         COALESCE(SUM(caption_output_tokens), 0) AS caption_output,
         COALESCE(SUM(CASE WHEN caption_request_count > 0 AND caption_output_tokens IS NULL THEN caption_request_count ELSE 0 END), 0) AS caption_output_unknown,
         COALESCE(SUM(caption_thought_tokens), 0) AS caption_thinking,
         COALESCE(SUM(CASE WHEN caption_request_count > 0 AND caption_thought_tokens IS NULL THEN caption_request_count ELSE 0 END), 0) AS caption_thinking_unknown,
         COALESCE(SUM(image_request_count), 0) AS image_requests,
         COALESCE(SUM(image_prompt_tokens), 0) AS image_input,
         COALESCE(SUM(CASE WHEN image_request_count > 0 AND image_prompt_tokens IS NULL THEN image_request_count ELSE 0 END), 0) AS image_input_unknown,
         COALESCE(SUM(image_output_tokens), 0) AS image_output,
         COALESCE(SUM(CASE WHEN image_request_count > 0 AND image_output_tokens IS NULL THEN image_request_count ELSE 0 END), 0) AS image_output_unknown,
         COALESCE(SUM(image_thought_tokens), 0) AS image_thinking,
         COALESCE(SUM(CASE WHEN image_request_count > 0 AND image_thought_tokens IS NULL THEN image_request_count ELSE 0 END), 0) AS image_thinking_unknown
       FROM post_headline_jobs WHERE page_id = ?`,
    ).bind(pageId).first<UsageTotals>(),
  ]);

  const attentionTotals = new Map<string, { held: number; blocked: number; stale: number }>([
    ["discord", { held: 0, blocked: 0, stale: 0 }],
    ["telegram", { held: 0, blocked: 0, stale: 0 }],
  ]);
  for (const row of attention.results ?? []) {
    const destination = attentionTotals.get(row.destination);
    if (!destination) continue;
    if (row.status === "held") destination.held = row.count;
    if (row.status === "blocked") destination.blocked = row.count;
    if (row.status === "stale_sending") destination.stale = row.count;
  }

  const latestPermalink = latest ? safeFacebookPermalink(latest.canonical_permalink) : null;
  const latestLine = latest
    ? `Latest canonical post: ${formatManilaDate(latest.canonical_created_time_utc)} · ${latest.status}`
    : "Latest canonical post: none recorded";
  const lines = [
    "PRIVATE WORKER STATUS",
    `Forwarding: ${env.DELIVERY_ENABLED === "true" ? "ON" : "OFF"} (${env.DELIVERY_MODE === "live" ? "live" : env.DELIVERY_MODE === "test" || !env.DELIVERY_MODE ? "test" : "unknown mode"})`,
    `AI headlines: ${env.AI_HEADLINES_ENABLED === "true" ? "ON" : "OFF"}; free-tier guard: ${env.GEMINI_FREE_TIER_VERIFIED === "true" ? "verified" : "off"}`,
    latestLine,
    ...(latestPermalink ? [`Post: ${latestPermalink}`] : latest ? ["Post link: unavailable"] : []),
    `Held posts: ${formatCount(counts?.held_posts)}`,
    `Open AI reviews: ${formatCount(counts?.open_reviews)}`,
    ...(["discord", "telegram"] as const).map((destination) => {
      const totals = attentionTotals.get(destination)!;
      const name = destination[0]!.toUpperCase() + destination.slice(1);
      return `${name}: held ${formatCount(totals.held)}, blocked ${formatCount(totals.blocked)}, stale sending ${formatCount(totals.stale)}`;
    }),
    "Gemini usage recorded on saved jobs (current attempts only; manual retries can reset counters):",
    `Caption requests: ${formatCount(usage?.caption_requests)}; input ${formatTokenMetric(usage?.caption_input ?? 0, usage?.caption_input_unknown ?? 0)}; output ${formatTokenMetric(usage?.caption_output ?? 0, usage?.caption_output_unknown ?? 0)}; thinking ${formatTokenMetric(usage?.caption_thinking ?? 0, usage?.caption_thinking_unknown ?? 0)}`,
    `Image requests: ${formatCount(usage?.image_requests)}; input ${formatTokenMetric(usage?.image_input ?? 0, usage?.image_input_unknown ?? 0)}; output ${formatTokenMetric(usage?.image_output ?? 0, usage?.image_output_unknown ?? 0)}; thinking ${formatTokenMetric(usage?.image_thinking ?? 0, usage?.image_thinking_unknown ?? 0)}`,
  ];
  const report = lines.join("\n");
  if (new TextEncoder().encode(report).byteLength > MAX_TELEGRAM_MESSAGE_BYTES) {
    throw new Error("telegram_status_report_too_large");
  }
  return report;
}

async function boundedResponseText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_TELEGRAM_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function replyWithTelegramStatus(
  env: TelegramStatusEnvironment,
  updateId: string,
): Promise<boolean> {
  const pageId = env.FACEBOOK_PAGE_ID;
  const botToken = parseBotToken(env.TELEGRAM_BOT_TOKEN);
  const chatId = configuredPrivateChatId(env.TELEGRAM_CHAT_ID);
  if (!pageId || !botToken || !chatId) return false;

  const now = new Date();
  const reportText = await statusSnapshot(env, pageId, now);
  const claimed = await env.DB.prepare(
    `INSERT OR IGNORE INTO telegram_status_replies (update_id, send_state, report_text, created_at, updated_at)
     VALUES (?, 'claimed', ?, ?, ?)`,
  ).bind(updateId, reportText, now.toISOString(), now.toISOString()).run();
  if ((claimed.meta.changes ?? 0) !== 1) return true;

  let sendState: "sent" | "held" = "held";
  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: reportText, disable_web_page_preview: true }),
    });
    if (response.ok) {
      const body = await boundedResponseText(response);
      const parsed: unknown = body === null ? null : JSON.parse(body);
      const result = isObject(parsed) && parsed.ok === true && isObject(parsed.result) ? parsed.result : null;
      const resultChat = result && isObject(result.chat) ? result.chat : null;
      const returnedChatId = resultChat ? positiveIntegerString(resultChat.id) : null;
      const messageId = result ? positiveIntegerString(result.message_id) : null;
      if (messageId && returnedChatId === chatId && resultChat?.type === "private") sendState = "sent";
    }
  } catch {
    sendState = "held";
  }

  await env.DB.prepare(
    `UPDATE telegram_status_replies SET send_state = ?, updated_at = ?
     WHERE update_id = ? AND send_state = 'claimed'`,
  ).bind(sendState, new Date().toISOString(), updateId).run();
  return true;
}
