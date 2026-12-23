import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPreviewSuccess, isTelegramEndpointReady } from "./contract.mjs";

const toolRoot = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(toolRoot, "../..");
const wranglerEntry = path.join(packageRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const configPath = path.join(toolRoot, "wrangler.jsonc");
const devVarsPath = path.join(toolRoot, ".dev.vars");
const previewOrigin = "http://127.0.0.1:8787";
const productionTelegramWebhookUrl = "https://ddc-facebook-forwarder.pzypzy321.workers.dev/webhooks/telegram";
const mode = process.argv[2];
let endpointPreflight = { status: null, allowPost: false };

if (mode === "set-webhook") {
  try {
    const response = await fetch(productionTelegramWebhookUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const allowHeader = response.headers.get("allow");
    endpointPreflight = {
      status: response.status,
      allowPost: isTelegramEndpointReady(response.status, allowHeader),
    };
    await response.body?.cancel().catch(() => undefined);
  } catch {
    // Keep the safe status-only diagnostic below; do not send Telegram requests.
  }
  if (!endpointPreflight.allowPost) {
    process.stderr.write(`${JSON.stringify({
      stage: "telegram_endpoint_preflight_failed",
      endpointStatus: endpointPreflight.status,
      endpointAllowsPost: endpointPreflight.allowPost,
    })}\n`);
    process.exitCode = 1;
  }
}

if (mode !== "validate" && mode !== "set-webhook") {
  process.stderr.write("Usage: node tools/stage3-preview/run.mjs <validate|set-webhook>\n");
  process.exitCode = 2;
} else if (mode === "set-webhook" && !endpointPreflight.allowPost) {
  // The fixed production endpoint preflight failed; no preview or Telegram request is made.
} else {
  const nonce = randomBytes(32).toString("base64url");
  let child;
  let stopping = false;
  let ownsDevVars = false;

  const stopChild = async () => {
    if (!child || child.exitCode !== null || stopping) return;
    stopping = true;
    child.kill("SIGINT");
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 5_000);
      child.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    if (child.exitCode === null) child.kill("SIGKILL");
  };

  try {
    await writeFile(devVarsPath, `STAGE3_PREVIEW_NONCE=${nonce}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    ownsDevVars = true;
    await chmod(devVarsPath, 0o600);
    child = spawn(process.execPath, [
      wranglerEntry,
      "dev",
      "--remote",
      "--config",
      configPath,
      "--show-interactive-dev-session=false",
      "--log-level",
      "error",
    ], {
      cwd: packageRoot,
      env: process.env,
      shell: false,
      stdio: "ignore",
    });
    child.on("error", () => undefined);

    let ready = false;
    const readyDeadline = Date.now() + 60_000;
    while (Date.now() < readyDeadline) {
      if (child.exitCode !== null) throw new Error("preview_start_failed");
      try {
        const health = await fetch(`${previewOrigin}/_stage3/health`, {
          headers: { "x-stage3-preview-nonce": nonce },
          signal: AbortSignal.timeout(1_000),
        });
        if (health.ok) {
          ready = true;
          break;
        }
      } catch {
        // The local proxy can take several seconds to attach to the remote preview.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!ready) throw new Error("preview_start_timeout");

    const route = mode === "validate" ? "validate" : "set-webhook";
    let response;
    try {
      response = await fetch(`${previewOrigin}/_stage3/${route}`, {
        method: "POST",
        headers: {
          "x-stage3-preview-nonce": nonce,
          ...(mode === "set-webhook" ? { "x-stage3-production-endpoint-verified": "1" } : {}),
        },
        body: "{}",
        signal: AbortSignal.timeout(90_000),
      });
    } catch {
      throw new Error("preview_request_uncertain");
    }
    const responseBody = await response.json().catch(() => null);
    process.stdout.write(`${JSON.stringify({ httpStatus: response.status, result: responseBody })}\n`);
    if (!isPreviewSuccess(mode, response.status, responseBody)) {
      if (mode === "set-webhook" && response.status >= 500) {
        process.stderr.write("Webhook state may be uncertain; inspect getWebhookInfo before running this action again.\n");
      }
      process.exitCode = 1;
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : "preview_failed";
    process.stderr.write(code === "preview_request_uncertain"
      ? "The one-shot preview request may have reached its provider. Do not rerun it automatically.\n"
      : "The isolated preview did not complete. No provider request was retried.\n");
    process.exitCode = 1;
  } finally {
    await stopChild();
    if (ownsDevVars) await rm(devVarsPath, { force: true });
  }
}
