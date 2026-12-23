import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { buildTelegramAlertRetrySql } from "../tools/telegram-alert-retry-sql.mjs";

const PAGE_ID = "123456789012345";

async function seedAlert(postId: string, options: {
  reviewVersion?: number;
  alertVersion?: number;
  reviewStatus?: "open" | "released" | "skipped";
  status?: "held" | "sending" | "sent";
  lastErrorCode?: string;
  updatedAt?: string;
} = {}) {
  const now = new Date().toISOString();
  const reviewVersion = options.reviewVersion ?? 1;
  const alertVersion = options.alertVersion ?? reviewVersion;
  const permalink = `https://www.facebook.com/DavaoDeFiCommunity/posts/${postId}`;
  await env.DB.prepare(
    `INSERT INTO post_inbox (
       page_id, post_id, status, received_at, last_received_at, last_webhook_verb, last_webhook_item,
       canonical_created_time, canonical_from_id, canonical_is_published, canonical_type,
       canonical_permalink, normalized_message, hold_reason, created_at, updated_at
     ) VALUES (?, ?, 'held', ?, ?, 'add', 'post', '2026-06-01T00:00:00Z', ?, 1,
       'text', ?, NULL, 'ai_caption_needs_review', ?, ?)`,
  ).bind(PAGE_ID, postId, now, now, PAGE_ID, permalink, now, now).run();
  await env.DB.prepare(
    `INSERT INTO post_headline_jobs (
       page_id, post_id, state, processing_phase, frozen_caption, frozen_image_state,
       frozen_permalink, result_status, safe_reason, review_version, attempt_version,
       review_status, created_at, updated_at
     ) VALUES (?, ?, 'needs_review', 'complete', 'Frozen caption', 'missing', ?, 'needs_review',
       'ai_caption_needs_review', ?, 1, ?, ?, ?)`,
  ).bind(PAGE_ID, postId, permalink, reviewVersion, options.reviewStatus ?? "open", now, now).run();
  await env.DB.prepare(
    `INSERT INTO telegram_review_alerts (
       page_id, post_id, review_version, status, attempt_count, message_id, claim_token,
       last_error_code, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
  ).bind(
    PAGE_ID,
    postId,
    alertVersion,
    options.status ?? "held",
    options.status === "sent" ? `700${postId.length}` : null,
    options.status === "sending" ? "active-claim" : null,
    options.lastErrorCode ?? "telegram_review_http_401",
    now,
    options.updatedAt ?? now,
  ).run();
}

async function retry(postId: string, version = 1, acknowledgeDuplicateRisk = false) {
  return env.DB.prepare(buildTelegramAlertRetrySql(
    PAGE_ID,
    postId,
    version,
    acknowledgeDuplicateRisk,
  )).run();
}

describe("operator Telegram alert retry SQL", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM telegram_review_alerts").run();
    await env.DB.prepare("DELETE FROM post_deliveries").run();
    await env.DB.prepare("DELETE FROM post_headline_jobs").run();
    await env.DB.prepare("DELETE FROM post_inbox").run();
  });

  it.each([400, 401])("requeues a held confirmed HTTP %i rejection for the current open review", async (status) => {
    const postId = `http_${status}`;
    await seedAlert(postId, { lastErrorCode: `telegram_review_http_${status}` });
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO post_deliveries (
         page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
       ) VALUES (?, ?, 'discord', 'pending', 'Frozen public payload', 1, ?, ?)`,
    ).bind(PAGE_ID, postId, now, now).run();

    const result = await retry(postId);

    expect(result.meta.changes).toBe(1);
    expect(await env.DB.prepare(
      "SELECT status, attempt_count, next_attempt_at_ms, message_id, last_error_code FROM telegram_review_alerts WHERE post_id = ?",
    ).bind(postId).first()).toMatchObject({
      status: "pending", attempt_count: 0, next_attempt_at_ms: null, message_id: null,
      last_error_code: "operator_manual_retry",
    });
    expect(await env.DB.prepare(
      "SELECT state, review_status, review_version FROM post_headline_jobs WHERE post_id = ?",
    ).bind(postId).first()).toEqual({ state: "needs_review", review_status: "open", review_version: 1 });
    expect(await env.DB.prepare(
      "SELECT destination, status, payload, attempt_count FROM post_deliveries WHERE post_id = ?",
    ).bind(postId).first()).toEqual({
      destination: "discord", status: "pending", payload: "Frozen public payload", attempt_count: 1,
    });
  });

  it("does not retry a stale alert version or a closed review", async () => {
    await seedAlert("stale_version", { reviewVersion: 2, alertVersion: 1 });
    await seedAlert("closed_review", { reviewStatus: "skipped" });

    expect((await retry("stale_version", 1)).meta.changes).toBe(0);
    expect((await retry("closed_review", 1)).meta.changes).toBe(0);
    expect(await env.DB.prepare(
      "SELECT status, last_error_code FROM telegram_review_alerts WHERE post_id IN ('stale_version', 'closed_review') ORDER BY post_id",
    ).all()).toMatchObject({
      results: [
        { status: "held", last_error_code: "telegram_review_http_401" },
        { status: "held", last_error_code: "telegram_review_http_401" },
      ],
    });
  });

  it("keeps uncertain, active sending, and sent alerts protected without acknowledgement", async () => {
    await seedAlert("uncertain", { lastErrorCode: "telegram_review_send_uncertain" });
    await seedAlert("active_sending", { status: "sending" });
    await seedAlert("sent_alert", { status: "sent" });

    expect((await retry("uncertain")).meta.changes).toBe(0);
    expect((await retry("active_sending", 1, true)).meta.changes).toBe(0);
    expect((await retry("sent_alert", 1, true)).meta.changes).toBe(0);
    expect((await retry("uncertain", 1, true)).meta.changes).toBe(1);
    expect(await env.DB.prepare(
      "SELECT status FROM telegram_review_alerts WHERE post_id = 'uncertain'",
    ).first()).toEqual({ status: "pending" });
  });
});
