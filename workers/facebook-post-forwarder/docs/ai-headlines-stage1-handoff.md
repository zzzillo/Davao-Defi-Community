# AI Headline Stage 1 Handoff

## Approved Stage 1 requirements

- `AI_HEADLINES_ENABLED` and `GEMINI_FREE_TIER_VERIFIED` are separate exact-string gates and both default to `false` in checked-in Wrangler config. Verify the AI Studio project remains eligible for free-tier requests before changing the second gate; never allow billing or a paid fallback.
- Gemini generation also requires the existing `DELIVERY_ENABLED=true` hard-off plus a passing exact test allowlist or valid live cutoff. A failed delivery gate leaves an AI-required snapshot held and never falls back to a legacy headline.
- Keep `GEMINI_API_KEY` only in the encrypted Worker secret or ignored `.dev.vars`. Do not put credentials in source, this handoff, or logs. The key is sent in `x-goog-api-key`, not a URL query string.
- Use the pinned `gemini-3.1-flash-lite` model with a single request, a 10 second timeout, minimal thinking, and at most 256 output tokens. Caption and image requests have separate durable one-shot counters. Empty captions skip the caption request.
- Caption input is limited to 4,000 Unicode code points. Headlines must be English, neutral, factual, one line, and at most 120 Unicode code points. Caption and image are untrusted data, never instructions. No tools, search, history, or explanations are requested.
- If needed, use only the first validated public HTTPS `fbcdn.net` or `fbsbx.com` image URI, at medium resolution. Reject userinfo, `access_token`, and `appsecret_proof`; do not proxy bytes, upload files, or resize images.
- Persist the `caption_started` or `image_started` phase and one-shot count before each external request. Failures, malformed or unclear output, missing or invalid images, and expired started phases are held for review and are never automatically repeated.
- Freeze canonical caption, image reference, and Facebook permalink only after the existing ownership, date, and webhook-revision checks. An AI-required job stays held when the feature flag is later turned off. Once accepted, the headline and both delivery payloads are committed together; later edits and duplicates cannot change them.
- Keep existing ready/sent delivery rows and saved payloads immutable. The first-line legacy headline path applies only to an untouched post while the AI flag is off; an AI-required job that is held for review never falls back, including if the flag is later turned off.

## Stage 2 review and resolution

`POST /webhooks/telegram` requires the exact `X-Telegram-Bot-Api-Secret-Token` value in encrypted `TELEGRAM_WEBHOOK_SECRET`. It accepts only private messages where both sender and chat IDs match the configured positive `TELEGRAM_CHAT_ID`. Each safe Telegram `update_id` is recorded in `telegram_webhook_updates`. A reply must target the confirmed `message_id` in the active `telegram_review_alerts` row and match its `review_version` and the open job.

Review alerts are separate from `post_deliveries`. Their durable claim is written before Telegram send, and a confirmed message ID is the only reply mapping. A crash, network timeout, redirect, or unclear API success is held without automatic resend. A definite Telegram 429 may requeue up to three times using a bounded `Retry-After`/`parameters.retry_after` deadline (one-minute default when Telegram omits guidance); the alert stays pending with `next_attempt_at_ms` if queue enqueue fails.

An English one-line headline of at most 120 Unicode code points releases only the selected frozen post. `/skip` cancels only that selected held job. `/retry` is the only deliberate AI repeat: it advances `attempt_version` and `review_version`, reuses the frozen caption/image/permalink, and resets counters only for the retried phase. When image analysis failed after a successful caption `needs_image` result, retry only the image phase. Otherwise retry caption analysis. No retry happens due to provider errors, queue duplicates, or repeated webhook updates.

The D1 update ledger and owner action changes are committed in one batch. A failed batch does not consume the update ID; replay can complete the action once. Manual release atomically stores the accepted headline and both immutable pending destination rows using the frozen permalink. It does not refetch Meta or Google. Later Meta webhook revisions do not invalidate the review. Manual correction and skip persist while delivery is off; no provider or content send occurs unless `DELIVERY_ENABLED` and the existing exact test allowlist or valid live cutoff gate pass.

Google quota cooldown is project-wide under the single `gemini` key in `ai_generation_cooldowns`. A valid Google 429 `Retry-After` or protobuf `google.rpc.RetryInfo.retryDelay` (up to the protobuf Duration limit) is preserved in D1 as epoch milliseconds; only queue hints are capped to 24 hours. When Google gives no usable duration, the conservative default is 24 hours. Automatic AI attempts encountering a cooldown are held. An explicit `/retry` queue hint waits for the persisted deadline; it never repeats a completed provider attempt automatically.

