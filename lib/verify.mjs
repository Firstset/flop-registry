// Core checks shared by every script: probe an endpoint, verify what it signs, bind its session
// key to its account and read chain facts. Nothing here trusts the FLOP gateway or the mailbox:
// the mailbox and FLOPScan are only used as relays/indexes for data that is verified locally.

import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import net from "node:net";
import { ApiPromise, WsProvider } from "@polkadot/api";
import { decodeAddress, encodeAddress, cryptoWaitReady, signatureVerify, sr25519Verify } from "@polkadot/util-crypto";
import { u8aToHex, hexToU8a } from "@polkadot/util";
// These modules are not in the SDK's public exports (0.14.0, pinned exactly), so locate the
// package through Node's resolver (works wherever npm put it) and import the files directly.
const sdkDist = new URL("./", import.meta.resolve("@flop-labs/sdk"));
const { verifySessionInfoProof, sessionInfoMessage, modelIdentityHash, isCanonicalEndpoint } = await import(new URL("miner-admission.js", sdkDist));
const { sessionOfferMessage } = await import(new URL("compute-channel/offers.js", sdkDist));

export const NETWORKS = {
  testnet: {
    rpc: "wss://testnet.flop.network",
    genesisHash: "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    mailbox: "https://mailbox.testnet.flop.network",
    flopscan: "https://testnet.flopscan.io/api",
  },
};

const bare = (h) => String(h).replace(/^0x/, "").toLowerCase();
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Seconds or HTTP date in Retry-After, as milliseconds (capped at 60 s); undefined if absent. */
function retryAfterMs(r) {
  const v = r.headers.get("retry-after");
  if (!v) return undefined;
  const ms = /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 60_000) : undefined;
}

/** fetch with retries: 5xx and network errors back off 1 s, 2 s, 4 s, … (at most 30 s); 429 waits
 * for Retry-After or 5 s, 10 s, 20 s, … (at most 60 s). After the last try a 429 response is
 * returned, not thrown. */
export async function fetchRetry(url, init = {}, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20_000), ...init });
      if (r.status === 429 && i < tries - 1) {
        await r.body?.cancel();
        await sleep(retryAfterMs(r) ?? Math.min(5000 * 2 ** i, 60_000));
        continue;
      }
      if (r.status >= 500) throw new Error(`HTTP ${r.status}`);
      return r;
    } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(Math.min(1000 * 2 ** i, 30_000));
    }
  }
  throw last;
}

/** Connect once; every check below takes this context. */
export async function connect(networkName = "testnet", rpcOverride) {
  const net = NETWORKS[networkName];
  if (!net) throw new Error(`unknown network ${networkName}`);
  await cryptoWaitReady();
  const api = await ApiPromise.create({ provider: new WsProvider(rpcOverride || net.rpc), noInitWarn: true });
  if (api.genesisHash.toHex() !== net.genesisHash) throw new Error(`RPC genesis ${api.genesisHash.toHex()} is not ${networkName}`);
  return { api, net, network: networkName, genesis: hexToU8a(net.genesisHash), offersByMiner: null };
}

// ---------------------------------------------------------------------------------------------
// 1. Endpoint probe

/** Normalise user input to an origin; canonical = what a miner may advertise (https, no path). */
export function normaliseEndpoint(input) {
  const u = new URL(input.trim());
  const origin = `${u.protocol}//${u.host}`.toLowerCase();
  return { origin, canonical: isCanonicalEndpoint(origin) };
}

/** Refuse hosts that resolve to private, loopback, link-local or CGNAT space (SSRF guard for CI). */
export async function assertPublicHost(origin) {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  for (const { address } of addrs) {
    const v4 = address.replace(/^::ffff:/, "");
    if (/^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|22[4-9]\.|2[3-5]\d\.)/.test(v4)
      || /^(::1?$|f[cd]|fe[89ab])/i.test(address)) {
      throw new Error(`${host} resolves to non-public address ${address}`);
    }
  }
}

