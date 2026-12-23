# Facebook Page Post Forwarder Worker

This isolated Cloudflare Worker verifies Meta Page webhooks, stores compact candidates in D1, and uses Queue messages only as hints to load and normalize canonical Page posts from Graph API `v27.0`. D1 remains the source of truth. Discord and private Telegram sends have independent destination ledgers. Scheduled recovery covers canonical fetches, delivery rows, frozen AI jobs, and Telegram review alerts; the local operator CLI has guarded actions for each relevant state. Checked-in defaults remain `DELIVERY_ENABLED=false` and `DELIVERY_MODE=test`.

AI headlines use separate `AI_HEADLINES_ENABLED` and `GEMINI_FREE_TIER_VERIFIED` gates, both `false` by default in checked-in Wrangler config. Production has both gates enabled after the source reviews and one bounded existing-post validation; it also requires `DELIVERY_ENABLED=true` plus its matching test allowlist or live cutoff. The only allowed model is `gemini-3.1-flash-lite` on the Free tier; there is no paid fallback. The legacy first-line headline path applies only to untouched posts while AI is off. An AI-required job that is held for review never falls back to that path. See [the Stage 1 handoff](docs/ai-headlines-stage1-handoff.md) for immutable job state, recovery behavior, rollout facts, and the staged preview harness. Keep `GEMINI_API_KEY` as an encrypted Worker secret or in ignored `.dev.vars`.

The public `/privacy` route serves the service's privacy notice with `GET` and `HEAD` and does not depend on D1 or credentials. As of 2026-12-03, the Meta Page feed subscription and installation are verified and the Meta app is published. Migrations `0005`–`0008` are applied remotely. Production Worker version `1ab91e25-abbf-427c-b9c8-90f8726e8219` is active with `DELIVERY_ENABLED=true`, `DELIVERY_MODE=live`, the original cutoff `2026-12-03T02:02:56Z`, and both AI gates `true`; private Telegram `/status` is deployed. The five-minute Cron and batch-one/concurrency-one Queue consumers remain configured. The fixed production Telegram webhook is registered with message updates enabled; no pending updates were dropped.

A bounded read-only check of one existing published post passed Graph ownership/publication/permalink/time validation. The caption was 273 code points and the first existing image was available; Gemini returned the valid headline “Collaborative Online International Learning program holds official launch event” in one caption request (175 prompt tokens, 28 output tokens, no image request). An earlier pre-replacement key attempt returned `gemini_api_auth` once and was not retried; one post-replacement probe succeeded. The existing ready inbox row and its two sent destination rows still match the saved payload digests, provider message IDs, and single-attempt counts. No Facebook Page post was created, published, scheduled, or replayed for this rollout. Naturally occurring new-post and scheduled-publish events under the AI-enabled version have not yet been observed. Secret values and the Telegram destination identifier are not stored in this repository. Meta Data Access expiry was last verified as `2027-03-02T12:16:14Z`; arrange manual credential maintenance before then and do not assume indefinite or automatic refresh.

## Local development

Requires Node.js 24 and npm 11. Local credentials belong only in the ignored `.dev.vars` file:

```sh
cp .dev.vars.example .dev.vars
```

The Vitest suite uses in-memory test bindings and does not need external credentials.

```sh
npm ci
npm run db:migrate:local
npm test
npm run typecheck
npm run deploy:dry-run
```

## Cloudflare resources and secrets

Wrangler binds the Worker to D1 `ddc-facebook-forwarder`, the processing Queue `ddc-facebook-forwarder-processing`, and the failed-work Queue `ddc-facebook-forwarder-failed`. The configured Page ID is `104847879058768`. A five-minute Cron handles at most **eight total work items per sweep across all recovery kinds**. Cron does not inline-fetch or send selected posts. Both Queue consumers use batch size 1 and concurrency 1. The processing consumer has up to 10 retries and sends exhausted hints to the failed Queue. Migrations `0001`–`0007` are applied remotely.

