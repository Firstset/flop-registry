#!/usr/bin/env node
// Create an entry from just an endpoint: verifies the miner, learns its account from the signed
// proof and writes miners/<network>/<account>.json. Then commit the file and open a PR.
//
//   node scripts/new-entry.mjs https://miner.example.com

import { writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { connect, verifyMiner, loadOffers, normaliseEndpoint } from "../lib/verify.mjs";
import { loadConfig } from "../lib/entry.mjs";

const input = process.argv[2];
if (!input) throw new Error("usage: node scripts/new-entry.mjs https://miner.example.com");
const { origin, canonical } = normaliseEndpoint(input);
if (!canonical) throw new Error(`${origin} is not a valid endpoint: use https://host or https://host:port, with no path`);

const { network } = await loadConfig();
const ctx = await connect(network);
await loadOffers(ctx);
const v = await verifyMiner(ctx, { endpoint: origin });
await ctx.api.disconnect();

if (v.status === "error") { console.error(`✗ ${origin}: ${v.error}`); process.exit(1); }
const problems = [];
if (v.keyBinding.status !== "bound") problems.push(`session key is not bound to ${v.account} (is this an old worker? try the port of the current one)`);
if (!v.chain.registered || !v.chain.isActive) problems.push(`${v.account} is not an active registered miner`);
if (!v.chain.calibration) problems.push(`${v.account} has no calibration`);
if (problems.length) { for (const p of problems) console.error(`✗ ${p}`); process.exit(1); }

const path = `miners/${network}/${v.account}.json`;
if (existsSync(new URL(`../${path}`, import.meta.url))) { console.log(`already registered: ${path}`); process.exit(0); }
await mkdir(new URL(`../miners/${network}/`, import.meta.url), { recursive: true });
await writeFile(new URL(`../${path}`, import.meta.url), JSON.stringify({ account: v.account, endpoint: origin, source: "submitted" }, null, 2) + "\n");
console.log(`✓ ${origin} is miner ${v.account} serving ${v.proof.model}${v.status === "not-ready" ? " (not ready right now)" : ""}`);
console.log(`wrote ${path}: commit it and open a pull request`);
process.exit(0);
