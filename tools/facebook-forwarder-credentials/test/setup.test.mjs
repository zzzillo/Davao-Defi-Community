import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  APP_ID,
  GRAPH_VERSION,
  PAGE_ID,
  REQUIRED_SCOPES,
  formatSafeError,
  getCredentialPath,
  initCredentialInput,
  runCredentialSetup,
  writePageTokenWithWrangler,
} from "../lib/setup.mjs";

const USER_SECRET = "unit-test-app-secret-0123456789";
const RAW_USER_TOKEN = "unit-test-user-token-0123456789-abcdefghijklmnopqrstuvwxyz";
const LONG_USER_TOKEN = "unit-test-long-lived-user-token-0123456789-abcdefghijklmnopqrstuvwxyz";
const PAGE_TOKEN = "unit-test-page-token-0123456789-abcdefghijklmnopqrstuvwxyz";
const FIXED_NOW = Date.UTC(2026, 11, 2, 0, 0, 0);

async function makeRepo() {
  const repoRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "forwarder-credentials-test-")));
  const workerRoot = path.join(repoRoot, "workers/facebook-post-forwarder");
  await mkdir(workerRoot, { recursive: true });
  await writeFile(path.join(workerRoot, "wrangler.jsonc"), JSON.stringify({
    name: "ddc-facebook-forwarder",
    account_id: "d1e0c7d164ec23ddd140692aa7e3ea34",
    vars: { FACEBOOK_PAGE_ID: PAGE_ID, DELIVERY_ENABLED: "false" },
  }));
  return { repoRoot, workerRoot, inputPath: getCredentialPath(repoRoot) };
}

async function writeInput(inputPath) {
  await writeFile(inputPath, JSON.stringify({
    META_APP_SECRET: USER_SECRET,
    META_USER_ACCESS_TOKEN: RAW_USER_TOKEN,
  }), { mode: 0o600 });
  await chmod(inputPath, 0o600);
}

function debugData(type, { appId = APP_ID, expiresAt, profileId, nowSeconds } = {}) {
  const data = {
    app_id: appId,
    type,
    is_valid: true,
    expires_at: expiresAt,
    data_access_expires_at: nowSeconds + 80 * 24 * 60 * 60,
    scopes: [...REQUIRED_SCOPES, "public_profile"],
    granular_scopes: REQUIRED_SCOPES.map((scope) => ({ scope, target_ids: [PAGE_ID] })),
  };
  if (profileId !== undefined) data.profile_id = profileId;
  return { data };
}

function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fakeMetaFetch({ wrongApp = false, multiplePages = false, initialError = false, invalidUserToken = false, shortExchange = false, pageTasks = ["MODERATE"] } = {}) {
  const calls = [];
  const nowSeconds = Math.floor(FIXED_NOW / 1000);
  let subscriptionReads = 0;
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, options });
    const endpoint = url.pathname.replace(`/${GRAPH_VERSION}/`, "");
    if (endpoint === "debug_token") {
      const token = url.searchParams.get("input_token");
      if (initialError && token === RAW_USER_TOKEN) {
        return response({
          error: { code: 190, message: `private ${USER_SECRET} ${RAW_USER_TOKEN}` },
          paging: { next: `https://example.invalid/?token=${RAW_USER_TOKEN}` },
        }, 400);
      }
      if (token === RAW_USER_TOKEN || token === LONG_USER_TOKEN) {
        const body = debugData("USER", {
          appId: wrongApp ? "0000000000000000" : APP_ID,
          expiresAt: invalidUserToken && token === RAW_USER_TOKEN
            ? nowSeconds - 3600
            : token === RAW_USER_TOKEN ? nowSeconds + 3600 : nowSeconds + 55 * 24 * 60 * 60,
          nowSeconds,
        });
        if (invalidUserToken && token === RAW_USER_TOKEN) body.data.is_valid = false;
        return response(body);
      }
      if (token === PAGE_TOKEN) {
        return response(debugData("PAGE", { expiresAt: 0, profileId: PAGE_ID, nowSeconds }));
      }
      return response({ error: { code: 190, message: "unknown token" } }, 400);
    }
    if (endpoint === "oauth/access_token") {
      return response({
        access_token: LONG_USER_TOKEN,
        expires_in: shortExchange ? 60 * 60 : 55 * 24 * 60 * 60,
      });
    }
    if (endpoint === "me/accounts") {
      const pages = [{ id: PAGE_ID, access_token: PAGE_TOKEN, tasks: pageTasks }];
      if (multiplePages) pages.push({ id: "999999999999999", access_token: "other-page-token", tasks: pageTasks });
      return response({ data: pages, summary: { total_count: pages.length } });
    }
    if (endpoint === PAGE_ID) return response({ id: PAGE_ID });
    if (endpoint === `${PAGE_ID}/posts`) return response({ data: [{ id: `${PAGE_ID}_1234567890`, from: { id: PAGE_ID } }] });
    if (endpoint === `${PAGE_ID}/subscribed_apps`) {
      if (options.method === "POST") return response({ success: true });
      subscriptionReads += 1;
      if (subscriptionReads === 1) return response({ data: [] });
      return response({ data: [{ id: APP_ID, subscribed_fields: ["feed"] }] });
    }
    throw new Error("Unexpected mock endpoint.");
  };
  return { fetchImpl, calls };
}