The scheduled recovery path is bounded for Cloudflare Free: worst-case recovery instrumentation keeps combined D1 API calls and Queue sends at or below 50, including enqueue-failure compensation. D1 also has its own hard limit of 50 queries per Worker invocation. Indexed due selectors and a materialized missing-alert version avoid scanning all historical held jobs. Recovery hints are accelerators; D1 state and leases remain authoritative.

Free-tier capacity is finite and volume-dependent. Workers Free allows 100,000 requests/day and 10 ms CPU per invocation, including Cron; network and D1 wait time do not count toward that CPU budget. Workers allow 50 external subrequests and 1,000 internal subrequests per invocation. D1 Free allows 5 million scanned rows/day and 100,000 row writes/day. Queues allow 10,000 account operations/day; each successful message up to 64 KB uses one write, one read, and one delete. Retries add reads and dead-lettering adds a write. At the recovery ceiling, 8 hints × 288 five-minute sweeps = 2,304 messages or 6,912 Queue operations/day, leaving 3,088 operations for live events, alerts, and retries. One retry per hint would reach 9,216 operations; two retries per hint would exceed the Free allowance. These estimates exclude other account usage and are not an unlimited-volume guarantee.

Set Meta secrets with Wrangler's interactive prompt. Secret values must never be placed in source, task files, URLs, or logs.

```sh
npx wrangler secret put META_APP_SECRET
npx wrangler secret put META_VERIFY_TOKEN
npx wrangler secret put META_PAGE_ACCESS_TOKEN
```

Telegram delivery also requires the bot token and the user's positive numeric
private-chat ID. Configure both only through Wrangler's secret prompt or the
ignored local `.dev.vars` file; never commit the personal chat ID.

```sh
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```

The Meta Page credential configuration is verified and a canonical read of an existing published Page post succeeded. Keep credential values out of task files, URLs, logs, and this repository.

## Processing behavior

- `GET /health` checks D1. `GET /webhooks/meta` validates the configured challenge token. `POST /webhooks/meta` checks `X-Hub-Signature-256` against the raw body before parsing, persists allowed post-like feed changes, then best-effort enqueues `{ pageId, postId }` hints.
- The Queue consumer atomically claims due D1 rows with a claim token. It fetches only the canonical post node using `Authorization: Bearer …`; the token is not included in the request URL. Redirects are rejected. No provider body, request URL, credential, or raw provider error is logged or persisted.
- A candidate is ready only when the canonical ID matches, `from.id` equals the configured Page ID, `is_published` is `true`, `created_time` is an unambiguous timestamp, the post has a recognized regular feed type, and `permalink_url` is an HTTPS `www.facebook.com` URL without query or fragment data. The post node endpoint excludes Reels; Stories, unsupported status types, visitor posts, comments, and reactions are rejected or held.
- Recognized post forms are text (`wall_post` or `mobile_status_update` with no attachments), photos and albums (`added_photos` with `photo` or `album` media and `photo`/`album` attachments, including arrays of photo attachments), links (`shared_story` with `link` or documented `multiple` link attachments), and regular video (`added_video` with video media and `video` or `video_autoplay` attachment types). Common `video_inline` and `video_share` labels are accepted only when the media type is `video`. The existing canonical photo probe confirmed the matching Page author, published flag, `added_photos` status, photo type, and photo attachment; link/video response variants and naturally occurring new or scheduled-publish events remain unobserved. Unrecognized or mixed data stays held for review.
- The normalized payload is the first nonempty caption line, whitespace-normalized and limited to 200 Unicode code points, or `New Facebook post`, followed by a newline and the canonical permalink. The normalized message and canonical `created_time` are persisted once. Duplicate hints and later edits cannot replace a ready payload.
- Canonical `created_time` remains stored in its original Graph form for audit and the frozen message is unchanged. Stage 6 also stores an indexed UTC millisecond value for Cron cutoff selection. The migration backfills old ready rows, supporting `Z`, `+0000`, and `+08:00` forms while applying the same millisecond truncation as the canonical parser. A row without a safely normalized timestamp is excluded from live Cron selection.
- Rows held as unpublished can be rechecked after a later post-like update. The webhook's optional publication flag is only a hint; canonical `is_published` is the authority. The update does not alter ready rows.
- A valid `ACTIVATION_CUTOFF_UTC` compares against canonical `created_time`; a scheduled publish time does not substitute for publication time. Missing or ambiguous timestamps are held. Send-time enforcement remains a Stage 4/5 responsibility.

