const PRIVACY_POLICY_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Privacy notice — DDC Feed Forwarder</title>
  </head>
  <body>
    <main>
      <h1>Privacy notice</h1>
      <p><strong>DDC Feed Forwarder</strong> helps Davao DeFi Community route public posts from its Facebook Page to its configured private Discord channel and, when enabled, its private Telegram bot chat.</p>

      <h2>Information handled</h2>
      <p>For published Page posts, the service processes the Page and post IDs, public caption, public Facebook permalink, publication time, post type, and delivery headline. When AI headline generation is enabled for an eligible post, the Worker sends the public caption (up to 4,000 Unicode code points) to Google Gemini 3.1 Flash-Lite. If the caption alone does not support a clear headline, it may also send the first validated public image already attached to that post. The image is sent by its public Meta CDN URL; the service does not upload or resize it.</p>

      <h2>How information is used and stored</h2>
      <p>The service processes Page updates with a Cloudflare Worker and stores processing and delivery records in Cloudflare D1. Records include the frozen caption and optional image URL used for AI generation, headline status, safe error codes, model token-usage counts, owner-approved or corrected headline, review version, Telegram update and alert message IDs, and destination delivery status. When delivery is enabled, the headline and public permalink are sent to the configured private Discord and Telegram destinations.</p>
      <p>Telegram review alerts include the public Facebook permalink and a safe reason code. Owner replies may correct the headline, skip the post, or explicitly request another AI attempt; the reply text and resulting headline are processed to apply that action. The Telegram bot token, webhook secret, destination chat ID, Meta token, and Gemini key are held in encrypted Cloudflare Worker secrets and are not included in operator inspection output.</p>
      <p>For the Gemini API Free tier, Google says submitted prompts, images, and generated responses may be used to improve Google products and may be read or annotated by human reviewers. Google instructs users not to submit sensitive, confidential, or personal information to Unpaid Services. The current Gemini API terms do not specify a fixed retention period for these Free-tier requests. See <a href="https://ai.google.dev/gemini-api/terms#data-use-unpaid">Google's Gemini API data-use terms</a> and <a href="https://ai.google.dev/gemini-api/docs/pricing">Gemini API pricing and tier details</a>.</p>
      <p>Telegram processes review alerts and owner replies under its <a href="https://telegram.org/privacy">Privacy Policy</a>. Davao DeFi Community does not control Telegram's retention.</p>
      <p>Records are retained in D1 to support reliable processing, delivery state, and deduplication. There is no automatic purge or fixed retention period currently implemented.</p>

      <h2 id="data-requests">Questions and data requests</h2>
      <p>To request review or removal of records related to a public Page post, contact the Page administrators at <a href="https://facebook.com/davaodeficommunity">Davao DeFi Community on Facebook</a> and include the public post link so they can identify the relevant records.</p>
      <p>Page administrators handle requests manually. The service does not provide an automated data-deletion function.</p>
    </main>
  </body>
</html>`;

const PRIVACY_POLICY_HEADERS = {
  "cache-control": "public, max-age=3600",
  "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "content-type": "text/html; charset=utf-8",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export function privacyPolicyResponse(method: "GET" | "HEAD"): Response {
  return new Response(method === "HEAD" ? null : PRIVACY_POLICY_HTML, {
    status: 200,
    headers: PRIVACY_POLICY_HEADERS,
  });
}
