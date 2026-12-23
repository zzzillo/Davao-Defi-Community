import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildTelegramAlertRetrySql } from "./telegram-alert-retry-sql.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const wranglerEntry = path.join(packageRoot, "node_modules", "wrangler", "bin", "wrangler.js");

function usage() {
  return `Facebook forwarder operator (authenticated Wrangler D1 access required)

  node tools/operator.mjs inspect <page-id> <post-id>
  node tools/operator.mjs inbox retry <page-id> <post-id>
  node tools/operator.mjs inbox skip <page-id> <post-id>
  node tools/operator.mjs delivery retry <page-id> <post-id> <discord|telegram> [--ack-duplicate-risk]
  node tools/operator.mjs delivery skip <page-id> <post-id> <discord|telegram>
  node tools/operator.mjs delivery mark-delivered <page-id> <post-id> <discord|telegram> <message-id>
  node tools/operator.mjs telegram-alert retry <page-id> <post-id> <review-version> [--ack-duplicate-risk]

Inspect a held delivery before retrying it. Retry resets that destination's
manual attempt budget; sent rows and active sending claims cannot be retried.
Inbox retry/skip applies only to canonical rows. Frozen AI jobs must use their
private Telegram review actions. A definite Telegram 4xx alert rejection can
be retried after correcting configuration. An uncertain alert needs the
duplicate-risk acknowledgement after checking its state.`;
}

export function sqlLiteral(value) {
  if (typeof value !== "string" || value.includes("\0")) throw new Error("invalid text value");
  return `'${value.replaceAll("'", "''")}'`;
}

function validatePageId(value) {
  if (!/^\d{1,32}$/.test(value)) throw new Error("page-id must contain only digits");
  return value;
}

function validatePostId(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 512) {
    throw new Error("post-id must contain 1 to 512 characters");
  }
  return value;
}

function validateDestination(value) {
  if (value !== "discord" && value !== "telegram") throw new Error("destination must be discord or telegram");
  return value;
}

function predicates(pageId, postId, destination) {
  const where = `page_id = ${sqlLiteral(pageId)} AND post_id = ${sqlLiteral(postId)}`;
  return destination ? `${where} AND destination = ${sqlLiteral(destination)}` : where;
}

