import {
  checkDeliveryEligibility,
  deliverWithLedger,
  recordBeforeActivationCutoff,
  type DeliveryEnvironment,
  type DeliverySendResult,
  type ReadyPost,
} from "./delivery";

export interface DiscordDeliveryEnvironment extends DeliveryEnvironment {
  DISCORD_WEBHOOK_URL?: string;
}

function parseWebhookUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "discord.com" ||
      url.port !== "" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      !/^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(url.pathname)
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function hasValidDiscordConfiguration(value: string | undefined): boolean {
  return parseWebhookUrl(value) !== null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function executeWebhook(webhookUrl: URL, payload: string): Promise<DeliverySendResult> {
  const requestUrl = new URL(webhookUrl.href);
  requestUrl.searchParams.set("wait", "true");

  let response: Response;
  try {
    response = await fetch(requestUrl, {
      method: "POST",
      redirect: "manual",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ content: payload, allowed_mentions: { parse: [] } }),
    });
  } catch {
    return { kind: "uncertain", errorCode: "discord_network_uncertain" };
  }

  if (response.status === 429) {
    let retryAfterSeconds: number | null = null;
    try {
      const responseData: unknown = await response.json();
      if (isObject(responseData) && typeof responseData.retry_after === "number") {
        retryAfterSeconds = responseData.retry_after;
      }
    } catch {
      // The 429 is definitive even when its optional timing body is malformed.
    }
    return {
      kind: "rate_limited",
      retryAfterHeader: response.headers.get("retry-after"),
      retryAfterSeconds,
    };
  }

  if (response.status >= 300 && response.status < 400) {
    return { kind: "uncertain", errorCode: "discord_redirect_uncertain" };
  }
  if (response.status >= 500) {
    return { kind: "uncertain", errorCode: "discord_server_uncertain" };
  }
  if (response.status >= 400) {
    return { kind: "blocked", errorCode: `discord_http_${response.status}` };
  }
  if (!response.ok) {
    return { kind: "uncertain", errorCode: "discord_response_uncertain" };
  }

  let responseData: unknown;
  try {
    responseData = await response.json();
  } catch {
    return { kind: "uncertain", errorCode: "discord_success_invalid" };
  }
  if (!isObject(responseData) || typeof responseData.id !== "string" || !/^\d+$/.test(responseData.id)) {
    return { kind: "uncertain", errorCode: "discord_success_invalid" };
  }
  return { kind: "sent", messageId: responseData.id };
}

export async function deliverReadyPostToDiscord(
  env: DiscordDeliveryEnvironment,
  post: ReadyPost,
): Promise<number | null> {
  const eligibility = checkDeliveryEligibility(env, post);
  if (eligibility === "skip") return null;
  if (eligibility === "before_cutoff") {
    await recordBeforeActivationCutoff(env, post, "discord");
    return null;
  }

  const webhookUrl = parseWebhookUrl(env.DISCORD_WEBHOOK_URL);
  if (!webhookUrl) return null;
  return deliverWithLedger(
    env,
    post,
    "discord",
    (payload) => executeWebhook(webhookUrl, payload),
    eligibility,
  );
}
