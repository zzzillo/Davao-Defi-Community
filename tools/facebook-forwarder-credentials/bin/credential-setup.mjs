#!/usr/bin/env node
import {
  formatSafeError,
  initDiscordAndReport,
  getRepoRoot,
  initAndReport,
  initTelegramAndReport,
  runDiscordAndReport,
  runAndReport,
  runTelegramAndReport,
} from "../lib/setup.mjs";

const command = process.argv[2];
try {
  if (command === "init") {
    await initAndReport({ repoRoot: getRepoRoot() });
  } else if (command === "run") {
    await runAndReport({ repoRoot: getRepoRoot() });
  } else if (command === "telegram-init") {
    await initTelegramAndReport({ repoRoot: getRepoRoot() });
  } else if (command === "telegram-run") {
    await runTelegramAndReport({ repoRoot: getRepoRoot() });
  } else if (command === "discord-init") {
    await initDiscordAndReport({ repoRoot: getRepoRoot() });
  } else if (command === "discord-run") {
    await runDiscordAndReport({ repoRoot: getRepoRoot() });
  } else {
    process.stderr.write("Usage: node tools/facebook-forwarder-credentials/bin/credential-setup.mjs <init|run|telegram-init|telegram-run|discord-init|discord-run>\n");
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`${formatSafeError(error)}\n`);
  process.exitCode = 1;
}