/** Cheap fingerprint: an unsigned /session/info answers 401 with a challenge header. */
export async function looksLikeMiner(origin, timeoutMs = 6000) {
  const probe = (async () => {
    const r = await fetch(`${origin}/session/info`, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const hit = r.status === 401 && r.headers.has("x-flop-session-challenge");
    r.body?.cancel().catch(() => {});
    return hit;
  })().catch(() => false);
  return withDeadline(probe, timeoutMs + 2000, false);
}

/** Resolve to `fallback` if `promise` has not settled by `ms` (some sockets ignore abort). */
export function withDeadline(promise, ms, fallback) {
  let t;
  return Promise.race([promise, new Promise((ok) => { t = setTimeout(() => ok(fallback), ms); })]).finally(() => clearTimeout(t));
}

function wireToIdentity(w) {
  return {
    requestedSlug: w.requested_slug, registryModel: w.registry_model, registryVersion: w.registry_version,
    modelHash: hexToU8a("0x" + w.model_hash), precision: w.precision,
    decodePolicyHash: hexToU8a("0x" + w.decode_policy_hash), measuredRoot: hexToU8a("0x" + w.measured_root),
    backendModelName: w.backend_model_name,
  };
}

/**
 * Fresh challenge → signed info proof → verified. Returns what the endpoint proved, or throws.
 * The account comes from the proof; pass `expectedAccount` to require a specific one.
 */
export async function proveEndpoint(ctx, origin, { expectedAccount, timeoutMs = 25_000 } = {}) {
  const challenge = randomBytes(32);
  const res = await fetch(`${origin}/session/info-proof`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ challenge: challenge.toString("hex"), version: 2 }),
  });
  if (res.status !== 200) throw new Error(`info-proof HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 64 * 1024) throw new Error("info-proof too large");
  return verifyProof(ctx, { challenge: "0x" + challenge.toString("hex"), proof: JSON.parse(text) }, { expectedAccount });
}

/**
 * Check a signed info proof against the challenge it answered: `raw` is `{ challenge, proof }`
 * as `proveEndpoint` returns it, so a stored proof can be re-verified later by anyone. The
 * signature binds the proof to the challenge, not to a time: freshness needs your own challenge.
 */
export function verifyProof(ctx, raw, { expectedAccount } = {}) {
  const { proof } = raw;
  const challenge = hexToU8a("0x" + bare(raw.challenge));
  if (challenge.length !== 32) throw new Error("challenge must be 32 bytes");
  if (bare(proof.genesis_hash) !== bare(ctx.net.genesisHash)) throw new Error(`endpoint serves another chain (genesis 0x${bare(proof.genesis_hash).slice(0, 12)}…)`);
  const account = encodeAddress("0x" + bare(proof.account_id), 42);
  if (expectedAccount && bare(u8aToHex(decodeAddress(expectedAccount))) !== bare(proof.account_id)) {
    throw new Error(`endpoint serves account ${account}, not ${expectedAccount}`);
  }
  const expected = {
    challenge, genesisHash: ctx.genesis, account: hexToU8a("0x" + proof.account_id),
    enclaveKey: hexToU8a("0x" + proof.enclave_key), modelIdentityHash: modelIdentityHash(wireToIdentity(proof.model_identity)),
  };
  let ready = true;
  if (proof.ready === true) {
    if (!verifySessionInfoProof(proof, expected)) throw new Error("info-proof did not verify (bad signature or malformed fields)");
  } else {
    // The SDK verifier refuses not-ready proofs outright. A signed "not ready" still proves the
    // endpoint is this account's session server, so check the signature over the same bytes.
    ready = false;
    const info = {
      genesisHash: expected.genesisHash, account: expected.account, enclaveKey: expected.enclaveKey,
      modelIdentity: wireToIdentity(proof.model_identity), ready: false,
      image: { version: proof.image?.version ?? "", revision: proof.image?.revision ?? "" },
      ...(proof.backend ? { backend: { version: proof.backend.version, revision: proof.backend.revision, chat_profile: proof.backend.chat_profile } } : {}),
    };
    if (!sr25519Verify(sessionInfoMessage(challenge, info), hexToU8a("0x" + bare(proof.signature)), expected.enclaveKey)) {
      throw new Error("info-proof did not verify (bad signature or malformed fields)");
    }
  }
  return {
    account,
    ready,
    enclaveKey: "0x" + bare(proof.enclave_key),
    model: proof.model_identity.requested_slug,
    modelHash: "0x" + bare(proof.model_identity.model_hash),
    precision: proof.model_identity.precision,
    worker: proof.image,
    backend: proof.backend ?? null,
    raw: { challenge: "0x" + bare(raw.challenge), proof },
  };
}

// ---------------------------------------------------------------------------------------------
// 2. Session key → account binding

async function fetchPage(url) {
  for (let round = 0; ; round++) {
    try {
      const r = await fetchRetry(url, {}, 6);
      if (r.ok || round >= 3) return r;
      await r.body?.cancel();
    } catch (e) {
      if (round >= 3) throw e;
    }
    await sleep(60_000 * 2 ** round);
  }
}

/** All live signed offers from the mailbox, grouped by miner. Loaded once per run and shared by
 * concurrent callers (one in-flight load, not one per check). */
export function loadOffers(ctx) {
  ctx.offersPromise ??= (async () => {
    const byMiner = new Map();
    // The mailbox serves at most 100 offers a page (27k+ offers is 270+ requests), rate-limits
    // with 429 and has short 503 outages. Pages are paced; a page that still fails after
    // fetchRetry's own retries is tried again after 1, 2 and 4 minutes before the load gives up.
    for (let offset = 0; ; await sleep(200)) {
      const r = await fetchPage(`${ctx.net.mailbox}/api/session-offers?limit=100&offset=${offset}`);
      if (!r.ok) throw new Error(`mailbox offers HTTP ${r.status}`);
      const page = await r.json();
      for (const row of page.data) {
        const m = row.offer.miner;
        if (!byMiner.has(m)) byMiner.set(m, []);
        byMiner.get(m).push(row);
      }
      offset += page.data.length;
      if (!page.pagination?.hasMore || page.data.length === 0) break;
    }
    ctx.offersByMiner = byMiner;
    return byMiner;
  })();
  ctx.offersPromise.catch(() => { ctx.offersPromise = undefined; }); // allow a retry after failure
  return ctx.offersPromise;
}

/** Live signed offers of one account. Uses the full list if this run loaded it (bulk runs);
 * otherwise asks the mailbox for just this miner's offers, usually one request instead of 200+
 * pages. Cached per run. Signatures are still verified locally by the caller. */
export function offersFor(ctx, account) {
  if (ctx.offersPromise) return ctx.offersPromise.then((m) => m.get(account) ?? []);
  ctx.offersByAccount ??= new Map();
  if (!ctx.offersByAccount.has(account)) {
    const p = (async () => {
      const rows = [];
      for (let offset = 0; ; await sleep(200)) {
        const r = await fetchPage(`${ctx.net.mailbox}/api/session-offers?miner=${account}&limit=100&offset=${offset}`);
        if (!r.ok) throw new Error(`mailbox offers HTTP ${r.status}`);
        const page = await r.json();
        // If the mailbox ever ignores the filter, fall back to the full list rather than page it per account.
        if (page.data.some((row) => row.offer.miner !== account)) return (await loadOffers(ctx)).get(account) ?? [];
        rows.push(...page.data);
        offset += page.data.length;
        if (!page.pagination?.hasMore || page.data.length === 0) return rows;
      }
    })();
    ctx.offersByAccount.set(account, p);
    p.catch(() => ctx.offersByAccount.delete(account)); // allow a retry after failure
  }
  return ctx.offersByAccount.get(account);
}

/** True if `row.offer` is signed by `account` (default: the offer's own miner) for this network.
 * `row` is a mailbox row: `{ offer, minerSignature }`. Anything else in the row is not covered.
 * The mailbox relays whatever is posted: a row missing signed fields is false, not an exception. */
export function verifyOffer(ctx, row, account = row?.offer?.miner) {
  try {
    const raw = row.offer;
    const offer = {
      ...raw, modelHash: hexToU8a(raw.modelHash), enclaveKey: hexToU8a(raw.enclaveKey),
      minEscrow: BigInt(raw.minEscrow), maxDuration: BigInt(raw.maxDuration), expiry: BigInt(raw.expiry), nonce: BigInt(raw.nonce),
      ...(raw.forward ? { forward: Object.fromEntries(Object.entries(raw.forward).map(([k, v]) => [k, typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : v])) } : {}),
    };
    return signatureVerify(sessionOfferMessage(ctx.genesis, offer), row.minerSignature, account).isValid;
  } catch {
    return false;
  }
}

/**
 * The proof's session key is self-asserted. It is bound to the account if the account itself
 * signed an offer naming that key (mailbox relays it; we verify the signature), or if a compute
 * channel on chain names it.
 */
export async function bindKey(ctx, account, enclaveKey) {
  const offers = await offersFor(ctx, account);
  for (const row of offers) {
    if (bare(row.offer.enclaveKey) === bare(enclaveKey) && verifyOffer(ctx, row, account)) {
      return { status: "bound", via: "signed-offer", nonce: row.offer.nonce };
    }
  }
  try {
    const r = await fetchRetry(`${ctx.net.flopscan}/compute-channels?miner=${account}&limit=10`);
    for (const c of (await r.json()).data ?? []) {
      const ch = await ctx.api.query.computeChannel.channels(c.channelId);
      if (ch.isSome && bare(u8aToHex(ch.unwrap().enclaveKey)) === bare(enclaveKey)) {
        return { status: "bound", via: "on-chain-channel", channelId: c.channelId };
      }
    }
  } catch { /* index unavailable: fall through */ }
  return { status: "unbound", liveOffers: offers.length };
}

// ---------------------------------------------------------------------------------------------
// 3. Chain facts

export async function chainFacts(ctx, account, modelHash) {
  const { api } = ctx;
  const [staking, cap, model, head] = await Promise.all([
    api.query.minerStaking.miners(account),
    api.query.hwCalibration.benchmarkBurstCaps(account),
    modelHash ? api.query.modelRegistry.models(modelHash) : null,
    api.rpc.chain.getHeader(),
  ]);
  const s = staking.toJSON();
  const c = cap.toJSON();
  const lease = Number(api.consts.hwCalibration.calibrationLeaseBlocks.toString());
  const blk = head.number.toNumber();
  return {
    block: blk,
    registered: !!s,
    isActive: s?.isActive ?? false,
    registeredAtBlock: s?.registeredAt ?? null,
    calibration: c ? {
      capGflopsPerSec: c.capGflopsPerSec, tier: c.assuranceTier, version: c.calibrationVersion,
      acceptedAtBlock: c.acceptedAt, leaseActive: blk < c.acceptedAt + lease,
    } : null,
    modelRegistered: model ? model.isSome : null,
    modelName: model?.isSome ? model.unwrap().modelName.toUtf8() : null,
  };
}

// ---------------------------------------------------------------------------------------------

/** Full check of one endpoint. Never throws; returns a result with `status`. */
export async function verifyMiner(ctx, { endpoint, account }) {
  const timeout = { status: "error", error: "verification timed out" };
  const r = await withDeadline(verifyMinerInner(ctx, { endpoint, account }), 90_000, null);
  return r ?? { endpoint, checkedAt: new Date().toISOString(), ...timeout };
}

async function verifyMinerInner(ctx, { endpoint, account }) {
  const out = { endpoint, checkedAt: new Date().toISOString() };
  try {
    const { origin, canonical } = normaliseEndpoint(endpoint);
    out.canonicalEndpoint = canonical;
    await assertPublicHost(origin);
    out.proof = await proveWithRetry(ctx, origin, account);
    out.account = out.proof.account;
    out.keyBinding = await bindKey(ctx, out.account, out.proof.enclaveKey);
    out.chain = await chainFacts(ctx, out.account, out.proof.modelHash);
    out.status = out.proof.ready ? "ok" : "not-ready";
  } catch (e) {
    out.status = "error";
    out.error = e.message;
  }
  return out;
}

/** Miners often stall for a single request (a slow proof, a proxy restarting), so a timeout,
 * network error or 5xx gets one more try with a fresh challenge. A proof that arrives and fails
 * verification, or a 4xx, is final. Worst case 25 s + 5 s + 25 s stays inside verifyMiner's 90 s. */
async function proveWithRetry(ctx, origin, account, tries = 2) {
  for (let i = 1; ; i++) {
    try {
      return await proveEndpoint(ctx, origin, { expectedAccount: account });
    } catch (e) {
      if (i >= tries || !isTransient(e)) throw e;
      await sleep(5000);
    }
  }
}

function isTransient(e) {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return true;
  if (e instanceof TypeError && /fetch failed/i.test(e.message)) return true; // DNS, TLS, reset
  return /^info-proof HTTP 5\d\d$/.test(e?.message ?? "");
}

/** Whether a verifyMiner error message looks temporary (worth another try minutes later): a 5xx
 * from the endpoint, a timeout, a network or DNS error, or the RPC connection dropping. A proof that
 * fails to verify, a 4xx or a wrong account is not. */
export function isTransientError(message = "") {
  return /^info-proof HTTP 5\d\d$/.test(message)
    || /timed out|timeout|aborted|fetch failed|socket hang up|WebSocket is not connected|disconnected|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND/i.test(message);
}

/** Run `fn` over `items` with bounded concurrency. */
export async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}
