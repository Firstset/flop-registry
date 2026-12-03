#!/usr/bin/env node
// Prong 1: harvest miner endpoints and addresses that operators posted in FLOP's GitHub issues,
// then verify every endpoint candidate against the miner itself. Nothing found here is trusted
// until its /session/info-proof verifies.
//
//   GITHUB_TOKEN=$(gh auth token) node scripts/discover-github.mjs [--repo flop-labs/network ...]
//
// Writes data/discovered/github.json (a working file, not committed).

import { writeFile, mkdir, readFile } from "node:fs/promises";
import { connect, verifyMiner, looksLikeMiner, normaliseEndpoint, pool } from "../lib/verify.mjs";
import { loadConfig, hostMatches } from "../lib/entry.mjs";

const config = await loadConfig();

const argv = process.argv.slice(2);
const repos = argv.flatMap((a, i) => (argv[i - 1] === "--repo" ? [a] : []));
if (!repos.length) repos.push(...config.discovery.githubRepos);
const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) throw new Error("set GITHUB_TOKEN (locally: GITHUB_TOKEN=$(gh auth token))");

const PRIVATE_IP = /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const SS58 = /\b5[1-9A-HJ-NP-Za-km-z]{47}\b/g;
const URLISH = /https?:\/\/[A-Za-z0-9.-]+(?::\d{2,5})?/g;
const IP_PORT = /\b(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})\b/g;

async function gh(path) {
  const out = [];
  for (let url = `https://api.github.com/${path}`; url; ) {
    const r = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}`, accept: "application/vnd.github+json" } });
    if (!r.ok) throw new Error(`GitHub ${r.status} on ${url}`);
    out.push(...(await r.json()));
    url = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
  }
  return out;
}

// --- 1. collect posts ---------------------------------------------------------------------------
const posts = [];
for (const repo of repos) {
  console.error(`fetching ${repo} issues + comments…`);
  const [issues, comments] = await Promise.all([
    gh(`repos/${repo}/issues?state=all&per_page=100`),
    gh(`repos/${repo}/issues/comments?per_page=100`),
  ]);
  for (const i of issues) posts.push({ repo, issue: i.number, title: i.title, author: i.user.login, url: i.html_url, at: i.created_at, body: `${i.title}\n${i.body ?? ""}` });
  for (const c of comments) posts.push({ repo, issue: Number(c.issue_url.split("/").pop()), author: c.user.login, url: c.html_url, at: c.created_at, body: c.body ?? "" });
}
console.error(`${posts.length} posts`);

// --- 2. extract candidates ----------------------------------------------------------------------
const endpoints = new Map(); // origin -> sources[]
const addresses = new Map(); // ss58 -> sources[]
const add = (map, key, p) => {
  if (!map.has(key)) map.set(key, []);
  const s = map.get(key);
  if (!s.some((x) => x.url === p.url)) s.push({ repo: p.repo, issue: p.issue, author: p.author, url: p.url, at: p.at });
};
for (const p of posts) {
  const origins = [...p.body.matchAll(URLISH)].map((m) => m[0]);
  for (const m of p.body.matchAll(IP_PORT)) origins.push(`https://${m[1]}:${m[2]}`, `http://${m[1]}:${m[2]}`);
  for (const raw of origins) {
    let o;
    try { o = normaliseEndpoint(raw).origin; } catch { continue; }
    const host = new URL(o).hostname;
    if (hostMatches(host, config.discovery.denyHostSuffixes) || PRIVATE_IP.test(host) || host.includes("x.x")) continue;
    add(endpoints, o, p);
    if (o.startsWith("http://") && !/:\d+$/.test(o)) add(endpoints, o.replace("http://", "https://"), p);
  }
  for (const m of p.body.matchAll(SS58)) add(addresses, m[0], p);
}
console.error(`${endpoints.size} endpoint candidates, ${addresses.size} addresses`);

// --- 3. probe + verify --------------------------------------------------------------------------
const ctx = await connect("testnet");
const origins = [...endpoints.keys()];
let done = 0;
const fingerprinted = await pool(origins, 48, async (o) => {
  const hit = await looksLikeMiner(o);
  if (++done % 100 === 0) console.error(`  fingerprinted ${done}/${origins.length}`);
  return hit ? o : null;
});
const live = fingerprinted.filter(Boolean);
console.error(`${live.length} answer like a miner session server; verifying…`);
const verified = await pool(live, 8, (o) => verifyMiner(ctx, { endpoint: o }));

const found = verified.map((r) => ({ ...r, sources: endpoints.get(r.endpoint) }));

// Addresses: which are on-chain miners, and who posted them (a lead even without an endpoint).
const addrList = [...addresses.keys()];
const facts = await pool(addrList, 16, async (a) => {
  try { return (await ctx.api.query.minerStaking.miners(a)).isSome; } catch { return false; }
});
const offers = ctx.offersByMiner ?? new Map();
const minerAddresses = addrList
  .map((a, i) => ({ account: a, isMiner: facts[i], liveOffers: offers.get(a)?.length ?? 0, sources: addresses.get(a) }))
  .filter((x) => x.isMiner);

await mkdir(new URL("../data/discovered/", import.meta.url), { recursive: true });
await writeFile(new URL("../data/discovered/github.json", import.meta.url), JSON.stringify({
  generatedAt: new Date().toISOString(), repos, posts: posts.length,
  endpointCandidates: endpoints.size, answeringLikeMiner: live.length,
  endpoints: found,
  minerAddresses,
}, null, 2) + "\n");

const ok = found.filter((r) => r.status !== "error");
console.log(`verified endpoints on testnet: ${ok.length} (${new Set(ok.map((r) => r.account)).size} accounts)`);
for (const r of found) console.log(`  ${r.status.padEnd(9)} ${r.endpoint.padEnd(48)} ${r.account ?? r.error}`);
console.log(`miner addresses mentioned in issues: ${minerAddresses.length} (${minerAddresses.filter((m) => m.liveOffers).length} with live offers)`);
await ctx.api.disconnect();
process.exit(0);
