#!/usr/bin/env node
// Verify the miner entries a pull request adds, changes or removes, and write a report.
//
// Policy: an entry is only an account and an endpoint, and both are checked against the miner and
// the chain, so anyone may add or edit one as long as it verifies. A removal is accepted when the
// miner no longer verifies (or a maintainer opened the PR), so live miners cannot be removed.
//
// In CI (pull_request_target, base branch checked out): reads the PR's files through the GitHub
// API as data. It never checks out or runs code from the PR.
//   GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, PR_AUTHOR  →  node scripts/check-pr.mjs
//
// Locally, before opening a PR:
//   node scripts/check-pr.mjs --local miners/testnet/<account>.json
//
// Writes check/report.md and check/result.json:
//   { verdict: "pass" | "fail", autoMergeEligible, entries: [...] }
// Exit code: 0 on pass, 1 on fail.

import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { validateEntry, ENTRY_PATH, loadConfig } from "../lib/entry.mjs";
import { connect, verifyMiner, offersFor, isTransientError } from "../lib/verify.mjs";

const argv = process.argv.slice(2);
const LOCAL = argv[0] === "--local";
const ROOT = new URL("../", import.meta.url);
const config = await loadConfig();
const { GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER } = process.env;
const PR_AUTHOR = (process.env.PR_AUTHOR ?? "").toLowerCase();

async function gh(path, accept = "application/vnd.github+json") {
  return fetch(path.startsWith("http") ? path : `https://api.github.com/${path}`, {
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept },
  });
}

async function ghAll(path) {
  const out = [];
  for (let url = `https://api.github.com/${path}`; url; ) {
    const r = await gh(url);
    if (!r.ok) throw new Error(`GitHub ${r.status} on ${url}`);
    out.push(...(await r.json()));
    url = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
  }
  return out;
}

async function readBase(path) {
  const url = new URL(path, ROOT);
  return existsSync(url) ? readFile(url, "utf8") : null;
}

// Every entry on the base branch: used for duplicate checks.
async function baseEntries() {
  const all = [];
  const dir = new URL(`miners/${config.network}/`, ROOT);
  if (!existsSync(dir)) return all;
  for (const f of (await readdir(dir)).filter((f) => f.endsWith(".json"))) {
    const path = `miners/${config.network}/${f}`;
    try { all.push({ path, ...JSON.parse(await readBase(path)) }); } catch { /* invalid base file: ignore */ }
  }
  return all;
}

// --- gather changes -----------------------------------------------------------------------------
let changes; // { path, status, text, previousPath }
let isMaintainer = false;
if (LOCAL) {
  changes = await Promise.all(argv.slice(1).map(async (p) => ({ path: p, status: "local", text: await readFile(p, "utf8") })));
} else {
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !PR_NUMBER || !PR_AUTHOR) throw new Error("GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER and PR_AUTHOR are required");
  const files = await ghAll(`repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}/files?per_page=100`);
  changes = (await Promise.all(files.map(async (f) => {
    let text = null;
    if (f.status !== "removed") {
      const r = await gh(f.contents_url, "application/vnd.github.raw+json");
      text = r.ok ? await r.text() : null;
    }
    // GitHub reports a deleted file plus a near-identical added file as one "renamed" change. That
    // is how an endpoint moves to a new account (delete <old>.json, add <new>.json), so check the
    // two halves on their own: the old entry as a removal, the new one as an addition.
    if (f.status === "renamed") {
      return [
        { path: f.previous_filename, status: "removed", text: null },
        { path: f.filename, status: "added", text },
      ];
    }
    return [{ path: f.filename, status: f.status, previousPath: f.previous_filename, text }];
  }))).flat();
  const perm = await gh(`repos/${GITHUB_REPOSITORY}/collaborators/${PR_AUTHOR}/permission`);
  isMaintainer = perm.ok && ["admin", "maintain", "write"].includes((await perm.json()).permission);
}

// --- check --------------------------------------------------------------------------------------
const base = await baseEntries();
const ctx = await connect(config.network);
// Fetch the mailbox offers of only the accounts this PR touches (one small request each, instead of
// the full 200+ page list, which got checks rate-limited). Done up front so a mailbox failure stops
// the run as "could not run" instead of showing up as a failed check on someone's entry.
const touched = new Set(changes.flatMap((c) => [c.path, c.previousPath]).map((p) => p && ENTRY_PATH.exec(p)?.[2]).filter(Boolean));
for (const account of touched) await offersFor(ctx, account);
const results = [];
const otherFiles = [];
const removedPaths = new Set(changes.filter((c) => c.status === "removed").map((c) => c.path));