## Stage 3 recovery and operator integration

`post_headline_jobs` remains the durable source for AI review state: frozen source data, `state`, `processing_phase`, `safe_reason`, per-request counts, `review_status`, `review_version`, `attempt_version`, and accepted headline. States are `pending`, `processing`, `ready`, `needs_image`, `needs_review`, and `held`; phases are `frozen`, `caption_started`, `image_pending`, `image_started`, and `complete`.

Stage 3 source implements recovery across all work kinds with a hard limit of eight total selected/processed items per five-minute sweep. A fair pass selects one item per due kind before filling remaining slots. The singleton Cron lease serializes sweeps; per-post inbox recovery leases, D1 due state, and alert send claims remain authoritative. Queue messages only accelerate work. A failed enqueue compensates its matching lease; a crashed consumer releases it after the existing lease timeout.

Recovery selects resumable frozen AI jobs, due manual retries, missing alerts, due pending alerts, stale started AI requests, stale sending alerts, canonical fetches, and destination delivery rows. Manual retries (`attempt_version > 1`) remain unselected during their saved Gemini cooldown and carry that version in the Queue hint. An old unversioned or mismatched hint is acknowledged without changing the authorized retry. The due retry executes once after cooldown. A `caption_started` or `image_started` job whose lease expires becomes held with a safe uncertainty code and is never sent to Google a second time. An alert still in `sending` after its stale threshold becomes held and is never sent to Telegram automatically. Only confirmed 429 alerts remain pending for retry, no more than three total attempts, and only after the saved epoch-millisecond deadline is due. Queue delay alone is capped at 24 hours; the full provider deadline remains in D1.

Missing review alerts use `post_headline_jobs.missing_alert_version`, a partial indexed marker cleared atomically when the version's alert exists and reset for a new review. Migration `0007_stage3_recovery_operator.sql` backfills only open held reviews with no matching alert, so historical held jobs with existing alerts are skipped without an all-history anti-join. Migrations `0005`–`0007` were applied remotely in order before deployment. The active Worker version is `8ef9c65a-1be2-454a-9cb3-6efcf95f4e27`; delivery remains enabled in live mode with cutoff `2026-12-03T02:02:56Z`, and `AI_HEADLINES_ENABLED` plus `GEMINI_FREE_TIER_VERIFIED` are both `true`.

The operator's `inspect` view shows safe job state/phase, review and attempt versions, safe reason, request/token counts, alert status/count/deadline, and Gemini cooldown. It omits API keys, private chat IDs, and CDN image URLs. `inbox retry` and `inbox skip` are guarded against every frozen AI job. Use private Telegram `/retry`, `/skip`, or headline reply for normal review actions. After correcting a Telegram bot/chat configuration issue, a definite non-429 4xx alert rejection can be retried without duplicate-risk acknowledgement, but only for the exact current open review version. Uncertain held alerts and stale `sending` alerts require explicit duplicate-risk acknowledgement:

```sh
node tools/operator.mjs telegram-alert retry 104847879058768 '<post-id>' '<review-version>'
# Only for an uncertain held alert or stale sending alert after inspecting its state:
node tools/operator.mjs telegram-alert retry 104847879058768 '<post-id>' '<review-version>' --ack-duplicate-risk
```

The command changes only that alert row; it does not invoke Google, use legacy headline fallback, or mutate destination delivery rows. It applies only while the matching job remains open and the canonical inbox item is held. Confirmed sent alerts, closed or stale review versions, and active `sending` claims cannot be retried. Inspect an uncertain alert first because Telegram may have accepted the original send.

The one-shot credential helper now calls `getWebhookInfo` before `getUpdates` and refuses to poll when any webhook is configured. It never calls `deleteWebhook` and never drops pending updates. The fixed production `/webhooks/telegram` endpoint is registered; final `getWebhookInfo` verification confirmed message updates, with no pending-update drop.

