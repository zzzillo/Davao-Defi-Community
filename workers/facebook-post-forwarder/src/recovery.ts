import { hasValidDiscordConfiguration } from "./discord-delivery";
import { normalizeUtcCutoff } from "./delivery";
import { hasValidTelegramConfiguration } from "./telegram-delivery";

const MAX_HINTS_PER_TICK = 8;
const MAX_DELIVERY_ATTEMPTS = 10;
const STALE_FETCH_MS = 60_000;
const STALE_DELIVERY_MS = 10 * 60_000;
const RECOVERY_LEASE_MS = 10 * 60_000;
const MAX_TEST_ID_LIST_LENGTH = 16_384;

export interface RecoveryEnvironment {
  DB: D1Database;
  PROCESSING_QUEUE: Queue<{
    pageId: string;
    postId: string;
    recoveryClaimToken?: string;
    aiRetryVersion?: number;
    kind?: "ai-review-alert";
    reviewVersion?: number;
  }>;
  FACEBOOK_PAGE_ID: string;
  DELIVERY_ENABLED?: string;
  DELIVERY_MODE?: string;
  TEST_POST_IDS?: string;
  ACTIVATION_CUTOFF_UTC?: string;
  DISCORD_WEBHOOK_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

interface HintCandidate {
  page_id: string;
  post_id: string;
  due_at: string;
  kind: "canonical" | "delivery" | "ai" | "missing_alert" | "review_alert" | "stale_ai" | "stale_alert";
  review_version?: number | null;
  attempt_version?: number | null;
  safe_reason?: string | null;
}

interface DeliveryGate {
  destinations: Array<"discord" | "telegram">;
  allowlist: string[] | null;
  cutoff: string | null;
}

function parseDeliveryGate(env: RecoveryEnvironment): DeliveryGate | null {
  if (env.DELIVERY_ENABLED !== "true") return null;

  const mode = env.DELIVERY_MODE ?? "test";
  if (mode === "test") {
    const rawIds = env.TEST_POST_IDS ?? "";
    if (!rawIds || rawIds.length > MAX_TEST_ID_LIST_LENGTH) return null;
    const ids = rawIds.split(",").map((value) => value.trim());
    if (ids.some((value) => value.length === 0 || value.length > 512)) return null;
    const allowlist = [...new Set(ids)];
    if (allowlist.length === 0) return null;
    return {
      destinations: configuredDestinations(env),
      allowlist,
      cutoff: null,
    };
  }

  if (mode !== "live") return null;
  const cutoff = normalizeUtcCutoff(env.ACTIVATION_CUTOFF_UTC);
  if (!cutoff) return null;
  return {
    destinations: configuredDestinations(env),
    allowlist: null,
    cutoff,
  };
}

function configuredDestinations(env: RecoveryEnvironment): Array<"discord" | "telegram"> {
  const destinations: Array<"discord" | "telegram"> = [];
  if (hasValidDiscordConfiguration(env.DISCORD_WEBHOOK_URL)) destinations.push("discord");
  if (hasValidTelegramConfiguration(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID)) destinations.push("telegram");
  return destinations;
}

async function selectCanonicalHints(
  env: RecoveryEnvironment,
  now: string,
  staleBefore: string,
): Promise<HintCandidate[]> {
  const [pending, stale] = await Promise.all([
    env.DB.prepare(
      `SELECT page_id, post_id, COALESCE(next_fetch_at, received_at) AS due_at
       FROM post_inbox
       WHERE page_id = ? AND status = 'pending'
         AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
         AND (recovery_claim_until IS NULL OR recovery_claim_until <= ?)
       ORDER BY COALESCE(next_fetch_at, received_at), received_at
       LIMIT ?`,
    )
      .bind(env.FACEBOOK_PAGE_ID, now, now, MAX_HINTS_PER_TICK)
      .all<Omit<HintCandidate, "kind">>(),
    env.DB.prepare(
      `SELECT page_id, post_id, updated_at AS due_at
       FROM post_inbox
       WHERE page_id = ? AND status = 'fetching' AND updated_at <= ?
         AND (recovery_claim_until IS NULL OR recovery_claim_until <= ?)
       ORDER BY updated_at, received_at
       LIMIT ?`,
    )
      .bind(env.FACEBOOK_PAGE_ID, staleBefore, now, MAX_HINTS_PER_TICK)
      .all<Omit<HintCandidate, "kind">>(),
  ]);

  return [
    ...pending.results.map((row) => ({ ...row, kind: "canonical" as const })),
    ...stale.results.map((row) => ({ ...row, kind: "canonical" as const })),
  ];
}

function deliveryGateSql(gate: DeliveryGate): { condition: string; bindings: unknown[] } {
  const bindings: unknown[] = [];
  const conditions: string[] = [];
  if (gate.allowlist) {
    conditions.push(`pi.post_id IN (SELECT value FROM json_each(?))`);
    bindings.push(JSON.stringify(gate.allowlist));
  }
  if (gate.cutoff) {
    conditions.push("pi.canonical_created_time_utc IS NOT NULL AND pi.canonical_created_time_utc >= ?");
    bindings.push(gate.cutoff);
  }

  return { condition: conditions.join(" AND "), bindings };
}

async function selectDeliveryHints(
  env: RecoveryEnvironment,
  gate: DeliveryGate,
  now: string,
  staleBefore: string,
): Promise<HintCandidate[]> {
  if (gate.destinations.length === 0) return [];
  const gateSelection = deliveryGateSql(gate);
  const [pendingByDestination, staleByDestination, uninitialized] = await Promise.all([
    Promise.all(gate.destinations.map((destination) =>
      env.DB.prepare(
        `SELECT d.page_id, d.post_id, COALESCE(d.next_attempt_at, d.created_at) AS due_at
         FROM post_deliveries AS d INDEXED BY post_deliveries_due_idx
         JOIN post_inbox AS pi ON pi.page_id = d.page_id AND pi.post_id = d.post_id
         WHERE d.page_id = ? AND d.destination = ? AND d.status = 'pending'
           AND d.attempt_count < ${MAX_DELIVERY_ATTEMPTS}
           AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
           AND pi.status = 'ready'
           AND (pi.recovery_claim_until IS NULL OR pi.recovery_claim_until <= ?)
           ${gateSelection.condition ? `AND ${gateSelection.condition}` : ""}
         ORDER BY COALESCE(d.next_attempt_at, d.created_at), d.post_id
         LIMIT ?`,
      )
        .bind(env.FACEBOOK_PAGE_ID, destination, now, now, ...gateSelection.bindings, MAX_HINTS_PER_TICK)
        .all<Omit<HintCandidate, "kind">>(),
    )),
    Promise.all(gate.destinations.map((destination) =>
      env.DB.prepare(
        `SELECT d.page_id, d.post_id, d.updated_at AS due_at
         FROM post_deliveries AS d INDEXED BY post_deliveries_stale_recovery_idx
         JOIN post_inbox AS pi ON pi.page_id = d.page_id AND pi.post_id = d.post_id
         WHERE d.page_id = ? AND d.destination = ? AND d.status = 'sending' AND d.updated_at <= ?
           AND pi.status = 'ready'
           AND (pi.recovery_claim_until IS NULL OR pi.recovery_claim_until <= ?)
           ${gateSelection.condition ? `AND ${gateSelection.condition}` : ""}
         ORDER BY d.updated_at, d.post_id
         LIMIT ?`,
      )
        .bind(env.FACEBOOK_PAGE_ID, destination, staleBefore, now, ...gateSelection.bindings, MAX_HINTS_PER_TICK)
        .all<Omit<HintCandidate, "kind">>(),
    )),
    env.DB.prepare(
      `SELECT pi.page_id, pi.post_id, pi.created_at AS due_at
       FROM post_inbox AS pi INDEXED BY post_inbox_uninitialized_ready_idx
       WHERE pi.page_id = ? AND pi.status = 'ready' AND pi.delivery_initialized_at IS NULL
         AND pi.normalized_message IS NOT NULL
         AND (pi.recovery_claim_until IS NULL OR pi.recovery_claim_until <= ?)
         ${gateSelection.condition ? `AND ${gateSelection.condition}` : ""}
       ORDER BY pi.created_at, pi.post_id
       LIMIT ?`,
    )
      .bind(env.FACEBOOK_PAGE_ID, now, ...gateSelection.bindings, MAX_HINTS_PER_TICK)
      .all<Omit<HintCandidate, "kind">>(),
  ]);

  return [
    ...pendingByDestination.flatMap((result) => result.results.map((row) => ({ ...row, kind: "delivery" as const }))),
    ...staleByDestination.flatMap((result) => result.results.map((row) => ({ ...row, kind: "delivery" as const }))),
    ...uninitialized.results.map((row) => ({ ...row, kind: "delivery" as const })),
  ];
}

async function selectAIAndAlertItems(
  env: RecoveryEnvironment,
  now: string,
  nowEpochMs: number,
  staleBefore: string,
  includeDueAlerts: boolean,
): Promise<HintCandidate[]> {
  const limit = `LIMIT ${MAX_HINTS_PER_TICK}`;
  const branches = [
    `SELECT 'ai' AS kind, j.page_id, j.post_id, j.updated_at AS due_at,
       NULL AS review_version, j.attempt_version, NULL AS safe_reason
     FROM post_headline_jobs AS j INDEXED BY post_headline_jobs_recovery_idx
     WHERE j.page_id = ?
       AND ((j.state = 'pending' AND j.processing_phase IN ('frozen', 'image_pending'))
         OR (j.state = 'processing' AND j.processing_phase = 'image_pending'
           AND (j.claim_until IS NULL OR j.claim_until <= ?)))
       AND (j.attempt_version = 1 OR NOT EXISTS (
         SELECT 1 FROM ai_generation_cooldowns c
         WHERE c.cooldown_key = 'gemini' AND c.until_epoch_ms > ?
       ))
       AND EXISTS (SELECT 1 FROM post_inbox i WHERE i.page_id = j.page_id AND i.post_id = j.post_id
         AND i.status = 'held' AND i.hold_reason = 'ai_processing_pending'
         AND (i.recovery_claim_until IS NULL OR i.recovery_claim_until <= ?))
     ORDER BY j.updated_at, j.post_id ${limit}`,
    `SELECT 'stale_ai' AS kind, j.page_id, j.post_id, COALESCE(j.claim_until, j.updated_at) AS due_at,
       NULL AS review_version, j.attempt_version,
       CASE j.processing_phase WHEN 'image_started' THEN 'ai_image_request_uncertain'
         ELSE 'ai_caption_request_uncertain' END AS safe_reason
     FROM post_headline_jobs AS j INDEXED BY post_headline_jobs_stale_started_idx
     WHERE j.page_id = ? AND j.state = 'processing'
       AND j.processing_phase IN ('caption_started', 'image_started')
       AND (j.claim_until IS NULL OR j.claim_until <= ?)
     ORDER BY j.claim_until, j.post_id ${limit}`,
    `SELECT 'missing_alert' AS kind, j.page_id, j.post_id, j.updated_at AS due_at,
       j.review_version, j.attempt_version, j.safe_reason
     FROM post_headline_jobs AS j INDEXED BY post_headline_jobs_missing_alert_idx
     WHERE j.page_id = ? AND j.missing_alert_version IS NOT NULL
       AND j.missing_alert_version = j.review_version AND j.review_status = 'open'
       AND j.accepted_headline IS NULL AND j.state IN ('held', 'needs_image', 'needs_review')
       AND EXISTS (SELECT 1 FROM post_inbox i WHERE i.page_id = j.page_id AND i.post_id = j.post_id
         AND i.status = 'held')
       AND NOT EXISTS (SELECT 1 FROM telegram_review_alerts a
         WHERE a.page_id = j.page_id AND a.post_id = j.post_id AND a.review_version = j.review_version)
     ORDER BY j.updated_at, j.post_id ${limit}`,
  ];
  const bindings: unknown[] = [
    env.FACEBOOK_PAGE_ID, now, nowEpochMs, now,
    env.FACEBOOK_PAGE_ID, now,
    env.FACEBOOK_PAGE_ID,
  ];

  if (includeDueAlerts) {
    branches.push(
      `SELECT 'review_alert' AS kind, a.page_id, a.post_id,
         strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(a.next_attempt_at_ms, ?) / 1000.0, 'unixepoch') AS due_at,
         a.review_version, NULL AS attempt_version, a.safe_reason
       FROM telegram_review_alerts AS a INDEXED BY telegram_review_alerts_due_idx
       JOIN post_headline_jobs AS j ON j.page_id = a.page_id AND j.post_id = a.post_id
       JOIN post_inbox AS i ON i.page_id = a.page_id AND i.post_id = a.post_id
       WHERE a.page_id = ? AND a.status = 'pending' AND a.attempt_count < 3
         AND (a.next_attempt_at_ms IS NULL OR a.next_attempt_at_ms <= ?)
         AND j.review_version = a.review_version AND j.review_status = 'open'
         AND j.accepted_headline IS NULL AND j.state IN ('held', 'needs_image', 'needs_review')
         AND i.status = 'held'
       ORDER BY COALESCE(a.next_attempt_at_ms, 0), a.updated_at, a.post_id ${limit}`,
    );
    bindings.push(nowEpochMs, env.FACEBOOK_PAGE_ID, nowEpochMs);
  }

  branches.push(
    `SELECT 'stale_alert' AS kind, a.page_id, a.post_id, a.updated_at AS due_at,
       a.review_version, NULL AS attempt_version, a.last_error_code AS safe_reason
     FROM telegram_review_alerts AS a INDEXED BY telegram_review_alerts_stale_idx
     WHERE a.page_id = ? AND a.status = 'sending' AND a.updated_at <= ?
     ORDER BY a.updated_at, a.post_id ${limit}`,
  );
  bindings.push(env.FACEBOOK_PAGE_ID, staleBefore);

  const boundedBranches = branches.map((branch, index) => `SELECT * FROM (${branch}) AS bounded_${index}`);
  const result = await env.DB.prepare(
    `WITH candidates AS (${boundedBranches.join(" UNION ALL ")})
     SELECT kind, page_id, post_id, due_at, review_version, attempt_version, safe_reason
     FROM candidates ORDER BY due_at, kind, post_id`,
  )
    .bind(...bindings)
    .all<HintCandidate>();
  return result.results;
}

async function claimHint(
  env: RecoveryEnvironment,
  candidate: HintCandidate,
  now: string,
  staleBefore: string,
): Promise<string | null> {
  const token = crypto.randomUUID();
  const leaseUntil = new Date(Date.parse(now) + RECOVERY_LEASE_MS).toISOString();
  const duePredicate = candidate.kind === "canonical"
    ? `((status = 'pending' AND (next_fetch_at IS NULL OR next_fetch_at <= ?))
        OR (status = 'fetching' AND updated_at <= ?))`
    : candidate.kind === "ai"
      ? `status = 'held' AND hold_reason = 'ai_processing_pending'
         AND EXISTS (SELECT 1 FROM post_headline_jobs j WHERE j.page_id = post_inbox.page_id
           AND j.post_id = post_inbox.post_id AND j.attempt_version = ?
           AND ((j.state = 'pending' AND j.processing_phase IN ('frozen', 'image_pending'))
             OR (j.state = 'processing' AND j.processing_phase = 'image_pending'
               AND (j.claim_until IS NULL OR j.claim_until <= ?))))`
      : `status = 'ready'`;
  const dueBindings = candidate.kind === "canonical"
    ? [now, staleBefore]
    : candidate.kind === "ai" ? [candidate.attempt_version, now] : [];
  const result = await env.DB.prepare(
    `UPDATE post_inbox
     SET recovery_claim_token = ?, recovery_claim_until = ?
     WHERE page_id = ? AND post_id = ?
       AND (recovery_claim_until IS NULL OR recovery_claim_until <= ?)
       AND ${duePredicate}`,
  )
    .bind(token, leaseUntil, candidate.page_id, candidate.post_id, now, ...dueBindings)
    .run();
  return (result.meta.changes ?? 0) === 1 ? token : null;
}

async function markStaleDeliveriesUncertain(
  env: RecoveryEnvironment,
  candidate: HintCandidate,
  staleBefore: string,
): Promise<void> {
  if (candidate.kind !== "delivery") return;
  await env.DB.prepare(
    `UPDATE post_deliveries
     SET status = 'held', claim_token = NULL, next_attempt_at = NULL,
       last_error_code = 'delivery_stale_sending_uncertain', updated_at = ?
     WHERE page_id = ? AND post_id = ? AND status = 'sending' AND updated_at <= ?`,
  )
    .bind(new Date().toISOString(), candidate.page_id, candidate.post_id, staleBefore)
    .run();
}

async function holdStaleAIRequest(env: RecoveryEnvironment, candidate: HintCandidate, now: string): Promise<void> {
  if (candidate.kind !== "stale_ai" || !candidate.safe_reason) return;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE post_headline_jobs SET state = 'held', result_status = NULL, safe_reason = ?,
         claim_token = NULL, claim_until = NULL, missing_alert_version = review_version, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND state = 'processing'
         AND processing_phase IN ('caption_started', 'image_started')
         AND (claim_until IS NULL OR claim_until <= ?)`,
    ).bind(candidate.safe_reason, now, candidate.page_id, candidate.post_id, now),
    env.DB.prepare(
      `UPDATE post_inbox SET status = 'held', hold_reason = ?, last_error_code = ?,
         next_fetch_at = NULL, fetch_claim_token = NULL, recovery_claim_token = NULL,
         recovery_claim_until = NULL, normalized_message = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND EXISTS (SELECT 1 FROM post_headline_jobs
         WHERE page_id = ? AND post_id = ? AND state = 'held' AND safe_reason = ?)`,
    ).bind(candidate.safe_reason, candidate.safe_reason, now, candidate.page_id, candidate.post_id,
      candidate.page_id, candidate.post_id, candidate.safe_reason),
  ]);
}

async function holdStaleTelegramAlert(
  env: RecoveryEnvironment,
  candidate: HintCandidate,
  staleBefore: string,
  now: string,
): Promise<void> {
  if (candidate.kind !== "stale_alert") return;
  await env.DB.prepare(
    `UPDATE telegram_review_alerts SET status = 'held', claim_token = NULL, next_attempt_at_ms = NULL,
       last_error_code = 'telegram_review_send_uncertain', updated_at = ?
     WHERE page_id = ? AND post_id = ? AND review_version = ? AND status = 'sending' AND updated_at <= ?`,
  ).bind(now, candidate.page_id, candidate.post_id, candidate.review_version, staleBefore).run();
}

async function ensureMissingTelegramAlert(
  env: RecoveryEnvironment,
  candidate: HintCandidate,
  now: string,
): Promise<void> {
  if (candidate.kind !== "missing_alert" || !Number.isSafeInteger(candidate.review_version)) return;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO telegram_review_alerts (
         page_id, post_id, review_version, status, attempt_count, safe_reason, created_at, updated_at
       ) SELECT j.page_id, j.post_id, j.review_version, 'pending', 0, j.safe_reason, ?, ?
       FROM post_headline_jobs j JOIN post_inbox i ON i.page_id = j.page_id AND i.post_id = j.post_id
       WHERE j.page_id = ? AND j.post_id = ? AND j.review_version = ?
         AND j.missing_alert_version = j.review_version AND j.review_status = 'open'
         AND j.accepted_headline IS NULL AND j.state IN ('held', 'needs_image', 'needs_review')
         AND i.status = 'held'`,
    ).bind(now, now, candidate.page_id, candidate.post_id, candidate.review_version),
    env.DB.prepare(
      `UPDATE post_headline_jobs SET missing_alert_version = NULL, updated_at = ?
       WHERE page_id = ? AND post_id = ? AND review_version = ? AND missing_alert_version = review_version
         AND EXISTS (SELECT 1 FROM telegram_review_alerts a WHERE a.page_id = post_headline_jobs.page_id
           AND a.post_id = post_headline_jobs.post_id AND a.review_version = post_headline_jobs.review_version)`,
    ).bind(now, candidate.page_id, candidate.post_id, candidate.review_version),
  ]);
}

