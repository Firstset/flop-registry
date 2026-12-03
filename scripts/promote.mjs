#!/usr/bin/env node
// Turn verified discoveries into registry entries. Promotes only endpoints whose proof verified,
// whose session key is bound to the account, and whose account is an active on-chain miner.
// Accounts already in miners/ are left alone.
//
//   node scripts/promote.mjs data/discovered/github.json [data/discovered/scan.json …] [--dry-run]

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { normaliseEndpoint } from "../lib/verify.mjs";
import { loadConfig } from "../lib/entry.mjs";

const argv = process.argv.slice(2);
const dry = argv.includes("--dry-run");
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

let added = 0;
for (const [account, { found, source, references }] of best) {
  const path = new URL(`miners/${network}/${account}.json`, ROOT);
  if (existsSync(path)) continue;
  const refs = [...new Set(references)].slice(0, 10);
  const entry = { account, endpoint: found.endpoint, source, ...(refs.length ? { references: refs } : {}) };
  added++;
  console.log(`${dry ? "would add" : "add"} ${account} ${entry.endpoint} (${source})`);
  if (!dry) {
    await mkdir(new URL(`miners/${network}/`, ROOT), { recursive: true });
    await writeFile(path, JSON.stringify(entry, null, 2) + "\n");
  }
}
console.log(`${added} new entries${dry ? " (dry run)" : ""}`);