const RETRY_AFTER_MS = 3 * 60_000;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const deferred = [];

/** Session proof, key binding and chain checks for one verified (or finally failed) entry. */
function liveChecks(r, v, { pass, fail, warn, note }) {
  r.verification = v;
  if (v.status === "error") { fail("Session proof", v.error); return; }
  pass("Session proof", `fresh challenge signed by the miner; serves \`${v.proof.model}\` (worker ${v.proof.worker?.version ?? "?"})`);
  // A signed not-ready proof still proves the endpoint is this account's session server; miners
  // report not ready while busy, so this flips between checks and must not hold back a merge.
  if (v.status === "not-ready") note("Readiness", "the miner signed a proof but reports not ready right now (busy); this does not block the entry");

  if (v.keyBinding.status === "bound") pass("Key binding", v.keyBinding.via === "signed-offer" ? "session key appears in an offer signed by the account" : "session key appears in an on-chain channel");
  else fail("Key binding", `session key ${v.proof.enclaveKey.slice(0, 18)}… is not in any offer signed by this account or any recent channel (${v.keyBinding.liveOffers} live offers). If this host runs an old worker, register the endpoint of the current one`);

  const ch = v.chain;
  if (ch.registered && ch.isActive) pass("Staking", `registered at block ${ch.registeredAtBlock}`);
  else fail("Staking", ch.registered ? "miner is registered but not active" : "account is not a registered miner");
  if (!ch.calibration) fail("Calibration", "no calibration on chain");
  else if (!ch.calibration.leaseActive) warn("Calibration", `lease expired (accepted at block ${ch.calibration.acceptedAtBlock})`);
  else pass("Calibration", `${ch.calibration.capGflopsPerSec.toLocaleString("en")} GFLOP/s, ${ch.calibration.tier}, v${ch.calibration.version}`);
  if (ch.modelRegistered === false) warn("Model", `${v.proof.modelHash} is not in the model registry`);
}

for (const c of changes) {
  if (!ENTRY_PATH.test(c.path) && !(c.previousPath && ENTRY_PATH.test(c.previousPath))) {
    otherFiles.push(c.path);
    continue;
  }
  const r = { path: c.path, status: c.status, errors: [], warnings: [], notes: [], checks: [] };
  results.push(r);
  const pass = (name, detail = "") => r.checks.push({ ok: true, name, detail });
  const fail = (name, detail) => { r.checks.push({ ok: false, name, detail }); r.errors.push(`${name}: ${detail}`); };
  const warn = (name, detail) => { r.checks.push({ ok: null, name, detail }); r.warnings.push(`${name}: ${detail}`); };
  // Shown like a warning, but does not hold back auto-merge: the state changes minute to minute.
  const note = (name, detail) => { r.checks.push({ ok: null, name, detail }); r.notes.push(`${name}: ${detail}`); };

  if (c.status === "removed") {
    const before = JSON.parse((await readBase(c.path)) ?? "null");
    r.account = before?.account;
    r.endpoint = before?.endpoint;
    if (isMaintainer) { pass("Removal", `by maintainer @${PR_AUTHOR}`); continue; }
    if (!before) { pass("Removal", "entry not on base branch"); continue; }
    const v = await verifyMiner(ctx, { endpoint: before.endpoint, account: before.account });
    const live = v.status !== "error" && v.keyBinding?.status === "bound" && v.chain?.isActive;
    if (live) fail("Removal", `the miner still verifies at ${before.endpoint}; only dead miners can be removed`);
    else pass("Removal", `the miner no longer verifies (${v.error ?? `key ${v.keyBinding?.status}` ?? "inactive"})`);
    continue;
  }

  // Structure
  const problems = validateEntry(c.path, c.text ?? "");
  if (problems.length) { for (const p of problems) fail("Format", p); continue; }
  pass("Format", "valid entry");
  const e = JSON.parse(c.text);
  r.account = e.account;
  r.endpoint = e.endpoint;

  // Duplicates. An entry this PR removes does not count: that is how an endpoint moves to a new
  // account (the removal is checked on its own).
  const dupEndpoint = base.find((b) => b.endpoint === e.endpoint && b.path !== c.path && !removedPaths.has(b.path));
  if (dupEndpoint) fail("Unique endpoint", `${e.endpoint} is already registered in \`${dupEndpoint.path}\``);
  else pass("Unique endpoint");

  // Live verification. A temporary failure (5xx, timeout, network, RPC drop) is tried once more after
  // the other entries, at least RETRY_AFTER_MS later: miners behind a gateway often answer 503 for a
  // few minutes while busy, and one such minute should not fail a PR of 150 entries.
  const v = await verifyMiner(ctx, { endpoint: e.endpoint, account: e.account });
  if (v.status === "error" && isTransientError(v.error)) { deferred.push({ r, e, h: { pass, fail, warn, note }, firstAt: Date.now() }); continue; }
  liveChecks(r, v, { pass, fail, warn, note });
}

