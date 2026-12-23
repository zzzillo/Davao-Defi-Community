import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  formatSafeError,
  getTelegramCredentialPath,
  initTelegramCredentialInput,
  runTelegramCredentialSetup,
  writeTelegramTokenWithWrangler,
} from "../lib/setup.mjs";

const BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
const BOT_USERNAME = "DdcPrivateBot";
const FIXED_NOW = Date.UTC(2026, 11, 2, 0, 0, 0);

async function makeRepo() {
  const repoRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "forwarder-telegram-test-")));
  const workerRoot = path.join(repoRoot, "workers/facebook-post-forwarder");
  await mkdir(workerRoot, { recursive: true });
  await writeFile(path.join(workerRoot, "wrangler.jsonc"), JSON.stringify({
    name: "ddc-facebook-forwarder",
    account_id: "d1e0c7d164ec23ddd140692aa7e3ea34",
    vars: { FACEBOOK_PAGE_ID: "104847879058768", DELIVERY_ENABLED: "false" },
  }));
  return { repoRoot, inputPath: getTelegramCredentialPath(repoRoot) };
}

async function writeInput(inputPath, expectedChatId = "") {
  await writeFile(inputPath, JSON.stringify({
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_EXPECTED_CHAT_ID: expectedChatId,
  }), { mode: 0o600 });
  await chmod(inputPath, 0o600);
}

function telegramResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function privateStart(chatId, userId = chatId) {
  return {
    update_id: 9123,
    message: {
      text: "/start",
      date: Math.floor(FIXED_NOW / 1000),
      chat: { id: chatId, type: "private" },
      from: { id: userId, is_bot: false, username: "private-user-name" },
    },
  };
}

function fakeTelegram({ updates = [privateStart(555001)], getMeError = false, webhookUrl = "" } = {}) {
  const calls = [];
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, options });
    if (url.pathname.endsWith("/getMe")) {
      if (getMeError) {
        return telegramResponse({ ok: false, error_code: 401, description: `invalid token ${BOT_TOKEN}` }, 401);
      }
      return telegramResponse({
        ok: true,
        result: { id: 123456789, is_bot: true, username: BOT_USERNAME, first_name: "Private bot name" },
      });
    }
    if (url.pathname.endsWith("/getUpdates")) return telegramResponse({ ok: true, result: updates });
    if (url.pathname.endsWith("/getWebhookInfo")) return telegramResponse({ ok: true, result: { url: webhookUrl } });
    throw new Error("Unexpected mock endpoint.");
  };
  return { fetchImpl, calls };
}

test("Telegram init writes an ignored, mode-0600 token-only template", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const created = await initTelegramCredentialInput({ repoRoot, isIgnored: () => true });
  assert.equal(created, inputPath);
  assert.equal((await stat(inputPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(inputPath, "utf8")), {
    TELEGRAM_BOT_TOKEN: "REPLACE_WITH_TELEGRAM_BOT_TOKEN",
    TELEGRAM_EXPECTED_CHAT_ID: "",
  });
});

test("Telegram setup reads one private /start, configures only its token, and sends nothing", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl, calls } = fakeTelegram();
  const writes = [];
  const result = await runTelegramCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeTelegramSecret: async (args) => writes.push(args),
    now: () => FIXED_NOW,
  });
  assert.deepEqual(result, { botUsername: BOT_USERNAME, chatId: "555001", inputRemoved: true });
  assert.deepEqual(writes, [{ repoRoot, botToken: BOT_TOKEN }]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ options }) => options.method === "GET"));
  assert.deepEqual(calls.map(({ url }) => url.pathname.split("/").at(-1)), ["getMe", "getWebhookInfo", "getUpdates"]);
  assert.equal(calls.some(({ url }) => /sendMessage|setWebhook|deleteWebhook/i.test(url.pathname)), false);
  assert.equal(calls.some(({ url }) => url.searchParams.has("drop_pending_updates")), false);
  assert.equal(calls[2].url.searchParams.get("limit"), "100");
  assert.equal(calls[2].url.searchParams.get("timeout"), "0");
  await assert.rejects(() => stat(inputPath));
});