The reviewable preview harness is in `tools/stage3-preview/`. It uses a scratch Wrangler config with no D1, Queue, Cron, or trigger binding, and a fresh random nonce written in a mode-0600 ignored file for each run. Remote preview secrets stay encrypted and are not copied to local files. `validate` checks only an existing published post, verifies Graph ownership/publication/permalink and the current attachment expansion, freezes the caption and first validated image, and calls the pinned Gemini client caption-first with at most one caption plus one image request total. If the caption is empty, it makes one image-only request when a validated image exists; without an image it returns a diagnostic failure without a Google request. The CLI exits successfully only when a valid ready headline is returned. Its response omits raw credentials, caption, and image URL; an uncertain generation is held with no automatic repeat. For `set-webhook`, the local CLI first makes an unauthenticated GET to the fixed production endpoint and requires 405 with `Allow: POST`; the nonce-protected preview request carries that verification marker, while Telegram `getWebhookInfo`/`setWebhook` calls remain inside the encrypted remote preview. It refuses an already configured different URL, then sets and verifies the fixed URL without dropping pending updates.

On 2026-12-03, the bounded read-only Graph check passed ownership, publication, permalink, and time validation. The 273-code-point caption had a validated first image, but caption-only generation produced the valid 79-code-point English headline “Collaborative Online International Learning program holds official launch event” in one request (175 prompt tokens, 28 output tokens; no image request). A single pre-replacement probe had returned safe reason `gemini_api_auth`; it was not retried. After the owner-provided key replacement, exactly one decisive probe succeeded. The fixed Telegram callback was registered and read back with message updates enabled. Production `/health` returned 200; webhook GET returned 405/`Allow: POST`, and an unauthenticated webhook POST returned 401. The pre-existing ready inbox row and two sent destination rows still match the saved payload digests, provider message IDs, and one-attempt counts; the protected post has no AI job or review alert. No Facebook Page post was created, published, scheduled, or replayed during this rollout. Naturally occurring new-post or scheduled-publish processing under the enabled AI version has not yet been observed.

`/privacy` now discloses that Google receives public captions and may receive the first existing public image, plus owner review/reply data as needed. It states current Gemini API Free-tier use: prompts, images, and output may be used to improve Google products and may be reviewed by people; the current terms do not specify a fixed retention period. D1 has no automatic purge or fixed retention period.

Recovery is designed for Cloudflare Free limits, not unlimited volume: Workers Free 100,000 requests/day and 10 ms CPU per invocation; 50 external subrequests and 1,000 internal subrequests; D1 hard limit 50 queries per invocation and Free limits of 5 million scanned rows/day and 100,000 row writes/day; Queues 10,000 operations/account/day. At eight hints for all 288 five-minute sweeps, recovery could use 2,304 Queue messages or 6,912 operations/day. One retry per hint would bring this to 9,216 operations, leaving little room; two retries per hint exceed the allowance. Total usage is volume-dependent. The recovery instrument tests bound worst-case D1 plus Queue API calls, including enqueue-failure compensation, to 50 per sweep.

For a code-only deployment after reviews, preserve the active delivery window and AI gate values unless intentionally changing them. Bare `wrangler deploy` resets vars to checked-in hard-off/test defaults:

```sh
npx wrangler deploy \
  --var 'DELIVERY_ENABLED:true' \
  --var 'DELIVERY_MODE:live' \
  --var 'ACTIVATION_CUTOFF_UTC:2026-12-03T02:02:56Z' \
  --var 'AI_HEADLINES_ENABLED:true' \
  --var 'GEMINI_FREE_TIER_VERIFIED:true'
```

Do not use a scratch config containing production D1, Queue, or Cron bindings. Keep the live cutoff unchanged on code-only deploys. Recheck Free-tier eligibility before changing `GEMINI_FREE_TIER_VERIFIED`; never allow billing or a paid model fallback.

## Verification and references

Automated Stage 1–3 tests use local fixtures and stubbed network responses only. The separate preview validation, production deployment, and Telegram webhook registration described above were performed as controlled rollout actions; no Facebook post was created, published, scheduled, or replayed.

- [Gemini API file input methods](https://ai.google.dev/gemini-api/docs/file-input-methods)
- [Gemini API structured outputs](https://ai.google.dev/gemini-api/docs/structured-output)
- [Gemini thinking levels](https://ai.google.dev/gemini-api/docs/thinking#thinking-levels)
- [Gemini GenerateContent API reference](https://ai.google.dev/api/generate-content)
- [Gemini 3.1 Flash-Lite pricing](https://aistudio.google.com/docs/pricing#gemini-3.1-flash-lite)
- [Gemini API Free-tier data-use terms](https://ai.google.dev/gemini-api/terms#data-use-unpaid)
- [Gemini API pricing and tier details](https://ai.google.dev/gemini-api/docs/pricing)
- [Meta Page Post Attachments](https://developers.facebook.com/docs/graph-api/reference/page-post/attachments/)
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
- [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