test("init creates an ignored private template without overwriting", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));

  const createdPath = await initCredentialInput({ repoRoot, isIgnored: () => true });
  assert.equal(createdPath, inputPath);
  const fileStat = await stat(inputPath);
  assert.equal(fileStat.mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(inputPath, "utf8")), {
    META_APP_SECRET: "REPLACE_WITH_META_APP_SECRET",
    META_USER_ACCESS_TOKEN: "REPLACE_WITH_FRESH_USER_ACCESS_TOKEN",
  });
  await assert.rejects(() => initCredentialInput({ repoRoot, isIgnored: () => true }));
});

test("init refuses an ignored lexical path whose workers parent is a symlink", async (t) => {
  const { repoRoot } = await makeRepo();
  const outsideRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "forwarder-credentials-outside-")));
  t.after(async () => {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  });
  const workersPath = path.join(repoRoot, "workers");
  const movedWorkers = path.join(outsideRoot, "workers");
  await rename(workersPath, movedWorkers);
  await symlink(movedWorkers, workersPath, "dir");
  let ignoreChecks = 0;
  await assert.rejects(() => initCredentialInput({
    repoRoot,
    isIgnored: () => { ignoreChecks += 1; return true; },
  }), (error) => {
    assert.match(formatSafeError(error), /^Setup failed at private-input-path\.$/);
    return true;
  });
  assert.equal(ignoreChecks, 0);
  await assert.rejects(() => stat(path.join(movedWorkers, "facebook-post-forwarder/.dev.vars.meta-setup")));
});

test("credential read refuses a package parent symlink before ignore checks or network access", async (t) => {
  const { repoRoot, workerRoot, inputPath } = await makeRepo();
  const outsideRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "forwarder-credentials-package-outside-")));
  t.after(async () => {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  });
  await rename(workerRoot, path.join(outsideRoot, "facebook-post-forwarder"));
  await writeInput(path.join(outsideRoot, "facebook-post-forwarder/.dev.vars.meta-setup"));
  await symlink(path.join(outsideRoot, "facebook-post-forwarder"), workerRoot, "dir");
  let ignoreChecks = 0;
  let fetches = 0;
  await assert.rejects(() => runCredentialSetup({
    repoRoot,
    fetchImpl: async () => { fetches += 1; throw new Error("network should not run"); },
    isIgnored: () => { ignoreChecks += 1; return true; },
    writePageSecret: async () => assert.fail("should not write"),
  }), (error) => {
    assert.match(formatSafeError(error), /^Setup failed at private-input-path\.$/);
    return true;
  });
  assert.equal(ignoreChecks, 0);
  assert.equal(fetches, 0);
});

test("read-only Page grant with MODERATE task validates Page, installs feed hook, and writes only the secret", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl, calls } = fakeMetaFetch();
  const writes = [];
  const result = await runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async (args) => writes.push(args),
  });

  assert.deepEqual(writes, [{ repoRoot, pageToken: PAGE_TOKEN }]);
  assert.equal(result.appId, APP_ID);
  assert.equal(result.pageId, PAGE_ID);
  assert.equal(result.subscription, "feed");
  assert.equal(result.existingOwnedPostShape, "verified");
  assert.equal(result.deliveryEnabled, false);
  assert.equal(result.inputRemoved, true);
  assert.deepEqual(REQUIRED_SCOPES, [
    "pages_manage_metadata",
    "pages_read_engagement",
    "pages_read_user_content",
    "pages_show_list",
  ]);
  assert.equal(REQUIRED_SCOPES.includes("pages_manage_posts"), false);
  await assert.rejects(() => stat(inputPath));
  assert.equal(calls.filter(({ url }) => url.pathname.endsWith("/subscribed_apps")).length, 3);
  assert.equal(calls.some(({ url, options }) => url.pathname.endsWith("/feed") && options.method === "POST"), false);
  assert.ok(calls.some(({ options }) => options.headers?.get("Authorization") === `Bearer ${LONG_USER_TOKEN}`));
});

test("Page setup does not require CREATE_CONTENT when MODERATE is present", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl } = fakeMetaFetch({ pageTasks: ["MODERATE"] });
  let wrote = false;
  await runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async () => { wrote = true; },
  });
  assert.equal(wrote, true);
});

test("read-only Page setup accepts a documented MANAGE-only task grant", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl } = fakeMetaFetch({ pageTasks: ["MANAGE"] });
  let wrote = false;
  await runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async () => { wrote = true; },
  });
  assert.equal(wrote, true);
});