async function initializeDeliveryLedgerRows(
  env: RecoveryEnvironment,
  candidate: HintCandidate,
  now: string,
): Promise<void> {
  if (candidate.kind !== "delivery") return;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE post_inbox SET delivery_initialized_at = COALESCE(delivery_initialized_at, ?)
       WHERE page_id = ? AND post_id = ? AND status = 'ready' AND normalized_message IS NOT NULL`,
    ).bind(now, candidate.page_id, candidate.post_id),
    ...(["discord", "telegram"] as const).map((destination) =>
      env.DB.prepare(
        `INSERT INTO post_deliveries (
           page_id, post_id, destination, status, payload, attempt_count, created_at, updated_at
         )
         SELECT page_id, post_id, ?, 'pending', normalized_message, 0, ?, ?
         FROM post_inbox
         WHERE page_id = ? AND post_id = ? AND status = 'ready'
           AND delivery_initialized_at IS NOT NULL AND normalized_message IS NOT NULL
         ON CONFLICT(page_id, post_id, destination) DO NOTHING`,
      ).bind(destination, now, now, candidate.page_id, candidate.post_id),
    ),
  ]);
}

async function enqueueHint(
  env: RecoveryEnvironment,
  candidate: HintCandidate,
  recoveryClaimToken: string,
): Promise<void> {
  const hint: {
    pageId: string;
    postId: string;
    recoveryClaimToken: string;
    aiRetryVersion?: number;
  } = {
    pageId: candidate.page_id,
    postId: candidate.post_id,
    recoveryClaimToken,
  };
  if (candidate.kind === "ai" && (candidate.attempt_version ?? 1) > 1) {
    hint.aiRetryVersion = candidate.attempt_version!;
  }
  await env.PROCESSING_QUEUE.send(hint);
}

async function enqueueReviewAlertHint(env: RecoveryEnvironment, candidate: HintCandidate): Promise<void> {
  if (!Number.isSafeInteger(candidate.review_version)) return;
  await env.PROCESSING_QUEUE.send({
    kind: "ai-review-alert",
    pageId: candidate.page_id,
    postId: candidate.post_id,
    reviewVersion: candidate.review_version!,
  });
}

export async function runScheduledRecovery(env: RecoveryEnvironment, nowDate = new Date()): Promise<number> {
  const now = nowDate.toISOString();
  const nowEpochMs = nowDate.getTime();
  const staleFetchBefore = new Date(nowDate.getTime() - STALE_FETCH_MS).toISOString();
  const staleDeliveryBefore = new Date(nowDate.getTime() - STALE_DELIVERY_MS).toISOString();
  const runToken = crypto.randomUUID();
  const leaseUntil = new Date(nowDate.getTime() + RECOVERY_LEASE_MS).toISOString();
  const lock = await env.DB.prepare(
    `INSERT INTO scheduled_recovery_lock (singleton_id, claim_token, lease_until)
     VALUES (1, ?, ?)
     ON CONFLICT(singleton_id) DO UPDATE SET
       claim_token = excluded.claim_token, lease_until = excluded.lease_until
     WHERE scheduled_recovery_lock.lease_until IS NULL OR scheduled_recovery_lock.lease_until <= ?
     RETURNING claim_token`,
  )
    .bind(runToken, leaseUntil, now)
    .first<{ claim_token: string }>();
  if (!lock) return 0;

  try {
    const gate = parseDeliveryGate(env);
    const canonical = await selectCanonicalHints(env, now, staleFetchBefore);
    const delivery = gate ? await selectDeliveryHints(env, gate, now, staleDeliveryBefore) : [];
    const aiAndAlerts = await selectAIAndAlertItems(
      env,
      now,
      nowEpochMs,
      staleDeliveryBefore,
      gate?.destinations.includes("telegram") ?? false,
    );

    const selected = new Map<string, HintCandidate>();
    const precedence: Record<HintCandidate["kind"], number> = {
      stale_ai: 0,
      stale_alert: 0,
      canonical: 1,
      delivery: 1,
      ai: 1,
      missing_alert: 1,
      review_alert: 1,
    };
    for (const candidate of [...canonical, ...delivery, ...aiAndAlerts]) {
      const key = `${candidate.page_id}\u0000${candidate.post_id}`;
      const existing = selected.get(key);
      if (!existing || precedence[candidate.kind] < precedence[existing.kind] ||
          (candidate.kind === "canonical" && existing.kind !== "stale_ai" && existing.kind !== "stale_alert")) {
        selected.set(key, candidate);
      }
    }
    const sorted = [...selected.values()]
      .sort((left, right) => left.due_at.localeCompare(right.due_at) || left.post_id.localeCompare(right.post_id));
    const candidates: HintCandidate[] = [];
    const kindOrder: HintCandidate["kind"][] = [
      "stale_ai", "stale_alert", "canonical", "delivery", "ai", "missing_alert", "review_alert",
    ];
    for (const kind of kindOrder) {
      const candidate = sorted.find((value) => value.kind === kind);
      if (candidate) candidates.push(candidate);
    }
    const selectedKeys = new Set(candidates.map((candidate) => `${candidate.page_id}\u0000${candidate.post_id}`));
    for (const candidate of sorted) {
      const key = `${candidate.page_id}\u0000${candidate.post_id}`;
      if (!selectedKeys.has(key)) candidates.push(candidate);
      if (candidates.length >= MAX_HINTS_PER_TICK) break;
    }

    let enqueued = 0;
    for (const candidate of candidates) {
      if (candidate.kind === "stale_ai") {
        await holdStaleAIRequest(env, candidate, now);
        continue;
      }
      if (candidate.kind === "stale_alert") {
        await holdStaleTelegramAlert(env, candidate, staleDeliveryBefore, now);
        continue;
      }
      if (candidate.kind === "missing_alert") {
        await ensureMissingTelegramAlert(env, candidate, now);
        if (gate?.destinations.includes("telegram")) {
          try {
            await enqueueReviewAlertHint(env, candidate);
            enqueued += 1;
          } catch {
            console.warn("processing_recovery_failed");
            break;
          }
        }
        continue;
      }
      if (candidate.kind === "review_alert") {
        try {
          await enqueueReviewAlertHint(env, candidate);
          enqueued += 1;
        } catch {
          console.warn("processing_recovery_failed");
          break;
        }
        continue;
      }

      const claim = await claimHint(env, candidate, now, staleFetchBefore);
      if (!claim) continue;
      try {
        await initializeDeliveryLedgerRows(env, candidate, now);
        await markStaleDeliveriesUncertain(env, candidate, staleDeliveryBefore);
        await enqueueHint(env, candidate, claim);
        enqueued += 1;
      } catch {
        await env.DB.prepare(
          `UPDATE post_inbox SET recovery_claim_token = NULL, recovery_claim_until = NULL
           WHERE page_id = ? AND post_id = ? AND recovery_claim_token = ?`,
        )
          .bind(candidate.page_id, candidate.post_id, claim)
          .run()
          .catch(() => undefined);
        console.warn("processing_recovery_failed");
        break;
      }
    }
    return enqueued;
  } finally {
    await env.DB.prepare(
      `UPDATE scheduled_recovery_lock SET claim_token = NULL, lease_until = NULL
       WHERE singleton_id = 1 AND claim_token = ?`,
    )
      .bind(runToken)
      .run()
      .catch(() => undefined);
  }
}

export interface FailedQueueMessage {
  body: unknown;
  attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

interface FailedQueueEnvironment {
  DB: D1Database;
  FACEBOOK_PAGE_ID: string;
}

function failureIdentity(body: unknown, allowedPageId: string): { pageId: string; postId: string; failureCode: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { pageId: "", postId: "", failureCode: "queue_item_invalid" };
  }
  const value = body as Record<string, unknown>;
  const pageId = typeof value.pageId === "string" && value.pageId === allowedPageId ? value.pageId : "";
  const postId = typeof value.postId === "string" && value.postId.length > 0 && value.postId.length <= 512
    ? value.postId
    : "";
  return pageId && postId
    ? { pageId, postId, failureCode: "processing_queue_exhausted" }
    : { pageId, postId, failureCode: "queue_item_invalid" };
}

export async function persistFailedQueueItem(
  env: FailedQueueEnvironment,
  message: FailedQueueMessage,
  now = new Date().toISOString(),
): Promise<void> {
  const identity = failureIdentity(message.body, env.FACEBOOK_PAGE_ID);
  const attempts = Number.isSafeInteger(message.attempts) && Number(message.attempts) >= 0
    ? Math.min(100, Number(message.attempts))
    : 0;
  await env.DB.prepare(
    `INSERT INTO failed_queue_audit (
       queue_name, page_id, post_id, failure_code, attempts, first_seen_at, last_seen_at
     ) VALUES ('ddc-facebook-forwarder-processing', ?, ?, ?, ?, ?, ?)
     ON CONFLICT(queue_name, page_id, post_id, failure_code) DO UPDATE SET
       attempts = MAX(failed_queue_audit.attempts, excluded.attempts),
       last_seen_at = excluded.last_seen_at`,
  )
    .bind(identity.pageId, identity.postId, identity.failureCode, attempts, now, now)
    .run();
}

export async function processFailedQueueBatch(
  messages: readonly FailedQueueMessage[],
  env: FailedQueueEnvironment,
): Promise<void> {
  for (const message of messages) {
    try {
      await persistFailedQueueItem(env, message);
      message.ack();
    } catch {
      console.warn("failed_queue_audit_write_failed");
      message.retry({ delaySeconds: 900 });
    }
  }
}
