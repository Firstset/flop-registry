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
import { ApiPromise, WsProvider } from "@polkadot/api";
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

const rpc = opt("rpc") || process.env.RPC_URL || undefined;
const ctx = await connect(network, rpc);
await loadOffers(ctx); // load the mailbox offer list once, before concurrent checks
const results = await pool(entries, 24, (e) => verifyMiner(ctx, { endpoint: e.endpoint, account: e.account }));

// The RPC connection drops now and then, and every check in flight or after it then fails on the
// chain lookup. That says nothing about the miners, so re-check those once the RPC is back, and if
// it stays down keep their previous record rather than counting a failure towards pruning.
const rpcFailed = (v) => v.status === "error" && /WebSocket|WS Request|disconnected|No response received/i.test(v.error ?? "");
for (let round = 1; round <= 2 && results.some(rpcFailed); round++) {
  const redo = entries.map((e, i) => i).filter((i) => rpcFailed(results[i]));
  console.log(`RPC errors on ${redo.length} checks; reconnecting and re-checking them (round ${round})`);
  for (let t = 0; t < 30 && !ctx.api.isConnected; t++) await new Promise((r) => setTimeout(r, 2000));
  if (!ctx.api.isConnected) {
    await ctx.api.disconnect().catch(() => {});
    ctx.api = await ApiPromise.create({ provider: new WsProvider(rpc || ctx.net.rpc), noInitWarn: true });
  }
  await pool(redo, 8, async (i) => { results[i] = await verifyMiner(ctx, { endpoint: entries[i].endpoint, account: entries[i].account }); });
}

const unchecked = [];
const miners = entries.map((e, i) => {
  const v = results[i];
  const prev = previous.get(e.account);
  if (rpcFailed(v)) {
    unchecked.push(e.account);
    if (prev) return prev;
  }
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
    consecutiveFailures: ok ? 0 : rpcFailed(v) ? 0 : (prev?.consecutiveFailures ?? 0) + 1,
  };
});
if (unchecked.length) console.log(`${unchecked.length} entries could not be checked (RPC down); kept their previous record`);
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