export function buildSql(args) {
  const [command, action, rawPageId, rawPostId, rawDestination, extra] = args;
  if (command === "inspect" && args.length === 3) {
    const pageId = validatePageId(action);
    const postId = validatePostId(rawPageId);
    const where = predicates(pageId, postId);
    return `SELECT 'inbox' AS record_type, page_id, post_id, status, received_at, last_received_at,
  fetch_attempts, next_fetch_at, canonical_created_time, canonical_created_time_utc,
  canonical_type, canonical_permalink, normalized_message, hold_reason, last_error_code
FROM post_inbox WHERE ${where};
SELECT 'delivery' AS record_type, page_id, post_id, destination, status, payload,
  attempt_count, next_attempt_at, message_id, last_error_code, updated_at
FROM post_deliveries WHERE ${where} ORDER BY destination;
SELECT 'ai_headline_job' AS record_type, page_id, post_id, state, processing_phase,
  result_status, review_status, review_version, attempt_version, safe_reason,
  caption_request_count, image_request_count, caption_prompt_tokens, caption_output_tokens,
  caption_thought_tokens, image_prompt_tokens, image_output_tokens, image_thought_tokens,
  missing_alert_version, created_at, updated_at
FROM post_headline_jobs WHERE ${where};
SELECT 'telegram_review_alert' AS record_type, page_id, post_id, review_version, status,
  attempt_count, next_attempt_at_ms, message_id, safe_reason, last_error_code, updated_at
FROM telegram_review_alerts WHERE ${where} ORDER BY review_version DESC LIMIT 20;
SELECT 'ai_generation_cooldown' AS record_type, cooldown_key, until_epoch_ms, reason_code, updated_at
FROM ai_generation_cooldowns WHERE cooldown_key = 'gemini';
SELECT 'failed_queue_audit' AS record_type, queue_name, page_id, post_id, failure_code,
  attempts, first_seen_at, last_seen_at
FROM failed_queue_audit WHERE page_id = ${sqlLiteral(pageId)} AND post_id = ${sqlLiteral(postId)};`;
  }

  if (command === "inbox" && (action === "retry" || action === "skip") && args.length === 4) {
    const pageId = validatePageId(rawPageId);
    const postId = validatePostId(rawPostId);
    const where = predicates(pageId, postId);
    if (action === "retry") {
      return `SELECT 'Frozen AI headline job: inbox retry is blocked; use its Telegram review actions.' AS operator_notice
WHERE EXISTS (SELECT 1 FROM post_headline_jobs WHERE ${where});
UPDATE post_inbox
SET status = 'pending', fetch_attempts = 0, next_fetch_at = NULL,
  canonical_created_time = NULL, canonical_created_time_utc = NULL,
  canonical_from_id = NULL, canonical_is_published = NULL, canonical_type = NULL,
  canonical_permalink = NULL, normalized_message = NULL, hold_reason = NULL,
  last_error_code = 'operator_manual_retry', fetch_claim_token = NULL,
  recovery_claim_token = NULL, recovery_claim_until = NULL, updated_at = CURRENT_TIMESTAMP
WHERE ${where} AND status IN ('held', 'failed')
  AND NOT EXISTS (SELECT 1 FROM post_headline_jobs WHERE ${where})
RETURNING page_id, post_id, status, fetch_attempts;`;
    }
    return `SELECT 'Frozen AI headline job: inbox skip is blocked; use its Telegram review actions.' AS operator_notice
WHERE EXISTS (SELECT 1 FROM post_headline_jobs WHERE ${where});
UPDATE post_inbox
SET status = 'ignored', next_fetch_at = NULL, hold_reason = 'operator_skipped',
  last_error_code = NULL, fetch_claim_token = NULL, recovery_claim_token = NULL,
  recovery_claim_until = NULL, updated_at = CURRENT_TIMESTAMP
WHERE ${where} AND status IN ('held', 'failed')
  AND NOT EXISTS (SELECT 1 FROM post_headline_jobs WHERE ${where})
RETURNING page_id, post_id, status;`;
  }

  if (command === "delivery" && action === "retry" && (args.length === 5 || args.length === 6)) {
    const pageId = validatePageId(rawPageId);
    const postId = validatePostId(rawPostId);
    const destination = validateDestination(rawDestination);
    const acknowledgment = extra === "--ack-duplicate-risk" && args.length === 6;
    if (args.length === 6 && !acknowledgment) throw new Error("unknown delivery retry option");
    const retryableStates = acknowledgment
      ? "('pending', 'blocked', 'held', 'skipped')"
      : "('pending', 'blocked', 'skipped')";
    return `UPDATE post_deliveries
SET status = 'pending', attempt_count = 0, next_attempt_at = NULL, claim_token = NULL,
  last_error_code = 'operator_manual_retry', updated_at = CURRENT_TIMESTAMP
WHERE ${predicates(pageId, postId, destination)}
  AND status IN ${retryableStates}
RETURNING page_id, post_id, destination, status, attempt_count;`;
  }

  if (command === "delivery" && action === "skip" && args.length === 5) {
    const pageId = validatePageId(rawPageId);
    const postId = validatePostId(rawPostId);
    const destination = validateDestination(rawDestination);
    return `UPDATE post_deliveries
SET status = 'skipped', next_attempt_at = NULL, claim_token = NULL,
  last_error_code = 'operator_skipped', updated_at = CURRENT_TIMESTAMP
WHERE ${predicates(pageId, postId, destination)}
  AND status IN ('pending', 'blocked', 'held', 'skipped')
RETURNING page_id, post_id, destination, status;`;
  }

  if (command === "delivery" && action === "mark-delivered" && args.length === 6) {
    const pageId = validatePageId(rawPageId);
    const postId = validatePostId(rawPostId);
    const destination = validateDestination(rawDestination);
    const messageId = extra;
    if (!/^\d{1,64}$/.test(messageId ?? "") || /^0+$/.test(messageId ?? "")) {
      throw new Error("message-id must be a positive integer");
    }
    return `UPDATE post_deliveries
SET status = 'sent', message_id = ${sqlLiteral(messageId)}, next_attempt_at = NULL,
  claim_token = NULL, last_error_code = 'operator_confirmed_delivery', updated_at = CURRENT_TIMESTAMP
WHERE ${predicates(pageId, postId, destination)}
  AND status IN ('pending', 'blocked', 'held', 'skipped')
RETURNING page_id, post_id, destination, status, message_id;`;
  }

  if (command === "telegram-alert" && action === "retry" && (args.length === 5 || args.length === 6)) {
    const pageId = validatePageId(rawPageId);
    const postId = validatePostId(rawPostId);
    const reviewVersion = Number(rawDestination);
    if (!Number.isSafeInteger(reviewVersion) || reviewVersion < 1 || reviewVersion > 1_000_000) {
      throw new Error("review-version must be an integer between 1 and 1000000");
    }
    const acknowledgment = args.length === 6 && extra === "--ack-duplicate-risk";
    if (args.length === 6 && !acknowledgment) throw new Error("unknown Telegram alert retry option");
    return buildTelegramAlertRetrySql(pageId, postId, reviewVersion, acknowledgment);
  }

  throw new Error("invalid operator command");
}

export function wranglerArguments(sqlFile) {
  return ["d1", "execute", "DB", "--remote", "--file", sqlFile, "--json"];
}

export async function runWranglerSql(sql, spawnImpl = spawn) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ddc-forwarder-operator-"));
  const sqlFile = path.join(directory, "operation.sql");
  try {
    await writeFile(sqlFile, `${sql.trim()}\n`, { encoding: "utf8", mode: 0o600 });
    const args = wranglerArguments(sqlFile);
    await new Promise((resolve, reject) => {
      const child = spawnImpl(process.execPath, [wranglerEntry, ...args], {
        cwd: packageRoot,
        env: process.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr.trim() || `Wrangler exited with status ${code}`));
      });
    }).then((stdout) => process.stdout.write(String(stdout)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main(args) {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const sql = buildSql(args);
  await runWranglerSql(sql);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`operator_error: ${error.message}\n`);
    process.exitCode = 1;
  });
}