for (const d of deferred) {
  const wait = d.firstAt + RETRY_AFTER_MS - Date.now();
  if (wait > 0) await sleep(wait);
  const v = await verifyMiner(ctx, { endpoint: d.e.endpoint, account: d.e.account });
  if (v.status === "error") v.error = `${v.error} (also on a second try ${Math.round((Date.now() - d.firstAt) / 60_000)} min later)`;
  liveChecks(d.r, v, d.h);
}

await ctx.api.disconnect();

// --- verdict ------------------------------------------------------------------------------------
const globalErrors = [];
if (otherFiles.length && !isMaintainer && !LOCAL) {
  // A file under miners/ that is not an entry path is usually a misplaced entry: say where it goes.
  const misplaced = otherFiles.filter((f) => f.startsWith("miners/"));
  const outside = otherFiles.filter((f) => !f.startsWith("miners/"));
  for (const f of misplaced) {
    const account = f.match(/5[1-9A-HJ-NP-Za-km-z]{47}/)?.[0];
    const hint = account ? ` Move it to \`miners/${config.network}/${account}.json\`.` : "";
    globalErrors.push(`\`${f}\` is not a valid entry path: each entry is one file at \`miners/${config.network}/<account>.json\`.${hint}`);
  }
  if (outside.length) globalErrors.push(`This PR changes files outside \`miners/\`: ${outside.map((f) => `\`${f}\``).join(", ")}. Registration PRs may only add, change or remove entry files.`);
}
if (!results.length && !otherFiles.length) globalErrors.push("No changes found.");
const failed = globalErrors.length > 0 || results.some((r) => r.errors.length);
const verdict = failed ? "fail" : "pass";
const autoMergeEligible = !failed && otherFiles.length === 0 && results.length > 0 && results.every((r) => r.warnings.length === 0);

// --- report -------------------------------------------------------------------------------------
const icon = (ok) => (ok === true ? "✅" : ok === false ? "❌" : "⚠️");
let md = `<!-- miner-registry-check -->\n## Miner registry check: ${verdict === "pass" ? "✅ passed" : "❌ needs changes"}\n\n`;
for (const e of globalErrors) md += `❌ ${e}\n\n`;
if (otherFiles.length && isMaintainer) md += `ℹ️ Maintainer PR also changes non-entry files (${otherFiles.length}); those are not checked here.\n\n`;
for (const r of results) {
  md += `### \`${r.path}\` (${r.status})\n\n`;
  if (r.endpoint) md += `${r.endpoint} → \`${r.account}\`\n\n`;
  md += `| | Check | Detail |\n|---|---|---|\n`;
  for (const c of r.checks) md += `| ${icon(c.ok)} | ${c.name} | ${String(c.detail).replace(/\|/g, "\\|")} |\n`;
  md += "\n";
}
md += verdict === "pass"
  ? (autoMergeEligible
    ? (results.some((r) => r.notes.length) ? "All required checks passed; the ⚠️ readiness notes above do not block it. **Eligible for auto-merge.**\n" : "All checks passed. **Eligible for auto-merge.**\n")
    : "All required checks passed. A maintainer will review the warnings.\n")
  : "Fix the ❌ items and push again; this check re-runs on every push.\n";
md += `\n<sub>Checked ${new Date().toISOString()} against FLOP ${config.network}. Proofs are fresh challenge-response, verified locally.</sub>\n`;

await mkdir(new URL("check/", ROOT), { recursive: true });
await writeFile(new URL("check/report.md", ROOT), md);
await writeFile(new URL("check/result.json", ROOT), JSON.stringify({ verdict, autoMergeEligible, globalErrors, entries: results }, null, 2) + "\n");
console.log(md);
process.exit(failed ? 1 : 0);
