#!/usr/bin/env node
// Delete entries whose miner has failed verification for N consecutive daily checks
// (config/registry.json → prune.consecutiveDailyFailures). CI opens the result as a PR.
//
//   node scripts/prune.mjs [--snapshot data/registry.json] [--dry-run]
// Prints a markdown list of removed entries (used as the PR body).

import { readFile, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/entry.mjs";

const argv = process.argv.slice(2);
const dry = argv.includes("--dry-run");
const ROOT = new URL("../", import.meta.url);
const snapshotPath = argv.includes("--snapshot") ? argv[argv.indexOf("--snapshot") + 1] : fileURLToPath(new URL("data/registry.json", ROOT));
const { network, prune } = await loadConfig();
const threshold = prune.consecutiveDailyFailures;

const { miners } = JSON.parse(await readFile(snapshotPath, "utf8"));
const dead = miners.filter((m) => m.consecutiveFailures >= threshold);
for (const m of dead) {
  const path = new URL(`miners/${network}/${m.account}.json`, ROOT);
  if (!dry && existsSync(path)) await unlink(path);
}
console.log(`Miners that failed verification on ${threshold} consecutive daily checks:\n`);
for (const m of dead) console.log(`- \`${m.account}\` ${m.endpoint}: ${m.error} (last ok: ${m.lastOkAt ?? "never"})`);
if (!dead.length) console.log("_none_");
