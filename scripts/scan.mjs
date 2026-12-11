#!/usr/bin/env node
// Find miners nobody has listed yet. Every source only proposes candidate origins; a candidate
// counts once its /session/info-proof verifies and its key is bound to its account.
//
// Sources, in order of yield:
//   ports   Hosts of known miners, on other worker ports (operators run several workers per
//           machine, and stale processes linger on old ports).
//   ct      Sibling hostnames of known miner domains from Certificate Transparency (crt.sh, with
//           Cert Spotter as fallback). Finds m7 next to m1–m6 unless the domain uses a wildcard cert.
//   github  GitHub-wide code and issue search for FLOP miner config.
//   shodan  Hosts whose HTTP response carries x-flop-session-challenge (needs SHODAN_API_KEY).
//
// No internet-wide port sweeps. Settings live in config/registry.json.
//
//   GITHUB_TOKEN=$(gh auth token) node scripts/scan.mjs [--only ports,ct]
// Seeds from miners/ plus data/discovered/*.json; writes data/discovered/scan.json (not committed).
// Each result carries `foundBy`: [{ source, detail }] saying exactly where the candidate came from.

import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { connect, verifyMiner, looksLikeMiner, normaliseEndpoint, loadOffers, pool, fetchRetry } from "../lib/verify.mjs";
import { loadConfig, hostMatches } from "../lib/entry.mjs";

const argv = process.argv.slice(2);
const only = argv.includes("--only") ? new Set(argv[argv.indexOf("--only") + 1].split(",")) : null;
const want = (s) => !only || only.has(s);
const ROOT = new URL("../", import.meta.url);
const config = await loadConfig();
const { GITHUB_TOKEN, SHODAN_API_KEY } = process.env;
const URLISH = /https?:\/\/[A-Za-z0-9.-]+(?::\d{2,5})?/g;
const IP_PORT = /\b(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})\b/g;

// --- known miners --------------------------------------------------------------------------------
const known = new Map(); // origin -> account
const minersDir = new URL(`miners/${config.network}/`, ROOT);
for (const f of (await readdir(minersDir)).filter((f) => f.endsWith(".json"))) {
  const e = JSON.parse(await readFile(new URL(f, minersDir), "utf8"));
  known.set(e.endpoint, e.account);
}
for (const f of ["data/discovered/github.json", "data/discovered/scan.json"]) {
  const url = new URL(f, ROOT);
  if (!existsSync(url)) continue;
  for (const r of JSON.parse(await readFile(url, "utf8")).endpoints ?? []) if (r.account && r.status !== "error") known.set(r.endpoint, r.account);
}
console.error(`${known.size} known endpoints`);

const candidates = new Map(); // origin -> [{ source, detail }]
const propose = (raw, source, detail) => {
  let o;
  try { o = normaliseEndpoint(raw).origin; } catch { return; }
  if (known.has(o) || hostMatches(new URL(o).hostname, config.discovery.denyHostSuffixes)) return;
  if (!candidates.has(o)) candidates.set(o, []);
  const list = candidates.get(o);
  if (list.length < 5 && !list.some((x) => x.source === source && x.detail === detail)) list.push({ source, detail });
};

// --- ports ---------------------------------------------------------------------------------------
if (want("ports")) {
  for (const o of known.keys()) {
    const h = new URL(o).hostname;
    for (const p of config.discovery.workerPorts) {
      propose(p === 443 ? `https://${h}` : `https://${h}:${p}`, "ports", `same host as ${o}`);
      if (/^\d/.test(h) && p !== 443) propose(`http://${h}:${p}`, "ports", `same host as ${o}`);
    }
  }
}

// --- certificate transparency ----------------------------------------------------------------------
function registrable(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  if (hostMatches(host, config.discovery.sharedHostingSuffixes)) return null; // siblings belong to strangers
  const parts = host.split(".");
  const twoLevel = /^(co|com|net|org|gov|ac)\.[a-z]{2}$/.test(parts.slice(-2).join("."));
  return parts.slice(twoLevel ? -3 : -2).join(".");
}

async function ctNames(domain) {
  try {
    const r = await fetch(`https://crt.sh/?q=%25.${domain}&output=json`, { signal: AbortSignal.timeout(45_000) });
    if (r.ok) return { via: "crt.sh", names: (await r.json()).flatMap((c) => c.name_value.split("\n")) };
  } catch { /* crt.sh is often down; fall back */ }
  try {
    const r = await fetch(`https://api.certspotter.com/v1/issuances?domain=${domain}&include_subdomains=true&expand=dns_names`, { signal: AbortSignal.timeout(30_000) });
    if (r.ok) return { via: "certspotter", names: (await r.json()).flatMap((c) => c.dns_names) };
  } catch { /* give up on this domain */ }
  return { via: null, names: [] };
}

