# Local Meta credential setup

This Node 24 helper obtains a long-lived User token, checks that it belongs to Meta app `1615489090262385`, checks that the grant exposes only Page `104847879058768`, reads the Page's existing owned-post ID shape, subscribes that one Page to the `feed` webhook, and sets `META_PAGE_ACCESS_TOKEN` with the Worker's local Wrangler CLI. The Meta access is read-only for Page posts; webhook subscription management is limited to that Page's `feed` field. It does not publish to Facebook or deploy the Worker. Separate Telegram and Discord commands can store destination credentials, but do not send messages. Every mode checks that `DELIVERY_ENABLED` is still `false` before doing API work.

The helper requires exactly these requested permissions (Meta may also report its default `public_profile` permission):

- `pages_show_list`
- `pages_read_engagement`
- `pages_read_user_content`
- `pages_manage_metadata`

These scopes let the helper list the selected Page, read Page-owned posts, and manage that Page's webhook subscription. It does not request `pages_manage_posts` or require the Page's `CREATE_CONTENT` task. Meta documents `MODERATE` or `MANAGE` as eligible Page tasks for the read and webhook endpoints; the helper accepts either and does not require a publishing task.

## User steps

1. The prior **DDC Feed Forwarder Business Integration** authorization has already been revoked. Keep the Meta app and Page content; do not reuse a token created before revocation.
2. In your own browser session, use the Meta login/token flow for app `1615489090262385` and select DavaoDeFi Community Page `104847879058768` only. Grant the four permissions above, and do not select other Pages or add permissions. Obtain a fresh **User Access Token**. Do not ask the assistant to inspect a browser or Graph API Explorer while a token is visible.
3. From the repository root, run:

   ```sh
   node tools/facebook-forwarder-credentials/bin/credential-setup.mjs init
   ```

   This creates `workers/facebook-post-forwarder/.dev.vars.meta-setup` only after checking that Git ignores it. The file is created with mode `0600` and `init` never overwrites an existing file.
4. Edit that file locally. Replace the two placeholder strings with the **Meta App Secret** for app `1615489090262385` and the fresh User Access Token. Keep the JSON keys unchanged. Do not put either value in chat, a shell command, a note, a committed file, or a screenshot. Save it with private permissions.
5. Close or hide any browser tabs that show a token or app secret. Then run:

   ```sh
   node tools/facebook-forwarder-credentials/bin/credential-setup.mjs run
   ```

The helper prints only stage names, HTTP status/Meta error codes, app/Page IDs, and token lifetime metadata. It does not print a request URL, API response, token, app secret, Page name, or paging URL. API and Wrangler output are suppressed. On success, Wrangler receives the Page token on stdin, and the private input file is removed. If setup fails, the input file remains so you can inspect/fix it locally; remove it yourself if you do not intend to retry.

## Optional Telegram private DM setup

Telegram credential setup is independent from Meta setup. The Meta `init` and `run` commands work unchanged if you never create the Telegram input file.

1. Create the bot through the user-controlled BotFather flow. In Telegram, open the bot's private chat from the intended user account and send `/start` immediately before setup. The helper accepts only a `/start` from the last 15 minutes.
2. From the repository root, create the separate ignored, mode-0600 template:

   ```sh
   node tools/facebook-forwarder-credentials/bin/credential-setup.mjs telegram-init
   ```

   Edit `workers/facebook-post-forwarder/.dev.vars.telegram-setup` locally, replacing `TELEGRAM_BOT_TOKEN` with the bot token. Leave `TELEGRAM_EXPECTED_CHAT_ID` empty unless the helper finds multiple recent private `/start` chats. Never put the bot token in chat, a shell command, notes, or screenshots.
3. Close or hide any token-bearing BotFather tab, then run:

   ```sh
   node tools/facebook-forwarder-credentials/bin/credential-setup.mjs telegram-run
   ```

The setup calls Telegram `getMe` and one `getUpdates` short poll with a 100-update cap and no offset. It does not acknowledge updates, send messages, enable a webhook, or keep polling. It accepts a single recent private `/start`; if several users have started the bot recently, it fails and prints only their numeric chat IDs. Put the intended exact ID in `TELEGRAM_EXPECTED_CHAT_ID` and rerun. It configures only `TELEGRAM_BOT_TOKEN` through Wrangler stdin, removes the private input on success, and reports the bot username and selected private chat ID. It does not configure a chat destination or topic in the Worker.

The Telegram token is part of the Bot API request path. The helper never prints request URLs, response bodies, usernames from updates, or network errors. API and Wrangler output are suppressed. If setup fails, the input file remains private for a retry; delete it if you do not intend to retry.