test("Telegram setup refuses to poll or remove an already configured webhook", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl, calls } = fakeTelegram({ webhookUrl: "https://example.test/webhooks/telegram" });
  let wrote = false;
  await assert.rejects(() => runTelegramCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeTelegramSecret: async () => { wrote = true; },
    now: () => FIXED_NOW,
  }), (error) => {
    assert.equal(formatSafeError(error), "Setup failed at telegram-webhook-configured.");
    assert.equal(formatSafeError(error).includes(BOT_TOKEN), false);
    return true;
  });
  assert.equal(calls.map(({ url }) => url.pathname.split("/").at(-1)).join(","), "getMe,getWebhookInfo");
  assert.equal(calls.some(({ url }) => url.pathname.endsWith("/getUpdates") || url.pathname.endsWith("/deleteWebhook")), false);
  assert.equal(wrote, false);
  assert.equal((await stat(inputPath)).mode & 0o777, 0o600);
});

test("multiple private /start users fail without an explicit expected ID", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl, calls } = fakeTelegram({ updates: [privateStart(555001), privateStart(555002)] });
  let wrote = false;
  await assert.rejects(() => runTelegramCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeTelegramSecret: async () => { wrote = true; },
    now: () => FIXED_NOW,
  }), (error) => {
    assert.equal(formatSafeError(error), "Setup failed at telegram-chat-ambiguous. Private chat IDs: 555001, 555002.");
    assert.equal(formatSafeError(error).includes(BOT_TOKEN), false);
    assert.equal(formatSafeError(error).includes("private-user-name"), false);
    return true;
  });
  assert.equal(wrote, false);
  assert.equal(calls.some(({ url }) => url.pathname.endsWith("/sendMessage")), false);
});

test("explicit expected chat ID resolves multiple private /start users", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath, "555002");
  const { fetchImpl } = fakeTelegram({ updates: [privateStart(555001), privateStart(555002)] });
  let writtenToken;
  const result = await runTelegramCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeTelegramSecret: async ({ botToken }) => { writtenToken = botToken; },
    now: () => FIXED_NOW,
  });
  assert.equal(result.chatId, "555002");
  assert.equal(writtenToken, BOT_TOKEN);
});

test("stale /start updates cannot select a private chat", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const oldStart = privateStart(555001);
  oldStart.message.date -= 16 * 60;
  const { fetchImpl } = fakeTelegram({ updates: [oldStart] });
  let wrote = false;
  await assert.rejects(() => runTelegramCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeTelegramSecret: async () => { wrote = true; },
    now: () => FIXED_NOW,
  }), (error) => {
    assert.equal(formatSafeError(error), "Setup failed at telegram-chat-not-found.");
    return true;
  });
  assert.equal(wrote, false);
});

test("Telegram errors expose only stage, HTTP status, and numeric provider code", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl } = fakeTelegram({ getMeError: true });
  await assert.rejects(() => runTelegramCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeTelegramSecret: async () => assert.fail("should not write"),
    now: () => FIXED_NOW,
  }), (error) => {
    const output = formatSafeError(error);
    assert.equal(output, "Setup failed at telegram-get-me (HTTP 401, Telegram code 401).");
    assert.equal(output.includes(BOT_TOKEN), false);
    assert.equal(output.includes("invalid token"), false);
    assert.equal(output.includes("api.telegram.org"), false);
    return true;
  });
});

test("Wrangler stores only TELEGRAM_BOT_TOKEN with the value on stdin", async (t) => {
  const { repoRoot } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  let argv;
  let stdinValue;
  const child = {
    stdout: { on() {} },
    stderr: { on() {} },
    stdin: { on() {}, end(value) { stdinValue = value; queueMicrotask(() => child.closeHandler(0)); } },
    on(event, handler) { if (event === "close") child.closeHandler = handler; },
  };
  await writeTelegramTokenWithWrangler({
    repoRoot,
    botToken: BOT_TOKEN,
    spawnImpl: (_file, args) => { argv = args; return child; },
  });
  assert.deepEqual(argv, ["secret", "put", "TELEGRAM_BOT_TOKEN"]);
  assert.equal(stdinValue, `${BOT_TOKEN}\n`);
  assert.equal(argv.includes(BOT_TOKEN), false);
});
