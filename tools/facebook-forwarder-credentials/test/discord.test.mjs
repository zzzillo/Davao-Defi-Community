import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DISCORD_CHANNEL_ID,
  DISCORD_GUILD_ID,
  formatSafeError,
  getDiscordCredentialPath,
  initDiscordCredentialInput,
  runDiscordCredentialSetup,
  writeDiscordWebhookWithWrangler,
} from "../lib/setup.mjs";

const WEBHOOK_ID = "1470000000000000000";
const WEBHOOK_TOKEN = "synthetic-discord-webhook-token_ABC.123-456";
const WEBHOOK_URL = `https://discord.com/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`;

async function makeRepo() {
  const repoRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "forwarder-discord-test-")));
  const workerRoot = path.join(repoRoot, "workers/facebook-post-forwarder");
  await mkdir(workerRoot, { recursive: true });
  await writeFile(path.join(workerRoot, "wrangler.jsonc"), JSON.stringify({
    name: "ddc-facebook-forwarder",
    account_id: "d1e0c7d164ec23ddd140692aa7e3ea34",
    vars: { FACEBOOK_PAGE_ID: "104847879058768", DELIVERY_ENABLED: "false" },
  }));
  return { repoRoot, inputPath: getDiscordCredentialPath(repoRoot) };
}

async function writeInput(inputPath, webhookUrl = WEBHOOK_URL) {
  await writeFile(inputPath, JSON.stringify({ DISCORD_WEBHOOK_URL: webhookUrl }), { mode: 0o600 });
  await chmod(inputPath, 0o600);
}

function discordResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fakeDiscord({ identity = {}, status = 200, body = null } = {}) {
  const calls = [];
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, options });
    return discordResponse(body ?? {
      id: WEBHOOK_ID,
      type: 1,
      guild_id: DISCORD_GUILD_ID,
      channel_id: DISCORD_CHANNEL_ID,
      ...identity,
    }, status);
  };
  return { fetchImpl, calls };
}

test("Discord init creates an ignored, mode-0600 URL-only template without overwriting", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const created = await initDiscordCredentialInput({ repoRoot, isIgnored: () => true });
  assert.equal(created, inputPath);
  assert.equal((await stat(inputPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(inputPath, "utf8")), {
    DISCORD_WEBHOOK_URL: "REPLACE_WITH_DISCORD_WEBHOOK_URL",
  });
  await assert.rejects(() => initDiscordCredentialInput({ repoRoot, isIgnored: () => true }));
});

test("Discord setup verifies the exact guild and channel with one GET, configures the URL, and removes input", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl, calls } = fakeDiscord();
  const writes = [];
  const result = await runDiscordCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeDiscordSecret: async (args) => writes.push(args),
  });
  assert.deepEqual(result, {
    guildId: DISCORD_GUILD_ID,
    channelId: DISCORD_CHANNEL_ID,
    inputRemoved: true,
  });
  assert.deepEqual(writes, [{ repoRoot, webhookUrl: WEBHOOK_URL }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(calls[0].options.cache, "no-store");
  assert.equal(calls[0].url.href, WEBHOOK_URL);
  assert.equal(calls.some(({ url, options }) => options.method !== "GET" || /\/messages(?:\/|$)/.test(url.pathname)), false);
  await assert.rejects(() => stat(inputPath));
});

test("Discord setup rejects URLs outside the strict HTTPS webhook URL shape before network access", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const invalidUrls = [
    `http://discord.com/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`,
    `https://evil.example/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`,
    `https://discord.com.evil.example/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`,
    `https://discord.com/api/webhooks/not-numeric/${WEBHOOK_TOKEN}`,
    `${WEBHOOK_URL}?wait=true`,
    `${WEBHOOK_URL}#fragment`,
    `https://user@discord.com/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`,
    `${WEBHOOK_URL}/extra`,
  ];
  for (const invalidUrl of invalidUrls) {
    await writeInput(inputPath, invalidUrl);
    let fetches = 0;
    await assert.rejects(() => runDiscordCredentialSetup({
      repoRoot,
      fetchImpl: async () => { fetches += 1; throw new Error("network should not run"); },
      isIgnored: () => true,
      writeDiscordSecret: async () => assert.fail("should not write"),
    }), (error) => {
      const output = formatSafeError(error);
      assert.equal(output, "Setup failed at discord-private-input-values.");
      assert.equal(output.includes(WEBHOOK_TOKEN), false);
      assert.equal(output.includes("discord.com"), false);
      return true;
    });
    assert.equal(fetches, 0);
  }
});

test("Discord identity mismatch fails without storing the webhook or deleting input", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl } = fakeDiscord({ identity: { channel_id: "1577647126416982198" } });
  let wrote = false;
  await assert.rejects(() => runDiscordCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeDiscordSecret: async () => { wrote = true; },
  }), (error) => {
    assert.equal(formatSafeError(error), "Setup failed at discord-webhook-identity.");
    assert.equal(formatSafeError(error).includes(WEBHOOK_TOKEN), false);
    return true;
  });
  assert.equal(wrote, false);
  assert.equal((await stat(inputPath)).mode & 0o777, 0o600);
});

test("Discord API errors suppress URL, webhook secret, and provider body", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl } = fakeDiscord({
    status: 401,
    body: { message: `invalid webhook ${WEBHOOK_URL}`, code: 10015 },
  });
  await assert.rejects(() => runDiscordCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    writeDiscordSecret: async () => assert.fail("should not write"),
  }), (error) => {
    const output = formatSafeError(error);
    assert.equal(output, "Setup failed at discord-webhook-verify (HTTP 401).");
    assert.equal(output.includes(WEBHOOK_URL), false);
    assert.equal(output.includes(WEBHOOK_TOKEN), false);
    assert.equal(output.includes("invalid webhook"), false);
    assert.equal(output.includes("10015"), false);
    return true;
  });
});

test("Wrangler receives DISCORD_WEBHOOK_URL on stdin only and discards echoed child output", async (t) => {
  const { repoRoot } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  let argv;
  let stdinValue;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter();
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = new EventEmitter();
  child.stdin.end = (value) => {
    stdinValue = value;
    stdout.emit("data", Buffer.from(`echo ${WEBHOOK_URL}`));
    stderr.emit("data", Buffer.from(`diagnostic ${WEBHOOK_TOKEN}`));
    queueMicrotask(() => child.emit("close", 0));
  };
  child.kill = () => {};
  await writeDiscordWebhookWithWrangler({
    repoRoot,
    webhookUrl: WEBHOOK_URL,
    spawnImpl: (_file, args) => { argv = args; return child; },
  });
  assert.deepEqual(argv, ["secret", "put", "DISCORD_WEBHOOK_URL"]);
  assert.equal(stdinValue, `${WEBHOOK_URL}\n`);
  assert.equal(argv.includes(WEBHOOK_URL), false);
  assert.equal(argv.includes(WEBHOOK_TOKEN), false);
});
