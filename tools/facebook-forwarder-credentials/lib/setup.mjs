import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { lstat, open, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ID = "1615489090262385";
export const PAGE_ID = "104847879058768";
export const WORKER_NAME = "ddc-facebook-forwarder";
export const GRAPH_VERSION = "v27.0";
export const REQUIRED_SCOPES = Object.freeze([
  "pages_manage_metadata",
  "pages_read_engagement",
  "pages_read_user_content",
  "pages_show_list",
]);

const MIN_USER_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const TELEGRAM_START_MAX_AGE_SECONDS = 15 * 60;
const INPUT_RELATIVE_PATH = path.join("workers", "facebook-post-forwarder", ".dev.vars.meta-setup");
const TELEGRAM_INPUT_RELATIVE_PATH = path.join("workers", "facebook-post-forwarder", ".dev.vars.telegram-setup");
const DISCORD_INPUT_RELATIVE_PATH = path.join("workers", "facebook-post-forwarder", ".dev.vars.discord-setup");
export const DISCORD_GUILD_ID = "1000560290905202789";
export const DISCORD_CHANNEL_ID = "1577647126416982197";
const MAX_INPUT_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_DATE_UNIX_SECONDS = 8_640_000_000_000;
const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultRepoRoot = path.resolve(toolRoot, "../..");

export class SetupFailure extends Error {
  constructor(stage, { status = null, metaCode = null, telegramCode = null, safeChatIds = [] } = {}) {
    super("Credential setup failed.");
    this.name = "SetupFailure";
    this.stage = stage;
    this.status = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
    this.metaCode = Number.isInteger(metaCode) && metaCode >= 0 && metaCode <= 999999 ? metaCode : null;
    this.telegramCode = Number.isInteger(telegramCode) && telegramCode >= 0 && telegramCode <= 999999 ? telegramCode : null;
    this.safeChatIds = Array.isArray(safeChatIds) && safeChatIds.length <= 100 &&
      safeChatIds.every((id) => typeof id === "string" && /^\d{1,20}$/.test(id))
      ? [...safeChatIds]
      : [];
  }

  toPublicMessage() {
    const details = [];
    if (this.status !== null) details.push(`HTTP ${this.status}`);
    if (this.metaCode !== null) details.push(`Meta code ${this.metaCode}`);
    if (this.telegramCode !== null) details.push(`Telegram code ${this.telegramCode}`);
    const detailText = details.length ? ` (${details.join(", ")})` : "";
    const chatText = this.safeChatIds.length ? ` Private chat IDs: ${this.safeChatIds.join(", ")}.` : "";
    return `Setup failed at ${this.stage}${detailText}.${chatText}`;
  }
}

export function formatSafeError(error) {
  return error instanceof SetupFailure ? error.toPublicMessage() : "Setup failed.";
}

export function getRepoRoot() {
  return defaultRepoRoot;
}

export function getCredentialPath(repoRoot = defaultRepoRoot) {
  return path.join(repoRoot, INPUT_RELATIVE_PATH);
}

export function getTelegramCredentialPath(repoRoot = defaultRepoRoot) {
  return path.join(repoRoot, TELEGRAM_INPUT_RELATIVE_PATH);
}

export function getDiscordCredentialPath(repoRoot = defaultRepoRoot) {
  return path.join(repoRoot, DISCORD_INPUT_RELATIVE_PATH);
}

function runGitCheckIgnore(repoRoot, relativePath) {
  try {
    const result = spawnSync("git", ["check-ignore", "--quiet", "--", relativePath], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

async function assertInputIgnored(repoRoot, isIgnored = runGitCheckIgnore, ignoredRelativePath = INPUT_RELATIVE_PATH) {
  const relativePath = ignoredRelativePath.split(path.sep).join(path.posix.sep);
  if (!isIgnored(repoRoot, relativePath)) throw new SetupFailure("private-input-ignore-check");
}

async function assertCanonicalWorkerPath(repoRoot) {
  const lexicalRepoRoot = path.resolve(repoRoot);
  try {
    const rootStat = await lstat(lexicalRepoRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || await realpath(lexicalRepoRoot) !== lexicalRepoRoot) {
      throw new SetupFailure("private-input-path");
    }
    const workerSegments = ["workers", "facebook-post-forwarder"];
    let current = lexicalRepoRoot;
    for (const segment of workerSegments) {
      current = path.join(current, segment);
      const currentStat = await lstat(current);
      const canonical = await realpath(current);
      const relative = path.relative(lexicalRepoRoot, canonical);
      if (!currentStat.isDirectory() || currentStat.isSymbolicLink() || canonical !== current ||
          relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new SetupFailure("private-input-path");
      }
    }
    return { repoRoot: lexicalRepoRoot, workerRoot: current };
  } catch (error) {
    if (error instanceof SetupFailure) throw error;
    throw new SetupFailure("private-input-path");
  }
}

async function assertRegularWorkerConfig(workerRoot) {
  const configPath = path.join(workerRoot, "wrangler.jsonc");
  try {
    const stat = await lstat(configPath);
    if (!stat.isFile() || stat.isSymbolicLink() || await realpath(configPath) !== configPath) {
      throw new SetupFailure("worker-config");
    }
  } catch (error) {
    if (error instanceof SetupFailure) throw error;
    throw new SetupFailure("worker-config");
  }
  return configPath;
}

export async function initCredentialInput({ repoRoot = defaultRepoRoot, isIgnored = runGitCheckIgnore } = {}) {
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await assertInputIgnored(canonical.repoRoot, isIgnored);
  const target = getCredentialPath(canonical.repoRoot);
  const contents = `${JSON.stringify({
    META_APP_SECRET: "REPLACE_WITH_META_APP_SECRET",
    META_USER_ACCESS_TOKEN: "REPLACE_WITH_FRESH_USER_ACCESS_TOKEN",
  }, null, 2)}\n`;

  let handle;
  try {
    handle = await open(target, "wx", 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(contents, { encoding: "utf8" });
  } catch {
    if (handle) await handle.close().catch(() => {});
    throw new SetupFailure("private-input-create");
  }
  await handle.close();
  return target;
}

export async function initTelegramCredentialInput({ repoRoot = defaultRepoRoot, isIgnored = runGitCheckIgnore } = {}) {
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await assertInputIgnored(canonical.repoRoot, isIgnored, TELEGRAM_INPUT_RELATIVE_PATH);
  const target = getTelegramCredentialPath(canonical.repoRoot);
  const contents = `${JSON.stringify({
    TELEGRAM_BOT_TOKEN: "REPLACE_WITH_TELEGRAM_BOT_TOKEN",
    TELEGRAM_EXPECTED_CHAT_ID: "",
  }, null, 2)}\n`;
  let handle;
  try {
    handle = await open(target, "wx", 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(contents, { encoding: "utf8" });
  } catch {
    if (handle) await handle.close().catch(() => {});
    throw new SetupFailure("telegram-private-input-create");
  }
  await handle.close();
  return target;
}

export async function initDiscordCredentialInput({ repoRoot = defaultRepoRoot, isIgnored = runGitCheckIgnore } = {}) {
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await assertInputIgnored(canonical.repoRoot, isIgnored, DISCORD_INPUT_RELATIVE_PATH);
  const target = getDiscordCredentialPath(canonical.repoRoot);
  const contents = `${JSON.stringify({
    DISCORD_WEBHOOK_URL: "REPLACE_WITH_DISCORD_WEBHOOK_URL",
  }, null, 2)}\n`;
  let handle;
  try {
    handle = await open(target, "wx", 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(contents, { encoding: "utf8" });
  } catch {
    if (handle) await handle.close().catch(() => {});
    throw new SetupFailure("discord-private-input-create");
  }
  await handle.close();
  return target;
}

function hasPlaceholder(value) {
  return /replace|placeholder|your[_ -]/i.test(value);
}

function validSecret(value) {
  return typeof value === "string" && value.length >= 16 && value.length <= 256 &&
    value.trim() === value && !/\s/.test(value) && !hasPlaceholder(value);
}

function validUserToken(value) {
  return typeof value === "string" && value.length >= 32 && value.length <= 8192 &&
    value.trim() === value && !/\s/.test(value) && !hasPlaceholder(value);
}

async function readCredentialInput({ repoRoot, isIgnored }) {
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await assertInputIgnored(canonical.repoRoot, isIgnored);
  const filePath = getCredentialPath(canonical.repoRoot);
  let stat;
  try {
    stat = await lstat(filePath);
  } catch {
    throw new SetupFailure("private-input-read");
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > MAX_INPUT_BYTES) {
    throw new SetupFailure("private-input-permissions");
  }

  let data;
  try {
    data = JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    throw new SetupFailure("private-input-format");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SetupFailure("private-input-format");
  const keys = Object.keys(data).sort();
  if (keys.length !== 2 || keys[0] !== "META_APP_SECRET" || keys[1] !== "META_USER_ACCESS_TOKEN") {
    throw new SetupFailure("private-input-format");
  }
  if (!validSecret(data.META_APP_SECRET) || !validUserToken(data.META_USER_ACCESS_TOKEN)) {
    throw new SetupFailure("private-input-values");
  }
  return {
    appSecret: data.META_APP_SECRET,
    userAccessToken: data.META_USER_ACCESS_TOKEN,
    filePath,
    identity: { dev: stat.dev, ino: stat.ino },
  };
}

function validTelegramBotToken(value) {
  return typeof value === "string" && value.length >= 30 && value.length <= 512 &&
    value.trim() === value && /^[0-9]+:[A-Za-z0-9_-]+$/.test(value) && !hasPlaceholder(value);
}

async function readTelegramCredentialInput({ repoRoot, isIgnored }) {
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await assertInputIgnored(canonical.repoRoot, isIgnored, TELEGRAM_INPUT_RELATIVE_PATH);
  const filePath = getTelegramCredentialPath(canonical.repoRoot);
  let stat;
  try {
    stat = await lstat(filePath);
  } catch {
    throw new SetupFailure("telegram-private-input-read");
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > MAX_INPUT_BYTES) {
    throw new SetupFailure("telegram-private-input-permissions");
  }
  let data;
  try {
    data = JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    throw new SetupFailure("telegram-private-input-format");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SetupFailure("telegram-private-input-format");
  const keys = Object.keys(data).sort();
  if (keys.length !== 2 || keys[0] !== "TELEGRAM_BOT_TOKEN" || keys[1] !== "TELEGRAM_EXPECTED_CHAT_ID") {
    throw new SetupFailure("telegram-private-input-format");
  }
  const expectedChatId = data.TELEGRAM_EXPECTED_CHAT_ID;
  if (!validTelegramBotToken(data.TELEGRAM_BOT_TOKEN) ||
      (expectedChatId !== "" && (typeof expectedChatId !== "string" || !/^\d{1,20}$/.test(expectedChatId)))) {
    throw new SetupFailure("telegram-private-input-values");
  }
  return {
    botToken: data.TELEGRAM_BOT_TOKEN,
    expectedChatId: expectedChatId || null,
    filePath,
    identity: { dev: stat.dev, ino: stat.ino },
  };
}

function parseDiscordWebhookUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || value.trim() !== value || /\s/.test(value) || hasPlaceholder(value)) {
    throw new SetupFailure("discord-private-input-values");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SetupFailure("discord-private-input-values");
  }
  const match = /^\/api\/webhooks\/(\d{1,20})\/([A-Za-z0-9._-]{16,256})$/.exec(url.pathname);
  if (url.protocol !== "https:" || url.hostname !== "discord.com" || url.port !== "" ||
      url.username || url.password || url.search || url.hash || !match) {
    throw new SetupFailure("discord-private-input-values");
  }
  return { url: url.href, webhookId: match[1] };
}

async function readDiscordCredentialInput({ repoRoot, isIgnored }) {
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await assertInputIgnored(canonical.repoRoot, isIgnored, DISCORD_INPUT_RELATIVE_PATH);
  const filePath = getDiscordCredentialPath(canonical.repoRoot);
  let stat;
  try {
    stat = await lstat(filePath);
  } catch {
    throw new SetupFailure("discord-private-input-read");
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > MAX_INPUT_BYTES) {
    throw new SetupFailure("discord-private-input-permissions");
  }
  let data;
  try {
    data = JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    throw new SetupFailure("discord-private-input-format");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SetupFailure("discord-private-input-format");
  const keys = Object.keys(data);
  if (keys.length !== 1 || keys[0] !== "DISCORD_WEBHOOK_URL") {
    throw new SetupFailure("discord-private-input-format");
  }
  const webhook = parseDiscordWebhookUrl(data.DISCORD_WEBHOOK_URL);
  return {
    webhookUrl: webhook.url,
    webhookId: webhook.webhookId,
    filePath,
    identity: { dev: stat.dev, ino: stat.ino },
  };
}

function appAccessToken(appSecret) {
  return `${APP_ID}|${appSecret}`;
}

function graphUrl(pathname, query = {}) {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${pathname.replace(/^\//, "")}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  return url;
}

async function responseJson(response, stage) {
  let bodyText;
  try {
    bodyText = await response.text();
  } catch {
    throw new SetupFailure(stage, { status: response.status });
  }
  if (typeof bodyText !== "string" || bodyText.length > MAX_RESPONSE_BYTES) {
    throw new SetupFailure(stage, { status: response.status });
  }

  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    throw new SetupFailure(stage, { status: response.status });
  }
  const rawCode = body && typeof body === "object" ? body.error?.code : null;
  const metaCode = Number.isInteger(rawCode) ? rawCode : null;
  if (!response.ok || (body && typeof body === "object" && body.error)) {
    throw new SetupFailure(stage, { status: response.status, metaCode });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SetupFailure(stage, { status: response.status });
  return body;
}

async function graphRequest(fetchImpl, url, { stage, method = "GET", bearerToken, body } = {}) {
  const headers = new Headers({ Accept: "application/json" });
  if (bearerToken) headers.set("Authorization", `Bearer ${bearerToken}`);
  if (body) headers.set("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8");
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      body,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new SetupFailure(stage);
  }
  return responseJson(response, stage);
}

async function telegramRequest(fetchImpl, botToken, method, stage, query = {}) {
  let url;
  try {
    url = new URL(`https://api.telegram.org/bot${botToken}/${method}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  } catch {
    throw new SetupFailure(stage);
  }
  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new SetupFailure(stage);
  }

  let bodyText;
  try {
    bodyText = await response.text();
  } catch {
    throw new SetupFailure(stage, { status: response.status });
  }
  if (typeof bodyText !== "string" || bodyText.length > MAX_RESPONSE_BYTES) {
    throw new SetupFailure(stage, { status: response.status });
  }
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    throw new SetupFailure(stage, { status: response.status });
  }
  const telegramCode = body && typeof body === "object" && Number.isInteger(body.error_code)
    ? body.error_code
    : null;
  if (!response.ok || !body || body.ok !== true) {
    throw new SetupFailure(stage, { status: response.status, telegramCode });
  }
  return body.result;
}

async function discordRequest(fetchImpl, webhookUrl, stage) {
  let response;
  try {
    response = await fetchImpl(webhookUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new SetupFailure(stage);
  }
  let bodyText;
  try {
    bodyText = await response.text();
  } catch {
    throw new SetupFailure(stage, { status: response.status });
  }
  if (typeof bodyText !== "string" || bodyText.length > MAX_RESPONSE_BYTES) {
    throw new SetupFailure(stage, { status: response.status });
  }
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    throw new SetupFailure(stage, { status: response.status });
  }
  if (!response.ok || !body || typeof body !== "object" || Array.isArray(body) || body.code) {
    throw new SetupFailure(stage, { status: response.status });
  }
  return body;
}

function verifyDiscordWebhookIdentity(webhook, expectedWebhookId) {
  if (!webhook || typeof webhook !== "object" ||
      String(webhook.id ?? "") !== expectedWebhookId ||
      webhook.guild_id !== DISCORD_GUILD_ID || webhook.channel_id !== DISCORD_CHANNEL_ID) {
    throw new SetupFailure("discord-webhook-identity");
  }
  return { guildId: webhook.guild_id, channelId: webhook.channel_id };
}

function safeBotInfo(result, token) {
  if (!result || typeof result !== "object" || result.is_bot !== true ||
      !Number.isSafeInteger(result.id) || String(result.id) !== token.slice(0, token.indexOf(":")) ||
      typeof result.username !== "string" || !/^[A-Za-z0-9_]{5,32}$/.test(result.username)) {
    throw new SetupFailure("telegram-bot-identity");
  }
  return { id: String(result.id), username: result.username };
}

function selectTelegramPrivateChat(updates, expectedChatId, nowSeconds) {
  if (!Array.isArray(updates)) throw new SetupFailure("telegram-updates-shape");
  if (updates.length >= 100) throw new SetupFailure("telegram-updates-limit");
  const candidates = new Map();
  for (const update of updates) {
    const message = update?.message;
    if (message?.text !== "/start" || message.chat?.type !== "private") continue;
    if (!Number.isSafeInteger(message.date) || message.date > nowSeconds + 60 ||
        message.date < nowSeconds - TELEGRAM_START_MAX_AGE_SECONDS) continue;
    const chatId = message.chat.id;
    const userId = message.from?.id;
    if (!Number.isSafeInteger(chatId) || chatId <= 0 || !Number.isSafeInteger(userId) || userId <= 0 ||
        message.from?.is_bot !== false || String(chatId) !== String(userId)) {
      throw new SetupFailure("telegram-chat-validation");
    }
    candidates.set(String(chatId), String(userId));
  }
  if (candidates.size === 0) throw new SetupFailure("telegram-chat-not-found");
  if (expectedChatId) {
    if (!candidates.has(expectedChatId)) {
      throw new SetupFailure("telegram-chat-expected-id", { safeChatIds: [...candidates.keys()] });
    }
    return expectedChatId;
  }
  if (candidates.size !== 1) {
    throw new SetupFailure("telegram-chat-ambiguous", { safeChatIds: [...candidates.keys()] });
  }
  return candidates.keys().next().value;
}

function requireObject(value, stage) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SetupFailure(stage);
  return value;
}

function checkScopes(metadata, stage) {
  const scopes = Array.isArray(metadata.scopes) ? metadata.scopes : null;
  if (!scopes || !REQUIRED_SCOPES.every((scope) => scopes.includes(scope))) throw new SetupFailure(stage);
  const extras = scopes.filter((scope) => !REQUIRED_SCOPES.includes(scope) && scope !== "public_profile");
  if (extras.length > 0) throw new SetupFailure(stage);

  if (Array.isArray(metadata.granular_scopes)) {
    for (const granular of metadata.granular_scopes) {
      const targets = granular && granular.target_ids;
      if (!Array.isArray(targets)) continue;
      if (targets.some((target) => String(target) !== PAGE_ID)) throw new SetupFailure(stage);
    }
  }
}

function checkTokenMetadata(metadata, { stage, expectedType, nowSeconds, minTtlSeconds = 0, minDataAccessTtlSeconds = minTtlSeconds }) {
  requireObject(metadata, stage);
  if (metadata.app_id !== APP_ID || metadata.is_valid !== true || metadata.type !== expectedType) {
    throw new SetupFailure(stage);
  }
  if (metadata.data_access_expires_at !== undefined && metadata.data_access_expires_at !== 0) {
    if (!Number.isSafeInteger(metadata.data_access_expires_at) ||
        metadata.data_access_expires_at > MAX_DATE_UNIX_SECONDS ||
        metadata.data_access_expires_at < nowSeconds + minDataAccessTtlSeconds) {
      throw new SetupFailure(stage);
    }
  }
  if (metadata.expires_at === undefined || !Number.isSafeInteger(metadata.expires_at) ||
      metadata.expires_at < 0 || metadata.expires_at > MAX_DATE_UNIX_SECONDS) {
    throw new SetupFailure(stage);
  }
  if (metadata.expires_at !== 0 && metadata.expires_at < nowSeconds + minTtlSeconds) {
    throw new SetupFailure(stage);
  }
  return metadata;
}

async function debugToken(fetchImpl, token, secret, stage) {
  const url = graphUrl("debug_token", { input_token: token });
  const response = await graphRequest(fetchImpl, url, {
    stage,
    bearerToken: appAccessToken(secret),
  });
  const data = requireObject(response.data, stage);
  return data;
}

function expiryMetadata(expiresAt, dataAccessExpiresAt) {
  return {
    expiresAt: expiresAt === 0 ? null : new Date(expiresAt * 1000).toISOString(),
    dataAccessExpiresAt: dataAccessExpiresAt && dataAccessExpiresAt !== 0
      ? new Date(dataAccessExpiresAt * 1000).toISOString()
      : null,
  };
}

async function ensureWorkerSafety(workerRoot) {
  let config;
  try {
    const configPath = await assertRegularWorkerConfig(workerRoot);
    const configText = readFileSync(configPath, "utf8");
    config = JSON.parse(configText);
  } catch {
    throw new SetupFailure("worker-config");
  }
  if (config.name !== WORKER_NAME || config.account_id !== "d1e0c7d164ec23ddd140692aa7e3ea34" ||
      config.vars?.FACEBOOK_PAGE_ID !== PAGE_ID || config.vars?.DELIVERY_ENABLED !== "false") {
    throw new SetupFailure("worker-config");
  }
}

function pageListFromResponse(payload) {
  const data = Array.isArray(payload.data) ? payload.data : null;
  if (!data || payload.paging?.next || payload.summary?.total_count > 1 || data.length !== 1) {
    throw new SetupFailure("page-list-scope");
  }
  const page = data[0];
  if (!page || page.id !== PAGE_ID || !validUserToken(page.access_token) || !Array.isArray(page.tasks)) {
    throw new SetupFailure("page-identity");
  }
  if (!page.tasks.some((task) => task === "MODERATE" || task === "MANAGE")) {
    throw new SetupFailure("page-task-access");
  }
  return page;
}

function checkExistingOwnedPost(payload) {
  const data = Array.isArray(payload.data) ? payload.data : null;
  if (!data || data.length === 0) throw new SetupFailure("existing-owned-post");
  const post = data[0];
  if (!post || post.from?.id !== PAGE_ID || typeof post.id !== "string" ||
      !new RegExp(`^${PAGE_ID}_[0-9]+$`).test(post.id)) {
    throw new SetupFailure("existing-owned-post");
  }
}

function findFeedSubscription(payload) {
  if (!Array.isArray(payload.data)) throw new SetupFailure("page-subscription-read");
  return payload.data.some((app) => app?.id === APP_ID && Array.isArray(app.subscribed_fields) &&
    app.subscribed_fields.includes("feed"));
}

async function removeInputIfSameFile(repoRoot, filePath, identity) {
  await assertCanonicalWorkerPath(repoRoot);
  let current;
  try {
    current = await lstat(filePath);
  } catch {
    throw new SetupFailure("private-input-cleanup");
  }
  if (!current.isFile() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
    throw new SetupFailure("private-input-cleanup");
  }
  try {
    await unlink(filePath);
  } catch {
    throw new SetupFailure("private-input-cleanup");
  }
}

async function writeWorkerSecretWithWrangler({ repoRoot, secretName, secretValue, stage, spawnImpl = spawn }) {
  const { workerRoot } = await assertCanonicalWorkerPath(repoRoot);
  await assertRegularWorkerConfig(workerRoot);
  const wranglerPath = path.join(workerRoot, "node_modules/.bin/wrangler");
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(wranglerPath, ["secret", "put", secretName], {
        cwd: workerRoot,
        env: process.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      reject(new SetupFailure(stage));
      return;
    }

    // Drain output without retaining or forwarding provider text that may echo the secret.
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on("data", () => {});
    }
    child.stdin?.on("error", () => {});
    child.on("error", () => reject(new SetupFailure(stage)));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new SetupFailure(stage));
    });
    try {
      child.stdin.end(`${secretValue}\n`);
    } catch {
      child.kill();
      reject(new SetupFailure(stage));
    }
  });
}

export function writePageTokenWithWrangler({ repoRoot, pageToken, spawnImpl = spawn }) {
  return writeWorkerSecretWithWrangler({
    repoRoot,
    secretName: "META_PAGE_ACCESS_TOKEN",
    secretValue: pageToken,
    stage: "wrangler-secret-write",
    spawnImpl,
  });
}

export function writeTelegramTokenWithWrangler({ repoRoot, botToken, spawnImpl = spawn }) {
  return writeWorkerSecretWithWrangler({
    repoRoot,
    secretName: "TELEGRAM_BOT_TOKEN",
    secretValue: botToken,
    stage: "telegram-wrangler-secret-write",
    spawnImpl,
  });
}

export function writeDiscordWebhookWithWrangler({ repoRoot, webhookUrl, spawnImpl = spawn }) {
  return writeWorkerSecretWithWrangler({
    repoRoot,
    secretName: "DISCORD_WEBHOOK_URL",
    secretValue: webhookUrl,
    stage: "discord-wrangler-secret-write",
    spawnImpl,
  });
}

export async function runCredentialSetup({
  repoRoot = defaultRepoRoot,
  fetchImpl = globalThis.fetch,
  writePageSecret = writePageTokenWithWrangler,
  now = Date.now,
  isIgnored = runGitCheckIgnore,
} = {}) {
  if (typeof fetchImpl !== "function") throw new SetupFailure("runtime-fetch");
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await ensureWorkerSafety(canonical.workerRoot);
  const input = await readCredentialInput({ repoRoot: canonical.repoRoot, isIgnored });
  const nowSeconds = Math.floor(now() / 1000);

  const initialUserMetadata = checkTokenMetadata(await debugToken(fetchImpl, input.userAccessToken, input.appSecret, "user-token-debug"), {
    stage: "user-token-debug",
    expectedType: "USER",
    nowSeconds,
  });
  checkScopes(initialUserMetadata, "user-token-scopes");

  const exchangeUrl = graphUrl("oauth/access_token", {
    grant_type: "fb_exchange_token",
    client_id: APP_ID,
    client_secret: input.appSecret,
    fb_exchange_token: input.userAccessToken,
  });
  const exchange = await graphRequest(fetchImpl, exchangeUrl, { stage: "user-token-exchange" });
  if (!validUserToken(exchange.access_token) || !Number.isSafeInteger(exchange.expires_in) ||
      exchange.expires_in < MIN_USER_TOKEN_TTL_SECONDS) {
    throw new SetupFailure("user-token-exchange-lifetime");
  }

  const longLivedMetadata = checkTokenMetadata(await debugToken(fetchImpl, exchange.access_token, input.appSecret, "long-lived-token-debug"), {
    stage: "long-lived-token-debug",
    expectedType: "USER",
    nowSeconds,
    minTtlSeconds: MIN_USER_TOKEN_TTL_SECONDS,
  });
  checkScopes(longLivedMetadata, "long-lived-token-scopes");

  const pages = await graphRequest(fetchImpl, graphUrl("me/accounts", {
    fields: "id,access_token,tasks",
    limit: 100,
  }), {
    stage: "page-list",
    bearerToken: exchange.access_token,
  });
  const page = pageListFromResponse(pages);

  const pageMetadata = checkTokenMetadata(await debugToken(fetchImpl, page.access_token, input.appSecret, "page-token-debug"), {
    stage: "page-token-debug",
    expectedType: "PAGE",
    nowSeconds,
    minTtlSeconds: MIN_USER_TOKEN_TTL_SECONDS,
  });
  if (pageMetadata.profile_id !== undefined && String(pageMetadata.profile_id) !== PAGE_ID) {
    throw new SetupFailure("page-token-identity");
  }
  checkScopes(pageMetadata, "page-token-scopes");

  const pageIdentity = await graphRequest(fetchImpl, graphUrl(`${PAGE_ID}`, { fields: "id" }), {
    stage: "page-identity",
    bearerToken: page.access_token,
  });
  if (pageIdentity.id !== PAGE_ID) throw new SetupFailure("page-identity");

  const existingPosts = await graphRequest(fetchImpl, graphUrl(`${PAGE_ID}/posts`, {
    fields: "id,from",
    limit: 1,
  }), {
    stage: "existing-owned-post",
    bearerToken: page.access_token,
  });
  checkExistingOwnedPost(existingPosts);

  const subscribedAppsUrl = graphUrl(`${PAGE_ID}/subscribed_apps`);
  let subscriptions = await graphRequest(fetchImpl, subscribedAppsUrl, {
    stage: "page-subscription-read",
    bearerToken: page.access_token,
  });
  if (!findFeedSubscription(subscriptions)) {
    const posted = await graphRequest(fetchImpl, subscribedAppsUrl, {
      stage: "page-subscription-install",
      method: "POST",
      bearerToken: page.access_token,
      body: new URLSearchParams({ subscribed_fields: "feed" }),
    });
    if (posted.success !== true) throw new SetupFailure("page-subscription-install");
    subscriptions = await graphRequest(fetchImpl, subscribedAppsUrl, {
      stage: "page-subscription-verify",
      bearerToken: page.access_token,
    });
    if (!findFeedSubscription(subscriptions)) throw new SetupFailure("page-subscription-verify");
  }

  const userTokenExpiry = expiryMetadata(longLivedMetadata.expires_at, longLivedMetadata.data_access_expires_at);
  const pageTokenExpiry = expiryMetadata(pageMetadata.expires_at, pageMetadata.data_access_expires_at);
  await writePageSecret({ repoRoot: canonical.repoRoot, pageToken: page.access_token });
  await removeInputIfSameFile(canonical.repoRoot, input.filePath, input.identity);

  return {
    userToken: userTokenExpiry,
    pageToken: pageTokenExpiry,
    pageId: PAGE_ID,
    appId: APP_ID,
    subscription: "feed",
    existingOwnedPostShape: "verified",
    deliveryEnabled: false,
    inputRemoved: true,
  };
}

export async function runTelegramCredentialSetup({
  repoRoot = defaultRepoRoot,
  fetchImpl = globalThis.fetch,
  writeTelegramSecret = writeTelegramTokenWithWrangler,
  isIgnored = runGitCheckIgnore,
  now = Date.now,
} = {}) {
  if (typeof fetchImpl !== "function") throw new SetupFailure("runtime-fetch");
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await ensureWorkerSafety(canonical.workerRoot);
  const input = await readTelegramCredentialInput({ repoRoot: canonical.repoRoot, isIgnored });
  const bot = safeBotInfo(await telegramRequest(fetchImpl, input.botToken, "getMe", "telegram-get-me"), input.botToken);
  const webhook = requireObject(
    await telegramRequest(fetchImpl, input.botToken, "getWebhookInfo", "telegram-webhook-info"),
    "telegram-webhook-info",
  );
  if (typeof webhook.url !== "string") throw new SetupFailure("telegram-webhook-info");
  if (webhook.url !== "") throw new SetupFailure("telegram-webhook-configured");
  const updates = await telegramRequest(fetchImpl, input.botToken, "getUpdates", "telegram-get-updates", {
    limit: 100,
    timeout: 0,
  });
  const chatId = selectTelegramPrivateChat(updates, input.expectedChatId, Math.floor(now() / 1000));

  await writeTelegramSecret({ repoRoot: canonical.repoRoot, botToken: input.botToken });
  await removeInputIfSameFile(canonical.repoRoot, input.filePath, input.identity);
  return { botUsername: bot.username, chatId, inputRemoved: true };
}

export async function runDiscordCredentialSetup({
  repoRoot = defaultRepoRoot,
  fetchImpl = globalThis.fetch,
  writeDiscordSecret = writeDiscordWebhookWithWrangler,
  isIgnored = runGitCheckIgnore,
} = {}) {
  if (typeof fetchImpl !== "function") throw new SetupFailure("runtime-fetch");
  const canonical = await assertCanonicalWorkerPath(repoRoot);
  await ensureWorkerSafety(canonical.workerRoot);
  const input = await readDiscordCredentialInput({ repoRoot: canonical.repoRoot, isIgnored });
  const webhook = await discordRequest(fetchImpl, input.webhookUrl, "discord-webhook-verify");
  const identity = verifyDiscordWebhookIdentity(webhook, input.webhookId);

  await writeDiscordSecret({ repoRoot: canonical.repoRoot, webhookUrl: input.webhookUrl });
  await removeInputIfSameFile(canonical.repoRoot, input.filePath, input.identity);
  return { ...identity, inputRemoved: true };
}

export async function initAndReport({ repoRoot = defaultRepoRoot, stdout = process.stdout } = {}) {
  const target = await initCredentialInput({ repoRoot });
  const relativePath = path.relative(repoRoot, target);
  stdout.write(`Created private credential input: ${relativePath}\n`);
  stdout.write("Edit it locally with the fresh user token and app secret, then close secret-bearing browser tabs before running this tool.\n");
}

export async function runAndReport({ repoRoot = defaultRepoRoot, stdout = process.stdout, ...options } = {}) {
  const result = await runCredentialSetup({ repoRoot, ...options });
  const describeExpiry = (label, metadata) => {
    const tokenExpiry = metadata.expiresAt ?? "no scheduled expiry reported";
    const dataExpiry = metadata.dataAccessExpiresAt ?? "no scheduled data-access expiry reported";
    stdout.write(`${label}: token expiry ${tokenExpiry}; data access expiry ${dataExpiry}.\n`);
  };
  stdout.write(`Verified app ${result.appId}, Page ${result.pageId}, Page feed subscription, and existing owned-post ID shape.\n`);
  describeExpiry("Long-lived user token", result.userToken);
  describeExpiry("Page token", result.pageToken);
  stdout.write("Configured META_PAGE_ACCESS_TOKEN with Wrangler; removed the private input file. DELIVERY_ENABLED remains false.\n");
}

export async function initTelegramAndReport({ repoRoot = defaultRepoRoot, stdout = process.stdout } = {}) {
  const target = await initTelegramCredentialInput({ repoRoot });
  const relativePath = path.relative(repoRoot, target);
  stdout.write(`Created private Telegram credential input: ${relativePath}\n`);
  stdout.write("Add the bot token locally; optionally set the expected private chat ID if Telegram reports multiple /start chats.\n");
}

export async function initDiscordAndReport({ repoRoot = defaultRepoRoot, stdout = process.stdout } = {}) {
  const target = await initDiscordCredentialInput({ repoRoot });
  const relativePath = path.relative(repoRoot, target);
  stdout.write(`Created private Discord credential input: ${relativePath}\n`);
  stdout.write("Add the webhook URL locally; it must belong to the configured private guild and channel.\n");
}

export async function runTelegramAndReport({ repoRoot = defaultRepoRoot, stdout = process.stdout, ...options } = {}) {
  const result = await runTelegramCredentialSetup({ repoRoot, ...options });
  stdout.write(`Verified Telegram bot @${result.botUsername} and private chat ${result.chatId}.\n`);
  stdout.write("Configured TELEGRAM_BOT_TOKEN with Wrangler; no Telegram messages were sent.\n");
}

export async function runDiscordAndReport({ repoRoot = defaultRepoRoot, stdout = process.stdout, ...options } = {}) {
  const result = await runDiscordCredentialSetup({ repoRoot, ...options });
  stdout.write(`Verified Discord webhook for guild ${result.guildId}, channel ${result.channelId}.\n`);
  stdout.write("Configured DISCORD_WEBHOOK_URL with Wrangler; no Discord messages were sent. DELIVERY_ENABLED remains false.\n");
}