test("Page setup does not substitute CREATE_CONTENT for the documented read task", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl } = fakeMetaFetch({ pageTasks: ["CREATE_CONTENT"] });
  let wrote = false;
  await assert.rejects(() => runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async () => { wrote = true; },
  }), (error) => {
    assert.equal(formatSafeError(error), "Setup failed at page-task-access.");
    return true;
  });
  assert.equal(wrote, false);
});

test("wrong app identity fails before Page access or secret write", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl } = fakeMetaFetch({ wrongApp: true });
  let wrote = false;
  await assert.rejects(() => runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async () => { wrote = true; },
  }), (error) => {
    assert.match(formatSafeError(error), /^Setup failed at user-token-debug\.$/);
    return true;
  });
  assert.equal(wrote, false);
});

test("invalid or expired user token fails before Page subscription or secret write", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl, calls } = fakeMetaFetch({ invalidUserToken: true });
  let wrote = false;
  await assert.rejects(() => runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async () => { wrote = true; },
  }), (error) => {
    assert.match(formatSafeError(error), /^Setup failed at user-token-debug\.$/);
    return true;
  });
  assert.equal(calls.some(({ url }) => url.pathname.endsWith("/subscribed_apps")), false);
  assert.equal(wrote, false);
});

test("short-lived token exchange fails before Page subscription or secret write", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl, calls } = fakeMetaFetch({ shortExchange: true });
  let wrote = false;
  await assert.rejects(() => runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async () => { wrote = true; },
  }), (error) => {
    assert.match(formatSafeError(error), /^Setup failed at user-token-exchange-lifetime\.$/);
    return true;
  });
  assert.equal(calls.some(({ url }) => url.pathname.endsWith("/subscribed_apps")), false);
  assert.equal(wrote, false);
});

test("multiple accessible Pages fail closed before Page subscription or secret write", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl, calls } = fakeMetaFetch({ multiplePages: true });
  let wrote = false;
  await assert.rejects(() => runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async () => { wrote = true; },
  }), (error) => {
    assert.match(formatSafeError(error), /^Setup failed at page-list-scope\.$/);
    return true;
  });
  assert.equal(wrote, false);
  assert.equal(calls.some(({ url }) => url.pathname.endsWith("/subscribed_apps")), false);
});

test("provider errors are reduced to stage, status, and code", async (t) => {
  const { repoRoot, inputPath } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeInput(inputPath);
  const { fetchImpl } = fakeMetaFetch({ initialError: true });
  await assert.rejects(() => runCredentialSetup({
    repoRoot,
    fetchImpl,
    isIgnored: () => true,
    now: () => FIXED_NOW,
    writePageSecret: async () => assert.fail("should not write"),
  }), (error) => {
    const output = formatSafeError(error);
    assert.equal(output, "Setup failed at user-token-debug (HTTP 400, Meta code 190).");
    assert.equal(output.includes(USER_SECRET), false);
    assert.equal(output.includes(RAW_USER_TOKEN), false);
    assert.equal(output.includes("https://"), false);
    return true;
  });
});

test("Wrangler receives the Page token only on stdin; argv and captured child output stay private", async (t) => {
  const { repoRoot } = await makeRepo();
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const calls = [];
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter();
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = new EventEmitter();
  child.stdin.end = (value) => {
    child.input = value;
    stdout.emit("data", Buffer.from(`echo ${PAGE_TOKEN}`));
    stderr.emit("data", Buffer.from(`diagnostic ${USER_SECRET}`));
    queueMicrotask(() => child.emit("close", 0));
  };
  child.kill = () => {};
  const spawnImpl = (executable, args, options) => {
    calls.push({ executable, args, options });
    return child;
  };

  const publicOutput = { stdout: "", stderr: "" };
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  process.stdout.write = function captureStdout(chunk) {
    publicOutput.stdout += String(chunk);
    return true;
  };
  process.stderr.write = function captureStderr(chunk) {
    publicOutput.stderr += String(chunk);
    return true;
  };
  let completed;
  try {
    completed = await writePageTokenWithWrangler({ repoRoot, pageToken: PAGE_TOKEN, spawnImpl });
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
  }
  assert.equal(completed, undefined);
  assert.deepEqual(calls[0].args, ["secret", "put", "META_PAGE_ACCESS_TOKEN"]);
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[0].options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(child.input, `${PAGE_TOKEN}\n`);
  assert.equal(calls[0].args.includes(PAGE_TOKEN), false);
  assert.equal(calls[0].args.includes(USER_SECRET), false);
  assert.equal(publicOutput.stdout.includes(PAGE_TOKEN), false);
  assert.equal(publicOutput.stdout.includes(USER_SECRET), false);
  assert.equal(publicOutput.stderr.includes(PAGE_TOKEN), false);
  assert.equal(publicOutput.stderr.includes(USER_SECRET), false);
});