if (want("ct")) {
  const domains = new Map(); // domain -> ports seen on known miners there
  for (const o of known.keys()) {
    const u = new URL(o);
    const d = registrable(u.hostname);
    if (!d) continue;
    if (!domains.has(d)) domains.set(d, new Set());
    domains.get(d).add(u.port || "443");
  }
  console.error(`ct: ${domains.size} domains`);
  await pool([...domains], 3, async ([d, ports]) => {
    const { via, names } = await ctNames(d);
    for (const n of new Set(names.map((n) => n.toLowerCase().replace(/^\*\./, "")).filter((n) => n.endsWith(d)))) {
      for (const p of ports) propose(p === "443" ? `https://${n}` : `https://${n}:${p}`, "ct", `${via} certificate for *.${d}`);
    }
  });
}

// --- GitHub-wide search ----------------------------------------------------------------------------
async function ghSearch(kind, q) {
  const r = await fetch(`https://api.github.com/search/${kind}?q=${encodeURIComponent(q)}&per_page=100`, {
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github.text-match+json" },
  });
  if (!r.ok) { console.error(`  github ${kind} "${q}": HTTP ${r.status}`); return []; }
  return (await r.json()).items ?? [];
}
if (want("github") && GITHUB_TOKEN) {
  const own = config.discovery.githubRepos.map((r) => `-repo:${r}`).join(" ");
  for (const q of config.discovery.githubSearchQueries) {
    const hits = [
      ...(await ghSearch("code", q)).map((it) => ({ url: it.html_url, texts: (it.text_matches ?? []).map((m) => m.fragment) })),
      ...(await ghSearch("issues", `${q} ${own}`)).map((it) => ({ url: it.html_url, texts: [it.body ?? "", ...(it.text_matches ?? []).map((m) => m.fragment)] })),
    ];
    for (const { url, texts } of hits) for (const t of texts) {
      const detail = `${url} (search "${q}")`;
      for (const m of t.matchAll(URLISH)) propose(m[0], "github", detail);
      for (const m of t.matchAll(IP_PORT)) { propose(`https://${m[1]}:${m[2]}`, "github", detail); propose(`http://${m[1]}:${m[2]}`, "github", detail); }
    }
    await new Promise((ok) => setTimeout(ok, 7000)); // code search: 10 requests/minute
  }
}

// --- Shodan --------------------------------------------------------------------------------------
if (want("shodan") && SHODAN_API_KEY) {
  for (let page = 1; page <= 5; page++) {
    const r = await fetchRetry(`https://api.shodan.io/shodan/host/search?key=${SHODAN_API_KEY}&query=${encodeURIComponent('"x-flop-session-challenge"')}&page=${page}`);
    if (!r.ok) { console.error(`shodan HTTP ${r.status}`); break; }
    const { matches = [] } = await r.json();
    for (const m of matches) {
      const scheme = m.ssl ? "https" : "http";
      for (const host of [...(m.hostnames ?? []), m.ip_str]) propose(`${scheme}://${host}:${m.port}`, "shodan", `shodan ${m.ip_str}:${m.port}`);
    }
    if (matches.length < 100) break;
  }
}

// --- verify --------------------------------------------------------------------------------------
const origins = [...candidates.keys()];
console.error(`${origins.length} candidates`);
const live = (await pool(origins, 48, async (o) => ((await looksLikeMiner(o)) ? o : null))).filter(Boolean);
console.error(`${live.length} answer like a miner; verifying…`);
const ctx = await connect(config.network);
const verified = await pool(live, 8, (o) => verifyMiner(ctx, { endpoint: o }));
const endpoints = verified.map((r) => ({ ...r, foundBy: candidates.get(r.endpoint) }));

const knownAccounts = new Set(known.values());
const ok = endpoints.filter((r) => r.status !== "error" && r.keyBinding?.status === "bound");
const fresh = ok.filter((r) => !knownAccounts.has(r.account));

// Coverage against the miners that are publishing signed offers right now. Only a statistic: if
// the mailbox fails here, keep the verified results instead of losing the whole run.
let coverage = null;
try {
  const offers = await loadOffers(ctx);
  const located = new Set([...knownAccounts, ...ok.map((r) => r.account)]);
  coverage = { liveOfferAccounts: offers.size, locatedAccounts: [...located].filter((a) => offers.has(a)).length };
} catch (e) {
  console.log(`coverage: skipped, mailbox offer list failed (${e.message})`);
}
await ctx.api.disconnect();

await mkdir(new URL("data/discovered/", ROOT), { recursive: true });
await writeFile(new URL("data/discovered/scan.json", ROOT), JSON.stringify({
  generatedAt: new Date().toISOString(), candidates: origins.length, answeringLikeMiner: live.length, coverage, endpoints,
}, null, 2) + "\n");
console.log(`verified endpoints: ${ok.length}; new accounts: ${new Set(fresh.map((r) => r.account)).size} (the rest are known miners under another origin)`);
for (const r of fresh) console.log(`  ${r.status.padEnd(9)} ${r.endpoint.padEnd(48)} ${r.account}\n            ${r.foundBy.map((f) => `${f.source}: ${f.detail}`).join("\n            ")}`);
if (coverage) console.log(`coverage: ${coverage.locatedAccounts}/${coverage.liveOfferAccounts} accounts with live offers have a known endpoint`);
process.exit(0);
