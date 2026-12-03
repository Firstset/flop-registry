#!/usr/bin/env node
// Re-verify every entry under miners/ and write the registry snapshot: membership plus each
// miner's status from this check. Run once a day in CI; `consecutiveFailures` then counts days
// and drives pruning (scripts/prune.mjs).
//
//   node scripts/verify.mjs [--previous registry.json] [--out data/registry.json] [--rpc wss://…]

import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, verifyMiner, loadOffers, pool } from "../lib/verify.mjs";
import { SCHEMA_VERSION, loadConfig } from "../lib/entry.mjs";

const argv = process.argv.slice(2);
const opt = (n) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : undefined);
const ROOT = new URL("../", import.meta.url);
const out = opt("out") ?? fileURLToPath(new URL("data/registry.json", ROOT));
const previousPath = opt("previous") ?? out;
const { network } = await loadConfig();

const dir = new URL(`miners/${network}/`, ROOT);
const entries = [];
for (const f of (await readdir(dir)).filter((f) => f.endsWith(".json")).sort()) {
  entries.push(JSON.parse(await readFile(new URL(f, dir), "utf8")));
}
const previous = existsSync(previousPath)
  ? new Map(JSON.parse(await readFile(previousPath, "utf8")).miners.map((m) => [m.account, m]))
  : new Map();

const ctx = await connect(network, opt("rpc") || process.env.RPC_URL || undefined);
await loadOffers(ctx); // load the mailbox offer list once, before concurrent checks
const miners = await pool(entries, 24, async (e) => {
  const v = await verifyMiner(ctx, { endpoint: e.endpoint, account: e.account });
  const prev = previous.get(e.account);
  const ok = v.status !== "error" && v.keyBinding?.status === "bound" && v.chain?.isActive;
  const error = ok ? undefined : v.error ?? (v.keyBinding?.status !== "bound" ? `session key ${v.keyBinding?.status}` : "miner not active");
  return {
    account: e.account,
    endpoint: e.endpoint,
    source: e.source ?? "submitted",
    status: ok ? v.status : "error", // ok | not-ready | error
    ...(error ? { error } : {}),
    model: v.proof?.model ?? prev?.model ?? null,
    workerVersion: v.proof?.worker?.version ?? prev?.workerVersion ?? null,
    checkedAt: v.checkedAt,
    lastOkAt: ok ? v.checkedAt : prev?.lastOkAt ?? null,
    consecutiveFailures: ok ? 0 : (prev?.consecutiveFailures ?? 0) + 1,
  };
});
await ctx.api.disconnect();

const count = (s) => miners.filter((m) => m.status === s).length;
await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify({
  schemaVersion: SCHEMA_VERSION,
  network,
  genesisHash: ctx.net.genesisHash,
  generatedAt: new Date().toISOString(),
  counts: { total: miners.length, ok: count("ok"), notReady: count("not-ready"), error: count("error") },
  miners,
}, null, 2) + "\n");
console.log(`total ${miners.length}: ok ${count("ok")}, not-ready ${count("not-ready")}, error ${count("error")} → ${out}`);
process.exit(0);
