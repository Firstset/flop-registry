#!/usr/bin/env node
// Turn verified discoveries into registry entries. Promotes only endpoints whose proof verified,
// whose session key is bound to the account, and whose account is an active on-chain miner.
// Accounts already in miners/ are left alone. If a promoted account now serves an endpoint that
// another account's entry claims, that operator moved the endpoint to a new account: the old entry
// can no longer verify there, so it is removed in the same PR (check-pr checks the removal).
//
// Discovery can finish an hour or more before the PR opens, and check-pr verifies again when it
// does. So each candidate is verified again here against check-pr's requirements (and must be
// ready), with one retry, and dropped if it fails (skip with --no-recheck).
//
//   node scripts/promote.mjs data/discovered/github.json [data/discovered/scan.json …] [--dry-run] [--no-recheck]

import { readFile, writeFile, mkdir, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { normaliseEndpoint, connect, verifyMiner, pool } from "../lib/verify.mjs";
import { loadConfig } from "../lib/entry.mjs";

const argv = process.argv.slice(2);
const dry = argv.includes("--dry-run");
const recheck = !argv.includes("--no-recheck");
const files = argv.filter((a) => !a.startsWith("--") && existsSync(a));
const ROOT = new URL("../", import.meta.url);
const { network } = await loadConfig();

const best = new Map(); // account -> { found, source, references }
for (const f of files) {
  const doc = JSON.parse(await readFile(f, "utf8"));
  const source = f.includes("github") ? "github-issue" : "scan";
  for (const r of doc.endpoints ?? []) {
    if (r.status === "error" || r.keyBinding?.status !== "bound" || !r.chain?.registered || !r.chain?.isActive) continue;
    if (!normaliseEndpoint(r.endpoint).canonical) continue; // only https origins can be registered
    const references = source === "github-issue"
      ? (r.sources ?? []).map((s) => s.url)
      : (r.foundBy ?? []).flatMap((x) => String(x.detail).match(/https:\/\/\S+/g) ?? []);
    // Prefer a ready endpoint, then a hostname over a bare IP.
    const score = (x) => (x.status === "ok" ? 2 : 0) + (/^https:\/\/\d/.test(x.endpoint) ? 0 : 1);
    const cur = best.get(r.account);
    if (!cur || score(r) > score(cur.found)) best.set(r.account, { found: r, source, references });
  }
}

const candidates = [...best].filter(([account]) => !existsSync(new URL(`miners/${network}/${account}.json`, ROOT)));

// The checks check-pr fails on. A miner that reports "not ready" (busy) is kept: check-pr only
// notes it, and the note does not hold back auto-merge.
const problem = (v) =>
  v.status === "error" ? v.error
  : v.keyBinding?.status !== "bound" ? `session key ${v.keyBinding?.status ?? "unbound"}`
  : !(v.chain?.registered && v.chain?.isActive) ? "not an active registered miner"
  : !v.chain?.calibration ? "no calibration on chain"
  : null;

const dropped = new Set();
if (recheck && candidates.length) {
  // Offers are fetched per candidate (a few requests) instead of the mailbox's full list.
  const ctx = await connect(network, process.env.RPC_URL || undefined);
  await pool(candidates, 8, async ([account, { found }]) => {
    let why = problem(await verifyMiner(ctx, { endpoint: found.endpoint, account }));
    if (why) {
      await new Promise((r) => setTimeout(r, 10_000));
      why = problem(await verifyMiner(ctx, { endpoint: found.endpoint, account }));
    }
    if (why) { dropped.add(account); console.log(`drop ${account} ${found.endpoint}: ${why}`); }
  });
  await ctx.api.disconnect();
}

// endpoint origin -> account of the entry that claims it
const claimed = new Map();
const dir = new URL(`miners/${network}/`, ROOT);
for (const f of existsSync(dir) ? await readdir(dir) : []) {
  if (!f.endsWith(".json")) continue;
  try {
    const e = JSON.parse(await readFile(new URL(f, dir), "utf8"));
    claimed.set(normaliseEndpoint(e.endpoint).origin, e.account);
  } catch { /* invalid entry: check-pr reports it */ }
}

let added = 0, replaced = 0;
for (const [account, { found, source, references }] of candidates) {
  if (dropped.has(account)) continue;
  const previous = claimed.get(normaliseEndpoint(found.endpoint).origin);
  if (previous && previous !== account) {
    replaced++;
    console.log(`${dry ? "would remove" : "remove"} ${previous} ${found.endpoint}: the endpoint now serves ${account}`);
    if (!dry) await rm(new URL(`${previous}.json`, dir), { force: true });
  }
  const path = new URL(`miners/${network}/${account}.json`, ROOT);
  const refs = [...new Set(references)].slice(0, 10);
  const entry = { account, endpoint: found.endpoint, source, ...(refs.length ? { references: refs } : {}) };
  added++;
  console.log(`${dry ? "would add" : "add"} ${account} ${entry.endpoint} (${source})`);
  if (!dry) {
    await mkdir(new URL(`miners/${network}/`, ROOT), { recursive: true });
    await writeFile(path, JSON.stringify(entry, null, 2) + "\n");
  }
}
console.log(`${added} new entries${replaced ? ` (${replaced} replacing an entry whose endpoint moved to them)` : ""}${dropped.size ? `, ${dropped.size} dropped on recheck` : ""}${dry ? " (dry run)" : ""}`);