## Discord delivery

- Delivery requires `DELIVERY_ENABLED=true` exactly. The checked-in Worker configuration keeps this switch `false`; `DELIVERY_MODE` defaults to `test`, and test sends require a comma-separated `TEST_POST_IDS` list of exact post IDs. Test IDs never override the hard-off switch.
- Live sends require a valid UTC `ACTIVATION_CUTOFF_UTC`. The cutoff is checked again when an already-ready inbox row is delivered, so rows that predate the configured activation time are skipped without an attempt. Missing or invalid gates and webhook configuration do not consume an attempt.
- Store `DISCORD_WEBHOOK_URL` only as a Worker secret or in the ignored local `.dev.vars` file. It is checked for HTTPS, the exact `discord.com` host, and the webhook API path before a delivery claim. Do not add it to Wrangler vars, source, notes, or logs.
- `post_deliveries` has one row per `(page_id, post_id, destination)` and snapshots the normalized payload. When a post becomes ready, one D1 batch marks delivery initialization and creates both pending destination rows, even while the send hard-off is active. A conditional D1 update owns the `sending` state before the request. Only a confirmed message object with a numeric ID becomes `sent`; duplicate hints skip terminal rows, and stale `sending` rows are never reclaimed automatically.
- The Discord request uses plain text, `wait=true`, and `allowed_mentions: { parse: [] }`. Redirects are handled manually and never followed. A 429 is the only retryable Discord response; D1 stores the longer of the provider deadline and exponential backoff, with ten send attempts and a one-hour backoff cap. Queue delays are capped at 24 hours.
- Other 4xx responses become `blocked`. Network errors, 3xx, 5xx, malformed success responses, and unconfirmed D1 finalization become `held` or remain `sending` as an operator review state. These outcomes are not automatically resent.
- Queue retries and duplicate hints can revisit due 429 rows. Scheduled D1 recovery revisits due work after queue delivery retries are exhausted or a provider deadline exceeds a queue delay. Provider deadlines remain epoch milliseconds; Queue delay alone is capped at 24 hours.

## Telegram delivery

- Telegram delivery uses the same hard-off switch, exact test allowlist, live activation cutoff, and immutable ready payload as Discord. Missing or malformed `TELEGRAM_BOT_TOKEN` or nonpositive/noninteger/unsafe `TELEGRAM_CHAT_ID` configuration skips Telegram before it claims an attempt.
- The target is a numeric private chat ID. `sendMessage` sends the frozen headline and Facebook link as plain text with no `parse_mode`, `message_thread_id`, or other topic parameter. Link previews remain enabled by default.
- Redirects are handled manually and never followed. A sent row requires an API envelope with `ok: true`, a positive integer `result.message_id`, a matching `result.chat.id`, and `chat.type === "private"` when the API includes that type.
- A definitive 429 is the only retryable Telegram result. D1 honors `parameters.retry_after` alongside exponential backoff and retains the full due deadline when Queue delay is capped at 24 hours. Other 4xx responses become `blocked`; redirects, 5xx, network failures, malformed accepted responses, and a sent-but-unconfirmed D1 write are held and never automatically resent.
- Discord and Telegram each claim and settle their own ledger row. Both adapters run independently for a ready post, so a blocked, delayed, or uncertain Discord row does not prevent Telegram from being attempted. A confirmed Discord row remains terminal while Telegram retries, and a Telegram retry does not resend Discord.

### Private owner status

