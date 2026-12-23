import test from "node:test";
import assert from "node:assert/strict";
import { buildSql, sqlLiteral, wranglerArguments } from "./operator.mjs";

test("SQL literals double embedded quotes and do not permit NUL", () => {
  assert.equal(sqlLiteral("post'); DROP TABLE post_inbox;--"), "'post''); DROP TABLE post_inbox;--'");
  assert.throws(() => sqlLiteral("bad\0id"), /invalid text value/);
});

test("inspection is read-only and covers inbox, delivery, AI, alerts, cooldown, and bounded failed audit", () => {
  const sql = buildSql(["inspect", "123456789012345", "post-id"]);
  assert.match(sql, /FROM post_inbox/);
  assert.match(sql, /FROM post_deliveries/);
  assert.match(sql, /FROM post_headline_jobs/);
  assert.match(sql, /processing_phase,.*review_status, review_version, attempt_version/s);
  assert.match(sql, /caption_prompt_tokens/);
  assert.match(sql, /FROM telegram_review_alerts/);
  assert.match(sql, /next_attempt_at_ms/);
  assert.match(sql, /FROM ai_generation_cooldowns/);
  assert.match(sql, /FROM failed_queue_audit/);
  assert.doesNotMatch(sql, /GEMINI_API_KEY|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|frozen_image_uri/);
  assert.doesNotMatch(sql, /UPDATE|DELETE|INSERT/);
});

test("canonical retry is limited to held or failed rows and starts a fresh fetch budget", () => {
  const sql = buildSql(["inbox", "retry", "123456789012345", "post-id"]);
  assert.match(sql, /status IN \('held', 'failed'\)/);
  assert.match(sql, /fetch_attempts = 0/);
  assert.match(sql, /normalized_message = NULL/);
  assert.match(sql, /Frozen AI headline job: inbox retry is blocked/);
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM post_headline_jobs/);
});

test("canonical skip cannot change ready or already sent posts", () => {
  const sql = buildSql(["inbox", "skip", "123456789012345", "post-id"]);
  assert.match(sql, /status IN \('held', 'failed'\)/);
  assert.doesNotMatch(sql, /'ready'|'sent'/);
  assert.match(sql, /Frozen AI headline job: inbox skip is blocked/);
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM post_headline_jobs/);
});

test("confirmed Telegram 4xx alert retry is guarded by the exact open version", () => {
  const sql = buildSql(["telegram-alert", "retry", "123456789012345", "post-id", "2"]);
  assert.match(sql, /status = 'held'.*telegram_review_http_4\[0-9\]\[0-9\]/s);
  assert.match(sql, /telegram_review_http_429/);
  assert.match(sql, /j\.review_version = telegram_review_alerts\.review_version/);
  assert.match(sql, /j\.review_status = 'open'/);
  assert.match(sql, /i\.status = 'held'/);
  assert.doesNotMatch(sql, /telegram_review_send_uncertain|status = 'sending'/);
  assert.doesNotMatch(sql, /post_deliveries|post_headline_jobs SET/);
  assert.doesNotMatch(sql, /'sent'/);
});

test("uncertain review alert retry requires duplicate-risk acknowledgement", () => {
  assert.throws(
    () => buildSql(["telegram-alert", "retry", "123456789012345", "post-id", "2", "--wrong"]),
    /unknown Telegram alert retry option/,
  );
  const sql = buildSql([
    "telegram-alert", "retry", "123456789012345", "post-id", "2", "--ack-duplicate-risk",
  ]);
  assert.match(sql, /status = 'pending'/);
  assert.match(sql, /attempt_count = 0/);
  assert.match(sql, /status = 'held'.*telegram_review_response_uncertain/s);
  assert.match(sql, /status = 'sending'.*julianday\(updated_at\)/s);
  assert.match(sql, /j\.review_version = telegram_review_alerts\.review_version/);
  assert.match(sql, /j\.review_status = 'open'/);
  assert.match(sql, /i\.status = 'held'/);
  assert.doesNotMatch(sql, /'sent'/);
});

test("delivery retry excludes held uncertainty until duplicate-risk acknowledgement", () => {
  const withoutAck = buildSql(["delivery", "retry", "123456789012345", "post-id", "discord"]);
  assert.match(withoutAck, /status IN \('pending', 'blocked', 'skipped'\)/);
  assert.doesNotMatch(withoutAck, /'held'|'sent'/);
  assert.match(withoutAck, /attempt_count = 0/);

  const acknowledged = buildSql([
    "delivery", "retry", "123456789012345", "post-id", "telegram", "--ack-duplicate-risk",
  ]);
  assert.match(acknowledged, /status IN \('pending', 'blocked', 'held', 'skipped'\)/);
  assert.doesNotMatch(acknowledged, /'sent'|'sending'/);
});

test("delivery skip and mark-delivered never alter a sent or active sending row", () => {
  const skip = buildSql(["delivery", "skip", "123456789012345", "post-id", "discord"]);
  assert.match(skip, /status IN \('pending', 'blocked', 'held', 'skipped'\)/);
  const delivered = buildSql(["delivery", "mark-delivered", "123456789012345", "post-id", "telegram", "777"]);
  assert.match(delivered, /status IN \('pending', 'blocked', 'held', 'skipped'\)/);
  assert.match(delivered, /message_id = '777'/);
  assert.throws(
    () => buildSql(["delivery", "mark-delivered", "123456789012345", "post-id", "telegram", "0"]),
    /positive integer/,
  );
});

test("validated operator SQL safely quotes an arbitrary bounded post ID", () => {
  const sql = buildSql(["inbox", "skip", "123456789012345", "id' OR 1=1 --"]);
  assert.match(sql, /post_id = 'id'' OR 1=1 --'/);
  assert.doesNotMatch(sql, /post_id = 'id' OR 1=1/);
  assert.throws(() => buildSql(["inbox", "retry", "not-a-page", "post-id"]), /only digits/);
});

test("Wrangler is invoked with fixed remote D1 arguments and a file path, not a shell command", () => {
  const args = wranglerArguments("/tmp/safe-operation.sql");
  assert.deepEqual(args, ["d1", "execute", "DB", "--remote", "--file", "/tmp/safe-operation.sql", "--json"]);
});
