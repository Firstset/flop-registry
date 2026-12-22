#!/usr/bin/env node
// Delete entries whose miner has failed verification for N consecutive daily checks
// (config/registry.json → prune.consecutiveDailyFailures). CI opens the result as a PR.
// Entries that an open PR touches are kept: that PR is usually the operator fixing the endpoint,
// and deleting the file under it turns the fix into a modify/delete conflict.
// Each candidate is verified again first (with one retry) and kept if it has recovered since the
// snapshot: check-pr refuses to remove a miner that still verifies. Skip with --no-recheck.
//
//   node scripts/prune.mjs [--snapshot data/registry.json] [--dry-run]
// Prints a markdown list of removed entries (used as the PR body).

import { readFile, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig, ENTRY_PATH } from "../lib/entry.mjs";
import { connect, verifyMiner, pool } from "../lib/verify.mjs";

const argv = process.argv.slice(2);
const dry = argv.includes("--dry-run");
const recheck = !argv.includes("--no-recheck");
const ROOT = new URL("../", import.meta.url);
const snapshotPath = argv.includes("--snapshot") ? argv[argv.indexOf("--snapshot") + 1] : fileURLToPath(new URL("data/registry.json", ROOT));
const { network, prune } = await loadConfig();
const threshold = prune.consecutiveDailyFailures;

const { miners } = JSON.parse(await readFile(snapshotPath, "utf8"));
const inOpenPRs = await accountsInOpenPRs();
const failing = miners.filter((m) => m.consecutiveFailures >= threshold);
const kept = failing.filter((m) => inOpenPRs.has(m.account));
let dead = failing.filter((m) => !inOpenPRs.has(m.account));
const recovered = [];
if (recheck && dead.length) {
  // Same test as check-pr's removal check. Logs go to stderr: stdout is the PR body.
  const ctx = await connect(network, process.env.RPC_URL || undefined);
  const live = async (m) => {
    const v = await verifyMiner(ctx, { endpoint: m.endpoint, account: m.account });
    return v.status !== "error" && v.keyBinding?.status === "bound" && v.chain?.isActive;
  };
  await pool(dead, 8, async (m) => {
    if (await live(m) || (await new Promise((r) => setTimeout(r, 10_000)), await live(m))) recovered.push(m);
  });
  await ctx.api.disconnect();
  dead = dead.filter((m) => !recovered.includes(m));
  for (const m of recovered) console.error(`keep ${m.account} ${m.endpoint}: verifies again`);
}
for (const m of dead) {
  const path = new URL(`miners/${network}/${m.account}.json`, ROOT);
  if (!dry && existsSync(path)) await unlink(path);
}
console.log(`Miners that failed verification on ${threshold} consecutive daily checks:\n`);
for (const m of dead) console.log(`- \`${m.account}\` ${m.endpoint}: ${m.error} (last ok: ${m.lastOkAt ?? "never"})`);
if (!dead.length) console.log("_none_");
if (recovered.length) {
  console.log(`\nKept because they verify again:\n`);
  for (const m of recovered) console.log(`- \`${m.account}\` ${m.endpoint}`);
}
if (kept.length) {
  console.log(`\nKept because an open PR changes them:\n`);
  for (const m of kept) console.log(`- \`${m.account}\` ${m.endpoint} (#${inOpenPRs.get(m.account).join(", #")})`);
}

/** account -> open PR numbers whose files include that entry. Skips the prune PR itself. Without a
 * token (local runs) nothing is skipped. */
async function accountsInOpenPRs() {
  const out = new Map();
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return out;
  const gh = async (path) => {
    const r = await fetch(`https://api.github.com/repos/${repo}/${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
    if (!r.ok) throw new Error(`GitHub ${path}: HTTP ${r.status}`);
    return r.json();
  };
  const all = async (path) => {
    const items = [];
    for (let page = 1; ; page++) {
      const batch = await gh(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  };
  for (const pr of await all("pulls?state=open")) {
    if (pr.head.ref === "bot/prune") continue;
    for (const f of await all(`pulls/${pr.number}/files`)) {
      for (const path of [f.filename, f.previous_filename]) {
        const account = path && ENTRY_PATH.exec(path)?.[2];
        if (account) out.set(account, [...(out.get(account) ?? []), pr.number]);
      }
    }
  }
  return out;
}