- In the configured private Telegram chat, send the exact standalone command `/status`. The webhook still requires the configured Telegram secret header, and both the sender ID and private chat ID must match `TELEGRAM_CHAT_ID`; bot, group, and reply-to-alert messages do not receive a status reply.
- `/status` reports the delivery hard-off flag and mode, both AI gates, the latest canonical post ordered by Facebook `created_time` then post ID, held inbox and open review counts, and held/blocked/stale-sending delivery totals. A `sending` delivery is stale after ten minutes. The latest post time is shown in Asia/Manila; only the previously validated Facebook permalink may be included.
- Gemini request and token figures are aggregates of the saved jobs' current caption/image attempts. Manual retries can reset phase counters, and token fields that were not recorded remain marked unknown. These figures are not project quota, billing, or lifetime totals; isolated validation requests that have no saved job are not included.
- The status report is a separate, read-only admin exception to the content hard-off: it can answer while forwarding or AI is paused, and it never fetches Meta data, calls Gemini, releases a held post, or changes content, review, delivery, or retry counters. A separate D1 status-reply row stores the one-time report snapshot and claims each Telegram update before sending. Duplicate update IDs and uncertain sends are not resent automatically; send a new `/status` command for a new snapshot.

## Scheduled recovery and operator actions

- Every five minutes, Cron selects at most eight total Page/post work items across pending or resumable canonical fetches, due delivery rows, frozen AI jobs, missing review alerts, and due pending review alerts. Stale AI jobs whose caption or image request had started are held as uncertain without another Google request. Stale Telegram alerts left `sending` become held and are never automatically resent. Pending manual AI retries wait for the saved Gemini cooldown and carry their persisted `attempt_version`; stale or unversioned hints cannot consume a newer retry.
- A singleton D1 Cron lease serializes overlapping sweeps. Conditional per-post recovery leases prevent duplicate canonical, delivery, and AI hints. Queue messages carry the lease token, and the consumer releases its matching lease after handling the hint. If enqueueing fails, the lease is released; if the Worker stops before release, it expires after ten minutes and D1 work is selected again. Alert work uses the alert row's own conditional send claim. Fair selection gives each due work kind a chance before filling the eight-item budget.
- D1 remains the retry deadline authority. A provider `Retry-After` longer than 24 hours remains in `next_attempt_at`; Queue retry delays are capped at 86,400 seconds, and Cron re-enqueues only after the D1 deadline is due. A destination ledger has at most ten automatic send attempts. Cron does not reset this counter.
- The failed Queue consumer writes one bounded, idempotent D1 audit row per Page/post and fixed failure code before acknowledging the Queue message. It stores only validated IDs, the attempt count, and timestamps, never the raw message or provider response. If D1 persistence fails, it retries after 15 minutes. The audit consumer has no further dead-letter target and has a 100-retry limit; if D1 remains unavailable through Cloudflare's 24-hour Queue retention, an audit row cannot be guaranteed.
- The operator tool is a local CLI using the authenticated Wrangler D1 connection. It exposes no admin HTTP route and never reads secret bindings. Run it from this package after `wrangler login`:

```sh
node tools/operator.mjs inspect 104847879058768 '<post-id>'
node tools/operator.mjs inbox retry 104847879058768 '<post-id>'
node tools/operator.mjs inbox skip 104847879058768 '<post-id>'
node tools/operator.mjs delivery retry 104847879058768 '<post-id>' discord
node tools/operator.mjs delivery retry 104847879058768 '<post-id>' telegram --ack-duplicate-risk
node tools/operator.mjs delivery skip 104847879058768 '<post-id>' discord
node tools/operator.mjs delivery mark-delivered 104847879058768 '<post-id>' telegram '<confirmed-message-id>'
node tools/operator.mjs telegram-alert retry 104847879058768 '<post-id>' '<review-version>'
node tools/operator.mjs telegram-alert retry 104847879058768 '<post-id>' '<review-version>' --ack-duplicate-risk
```

- `inspect` reports AI phase/state, review and attempt versions, safe reason, request/token counts, alert status/count/deadline, and Gemini cooldown without exposing AI keys, private chat IDs, or CDN image URLs. Inbox retry/skip is rejected for any post with a frozen AI job; use its private Telegram review actions. `/retry` is the only normal owner action that requests another Gemini attempt.
- Inspect an uncertain delivery or alert before retrying it. The duplicate-risk flag remains required for held delivery retries and uncertain Telegram alerts. After correcting Telegram bot/chat configuration, a definite non-429 4xx alert rejection can be retried without that flag, but only for its exact current open review version while the canonical inbox item is held. Uncertain held alerts and stale `sending` alerts require the flag. Telegram alert retry changes only the alert attempt; it does not call Google, use legacy fallback, or mutate destination delivery rows. Confirmed `sent` rows, closed/stale review versions, and active `sending` claims cannot be retried or overwritten. Mark-delivered requires the provider's confirmed positive message ID.
- A manual inbox retry applies only to canonical `held` or `failed` rows and resets the canonical fetch attempt budget. A manual delivery retry resets only that destination's ten-attempt budget. These resets are explicit operator actions; automatic recovery never resets budgets. Ready and frozen payloads are not refetched.

