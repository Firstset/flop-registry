// Registry entry validation (structure only; liveness is lib/verify.mjs).

import { decodeAddress, encodeAddress } from "@polkadot/util-crypto";

export const SCHEMA_VERSION = 1;
export const ALLOWED_KEYS = ["account", "endpoint", "source", "references"];
export const SOURCES = ["submitted", "github-issue", "scan"];
export const ENTRY_PATH = /^miners\/(testnet)\/(5[1-9A-HJ-NP-Za-km-z]{47})\.json$/;

/** Returns a list of problems; empty means structurally valid. */
export function validateEntry(path, text) {
  const m = ENTRY_PATH.exec(path);
  if (!m) return [`\`${path}\` is not under miners/<network>/<account>.json`];
  let e;
  try {
    e = JSON.parse(text);
  } catch (err) {
    return [`not valid JSON: ${err.message}`];
  }
  if (!e || typeof e !== "object" || Array.isArray(e)) return ["entry must be a JSON object"];
  const problems = [];
  for (const k of Object.keys(e)) if (!ALLOWED_KEYS.includes(k)) problems.push(`unknown field \`${k}\``);
  for (const k of ["account", "endpoint"]) if (typeof e[k] !== "string" || !e[k]) problems.push(`missing \`${k}\``);
  if (problems.length) return problems;

  try {
    if (encodeAddress(decodeAddress(e.account), 42) !== e.account) problems.push("`account` must use SS58 prefix 42");
  } catch {
    problems.push("`account` is not a valid SS58 address");
  }
  if (e.account !== m[2]) problems.push(`file name must be the account: expected \`miners/${m[1]}/${e.account}.json\``);
  if (!/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/.test(e.endpoint)) problems.push("`endpoint` must be `https://host[:port]`, lowercase, no path or trailing slash");
  if (e.source !== undefined && !SOURCES.includes(e.source)) problems.push(`\`source\` must be one of ${SOURCES.join(", ")}`);
  if (e.references !== undefined && (!Array.isArray(e.references) || e.references.length > 10 || e.references.some((r) => typeof r !== "string" || !/^https:\/\//.test(r)))) {
    problems.push("`references` must be up to 10 https URLs");
  }
  return problems;
}

export function networkOf(path) {
  return ENTRY_PATH.exec(path)?.[1];
}

/** Repository config (config/registry.json). */
export async function loadConfig() {
  const { readFile } = await import("node:fs/promises");
  return JSON.parse(await readFile(new URL("../config/registry.json", import.meta.url), "utf8"));
}

/** True if `host` is `suffix` or a subdomain of it. */
export function hostMatches(host, suffixes) {
  return suffixes.some((s) => host === s || host.endsWith(`.${s}`));
}
