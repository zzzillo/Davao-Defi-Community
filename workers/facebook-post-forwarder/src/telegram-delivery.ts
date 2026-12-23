import {
  checkDeliveryEligibility,
  deliverWithLedger,
  recordBeforeActivationCutoff,
  type DeliveryEnvironment,
  type DeliverySendResult,
  type ReadyPost,
} from "./delivery";

export interface TelegramDeliveryEnvironment extends DeliveryEnvironment {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

function parseBotToken(value: string | undefined): string | null {
  return value && /^\d+:[A-Za-z0-9_-]+$/.test(value) ? value : null;
}

function parsePrivateChatId(value: string | undefined): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const chatId = Number(value);
  return Number.isSafeInteger(chatId) && chatId > 0 ? chatId : null;
}

export function hasValidTelegramConfiguration(token: string | undefined, chatId: string | undefined): boolean {
  return parseBotToken(token) !== null && parsePrivateChatId(chatId) !== null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function retryAfterSeconds(responseData: unknown): number | null {
  if (!isObject(responseData) || !isObject(responseData.parameters)) return null;
  const retryAfter = responseData.parameters.retry_after;
  return typeof retryAfter === "number" && Number.isSafeInteger(retryAfter) && retryAfter >= 0
    ? retryAfter
    : null;
}

async function readResponseJson(response: Response): Promise<unknown | null> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function rateLimited(responseData: unknown): DeliverySendResult {
  return {
    kind: "rate_limited",
    retryAfterHeader: null,
    retryAfterSeconds: retryAfterSeconds(responseData),
  };
}

function classifyApiError(responseData: Record<string, unknown>): DeliverySendResult {
  if (responseData.ok !== false || !Number.isSafeInteger(responseData.error_code)) {
    return { kind: "uncertain", errorCode: "telegram_success_invalid" };
  }

  const errorCode = responseData.error_code as number;
  if (errorCode === 429) return rateLimited(responseData);
  if (errorCode >= 400 && errorCode < 500) {
    return { kind: "blocked", errorCode: `telegram_api_${errorCode}` };
  }
  return { kind: "uncertain", errorCode: "telegram_api_uncertain" };
}

function acceptedMessageId(responseData: unknown, expectedChatId: number): string | null {
  if (!isObject(responseData) || responseData.ok !== true || !isObject(responseData.result)) return null;

  const { message_id: messageId, chat } = responseData.result;
  if (!Number.isSafeInteger(messageId) || Number(messageId) <= 0 || !isObject(chat)) return null;
  if (!Number.isSafeInteger(chat.id) || chat.id !== expectedChatId) return null;
  if ("type" in chat && chat.type !== "private") return null;
  return String(messageId);
}

async function executeSendMessage(botToken: string, chatId: number, payload: string): Promise<DeliverySendResult> {
  const requestUrl = new URL(`https://api.telegram.org/bot${botToken}/sendMessage`);
  let response: Response;
  try {
    response = await fetch(requestUrl, {
      method: "POST",
      redirect: "manual",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: payload }),
    });
  } catch {
    return { kind: "uncertain", errorCode: "telegram_network_uncertain" };
  }

  if (response.status === 429) return rateLimited(await readResponseJson(response));
  if (response.status >= 300 && response.status < 400) {
    return { kind: "uncertain", errorCode: "telegram_redirect_uncertain" };
  }
  if (response.status >= 500) {
    return { kind: "uncertain", errorCode: "telegram_server_uncertain" };
  }
  if (response.status >= 400) {
    return { kind: "blocked", errorCode: `telegram_http_${response.status}` };
  }
  if (!response.ok) return { kind: "uncertain", errorCode: "telegram_response_uncertain" };

  const responseData = await readResponseJson(response);
  if (!isObject(responseData)) return { kind: "uncertain", errorCode: "telegram_success_invalid" };
  if (responseData.ok !== true) return classifyApiError(responseData);

  const messageId = acceptedMessageId(responseData, chatId);
  return messageId
    ? { kind: "sent", messageId }
    : { kind: "uncertain", errorCode: "telegram_success_invalid" };
}

export async function deliverReadyPostToTelegram(
  env: TelegramDeliveryEnvironment,
  post: ReadyPost,
): Promise<number | null> {
  const eligibility = checkDeliveryEligibility(env, post);
  if (eligibility === "skip") return null;
  if (eligibility === "before_cutoff") {
    await recordBeforeActivationCutoff(env, post, "telegram");
    return null;
  }

  const botToken = parseBotToken(env.TELEGRAM_BOT_TOKEN);
  const chatId = parsePrivateChatId(env.TELEGRAM_CHAT_ID);
  if (!botToken || chatId === null) return null;

  return deliverWithLedger(
    env,
    post,
    "telegram",
    (payload) => executeSendMessage(botToken, chatId, payload),
    eligibility,
  );
}