## Logging and rollout

Wrangler enables persisted custom logs but disables automatic invocation URL logs and traces. Query strings are redacted in observability output. Application logs contain only fixed operational codes. This is especially important for Telegram because its token appears in the API URL path. The active Worker is live with `DELIVERY_ENABLED=true`, `DELIVERY_MODE=live`, and the cutoff above. Keep Facebook access read-only. Never create or publish a Page post for testing or ask anyone to create or schedule one. Naturally occurring new or scheduled Page events have not been observed; do not claim that coverage.

Run deployment commands from this package after the Stage 3 source reviews. Migrations `0005`–`0008` have been applied in order. A bare `npx wrangler deploy` restores checked-in hard-off/test defaults; preserve the active delivery window and AI flags explicitly on a code-only deployment. The current cutoff must not change during a code-only deployment.

```sh
# Code-only deployment while preserving the current live and AI-enabled settings.
npx wrangler deploy \
  --var 'DELIVERY_ENABLED:true' \
  --var 'DELIVERY_MODE:live' \
  --var 'ACTIVATION_CUTOFF_UTC:2026-12-03T02:02:56Z' \
  --var 'AI_HEADLINES_ENABLED:true' \
  --var 'GEMINI_FREE_TIER_VERIFIED:true'

# Pause delivery and AI. Resume with a fresh cutoff after rechecking Free-tier eligibility.
npx wrangler deploy \
  --var 'DELIVERY_ENABLED:false' \
  --var 'DELIVERY_MODE:test' \
  --var 'AI_HEADLINES_ENABLED:false' \
  --var 'GEMINI_FREE_TIER_VERIFIED:false'
npx wrangler deploy \
  --var 'DELIVERY_ENABLED:true' \
  --var 'DELIVERY_MODE:live' \
  --var 'ACTIVATION_CUTOFF_UTC:<fresh-UTC-ISO-8601-timestamp>' \
  --var 'AI_HEADLINES_ENABLED:false' \
  --var 'GEMINI_FREE_TIER_VERIFIED:false'
```

## Official references

- [Meta Graph API version changelog](https://developers.facebook.com/docs/graph-api/changelog/)
- [Meta PagePost reference](https://developers.facebook.com/docs/graph-api/reference/pagepost/)
- [Meta Story Attachment reference](https://developers.facebook.com/docs/graph-api/reference/story-attachment/)
- [Meta Page Webhooks](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-pages/)
- [Cloudflare Workers observability configuration](https://developers.cloudflare.com/workers/observability/logs/)
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
- [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
- [Discord Execute Webhook](https://discord.com/developers/docs/resources/webhook)
- [Discord allowed mentions](https://discord.com/developers/docs/resources/message)
- [Discord rate limits](https://discord.com/developers/docs/topics/rate-limits)
- [Telegram Bot API `sendMessage`](https://core.telegram.org/bots/api#sendmessage)
- [Telegram Bot API request/response contract](https://core.telegram.org/bots/api#making-requests)
- [Telegram Bot API `ResponseParameters`](https://core.telegram.org/bots/api#responseparameters)
- [Telegram Bot API `LinkPreviewOptions`](https://core.telegram.org/bots/api#linkpreviewoptions)
- [Gemini API Free-tier data-use terms](https://ai.google.dev/gemini-api/terms#data-use-unpaid)
- [Gemini API pricing and tier details](https://ai.google.dev/gemini-api/docs/pricing)
- [Cloudflare D1 database API](https://developers.cloudflare.com/d1/worker-api/d1-database/)
