function sqlLiteral(value) {
  if (typeof value !== "string" || value.includes("\0")) throw new Error("invalid text value");
  return `'${value.replaceAll("'", "''")}'`;
}

export function buildTelegramAlertRetrySql(pageId, postId, reviewVersion, acknowledgeDuplicateRisk) {
  const definiteRejection = `status = 'held' AND last_error_code GLOB 'telegram_review_http_4[0-9][0-9]'
    AND last_error_code != 'telegram_review_http_429'`;
  const uncertain = `((status = 'held' AND last_error_code IN (
      'telegram_review_send_uncertain', 'telegram_review_redirect_uncertain',
      'telegram_review_server_uncertain', 'telegram_review_response_uncertain'
    )) OR (status = 'sending' AND julianday(updated_at) <= julianday('now', '-10 minutes')))`;
  const retryable = acknowledgeDuplicateRisk
    ? `(${definiteRejection} OR ${uncertain})`
    : `(${definiteRejection})`;
  const errorCode = acknowledgeDuplicateRisk
    ? "operator_duplicate_risk_retry"
    : "operator_manual_retry";

  return `UPDATE telegram_review_alerts
SET status = 'pending', attempt_count = 0, next_attempt_at_ms = NULL, message_id = NULL,
  claim_token = NULL, last_error_code = '${errorCode}', updated_at = CURRENT_TIMESTAMP
WHERE page_id = ${sqlLiteral(pageId)} AND post_id = ${sqlLiteral(postId)} AND review_version = ${reviewVersion}
  AND ${retryable}
  AND EXISTS (SELECT 1 FROM post_headline_jobs j
    JOIN post_inbox i ON i.page_id = j.page_id AND i.post_id = j.post_id
    WHERE j.page_id = telegram_review_alerts.page_id AND j.post_id = telegram_review_alerts.post_id
      AND j.review_version = telegram_review_alerts.review_version AND j.review_status = 'open'
      AND j.accepted_headline IS NULL AND j.state IN ('held', 'needs_image', 'needs_review')
      AND i.status = 'held' AND i.normalized_message IS NULL AND i.canonical_permalink = j.frozen_permalink)
RETURNING page_id, post_id, review_version, status, attempt_count;`;
}