## Optional Discord webhook credential setup

This configures a Discord destination without sending a message. Create an incoming webhook in the intended private channel in guild `1000560290905202789`; its channel must be `1577647126416982197`. A name such as **DDC Feed Forwarder** helps identify it. Keep the generated URL private: anyone with it can post to that channel.

1. From the repository root, create the separate ignored, mode-0600 input:

   ```sh
   node tools/facebook-forwarder-credentials/bin/credential-setup.mjs discord-init
   ```

2. Edit `workers/facebook-post-forwarder/.dev.vars.discord-setup` locally and replace `DISCORD_WEBHOOK_URL` with the generated URL. Do not put it in chat, a shell command, notes, or screenshots.
3. Run the verifier:

   ```sh
   node tools/facebook-forwarder-credentials/bin/credential-setup.mjs discord-run
   ```

The helper accepts only `https://discord.com/api/webhooks/{numeric-id}/{secret}`. It makes one `GET` to verify the webhook ID, guild, and channel, then configures `DISCORD_WEBHOOK_URL` through Wrangler stdin. It never prints the URL, webhook token, Discord response, or provider error, sends no message, and removes the private input on success. On failure the file remains for a local retry; delete it if you do not intend to retry. Delivery remains gated off.

## Token lifetime

Meta documents short-lived User tokens as typically lasting one to two hours and long-lived User tokens as lasting about 60 days. The helper exchanges the supplied User token server-side and fails if the exchanged token or a finite data-access expiry has less than 30 days remaining. It also verifies the app, token type, granted scopes, Page tasks, and Meta's `data_access_expires_at` metadata before storing the Page token. It prints safe expiry dates but never stores the token metadata in a file.

Meta documents long-lived Page tokens as having no scheduled expiration, while noting that they can still be invalidated under certain conditions. If Meta reports no scheduled Page-token expiration, the helper says so; that does not establish a refresh mechanism. Reauthorization and token lifecycle monitoring remain manual. Any later removal of the app grant, credential rotation, or security event can invalidate a token before its reported expiry.

## Checks

Run the built-in Node tests without Meta or Cloudflare credentials:

```sh
node --test tools/facebook-forwarder-credentials/test/*.test.mjs
```

The tests use fake Graph API responses and a fake child process. They do not call Meta, change the Page subscription, or configure Cloudflare.

## Official Meta references

- [Long-lived access tokens](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived) documents the server-side `oauth/access_token` exchange, the roughly 60-day User token lifetime, and the Page-token flow.
- [Access tokens for Meta technologies](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens) documents User and Page token types and `/{user-id}/accounts` returning Page tokens and tasks.
- [Debug Token](https://developers.facebook.com/docs/graph-api/reference/debug_token) documents app ID, token type, expiry, data-access expiry, scopes, and granular scopes.
- [User Accounts](https://developers.facebook.com/docs/graph-api/reference/user/accounts) documents listing Pages and their assigned tasks.
- [Page Subscribed Apps](https://developers.facebook.com/docs/graph-api/reference/page/subscribed_apps/) documents that reading or creating a Page webhook subscription uses `pages_manage_metadata`, `pages_show_list`, and an eligible Page task (`CREATE_CONTENT`, `MANAGE`, or `MODERATE`).
- [Page](https://developers.facebook.com/docs/graph-api/reference/page/) documents the Page-owned data permissions `pages_read_engagement` and `pages_read_user_content`, along with Page read task requirements.
- [Page Feed](https://developers.facebook.com/docs/graph-api/reference/page/feed/) documents feed reads and accepts `CREATE_CONTENT`, `MANAGE`, or `MODERATE` tasks. This helper accepts only the non-publishing `MANAGE` and `MODERATE` options and reads the Page's owned posts.

## Official Discord references

- [Webhook Resource](https://discord.com/developers/docs/resources/webhook) documents webhook identity fields (`id`, `guild_id`, `channel_id`) and the unauthenticated "Get Webhook with Token" read endpoint. The helper uses that endpoint only for identity verification and never calls Execute Webhook.
- [Discord webhook setup](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks) describes creating a webhook in a server channel and keeping its generated URL private.

## Official Telegram references

- [Telegram Bot API: getMe](https://core.telegram.org/bots/api#getme) verifies the bot identity for the supplied token.
- [Telegram Bot API: getUpdates](https://core.telegram.org/bots/api#getupdates) documents its 1–100 update limit, zero-timeout short poll, and that updates are confirmed only when a later call advances the offset. This helper sends no offset.
- [Telegram bot deep linking and `/start`](https://core.telegram.org/bots/features#deep-linking) documents the private-chat `/start` interaction.
