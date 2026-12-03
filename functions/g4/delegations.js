// Cloudflare Pages Function: /g4/delegations
// ---------------------------------------------------------------------------
// The funded-delegation book the node does not list.
//
// Genesis-4 serves `getfundeddelegation` one POSITION at a time and has no
// listing method, no count, and no per-validator total. `getvalidator` reports
// only the validator's own bond (`own_stake_sat`); the delegated stake a
// validator carries is not on its record at all, although consensus adds it:
// the duty roster weighs `own + activated delegated` (transition.rs,
// `duty_roster_at`), and the caps and the inactivity leak then act on that
// combined figure. A page that shows only `own_stake_sat` therefore cannot say
// what of a validator's weight is the operator's and what is delegated.
//
// This walks the positions, once per epoch and cache period for everyone, on
// the same upstreams and behind the same governor as /g4/validators, and
// returns them for the browser to total per validator.
//
// THE END OF THE BOOK. Positions are numbered from 0 with no count exposed. A
// pruned position answers `null` like a position that does not exist, so a
// single `null` is not the end. The walk is paged (PAGE positions per call);
// the client (src/lib/delegations.ts) stops after TWO consecutive pages in
// which every position is `null`, so a run of up to 2 * PAGE - 1 pruned
// positions does not end it early, and says how far it read. Today's book: 19
// positions on 2026-12-03, none pruned.
//
// A NODE THAT IS NOT AT HEAD. The two upstreams are fleet nodes, and the
// validator rollouts restart them: a node replaying from genesis answers RPC
// confidently from an OLD state, in which recent positions do not exist yet
// and read as `null`. On 2026-12-03 a walk that mixed answers this way, with
// reads that failed under load, totalled 231M BLCH where the chain holds
// 391M. So the head of BOTH upstreams is read first and only an upstream
// within MAX_LAG_SLOTS of the freshest serves positions; every answer's own
// `as_of_slot` is held to the same bound; a failed or stale read is retried
// once on the other fresh upstream before it is reported unread.
//
// PAGE SIZE. A Pages Function may make 50 subrequests per invocation, and the
// shared archival governor (edge/governor.js) allows a burst of 60 calls
// refilled at 25 a second. A page is two `getchaininfo` plus PAGE position
// reads plus at most PAGE retries: 42 at 20. Two pages fit in one burst, and
// the client waits out a 503 (Retry-After) instead of failing.
// ---------------------------------------------------------------------------

import { gate, gateResponse } from "../../edge/gate.js";
import { DEFAULT_ARCHIVALS } from "../../edge/pool.js";

/** Positions read per invocation: two pages fit in one governor burst. */
export const PAGE = 20;

/** How far behind the freshest upstream a node may be and still serve positions (4 minutes). */
export const MAX_LAG_SLOTS = 8;

/** Same freshness rule as /g4/validators: epoch in the key, 5 minutes inside it. */
const CACHE_SECONDS = 300;
const UPSTREAM_TIMEOUT_MS = 9000;
const CONCURRENCY = 6;
/** A cursor beyond this is not a position anyone holds; clamp, do not walk. */
const MAX_FROM = 1_000_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(status, body, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...(extraHeaders || {}) },
  });
}

function upstreams(env) {
  return [
    env.G4_ARCHIVAL_1 || DEFAULT_ARCHIVALS[0],
    env.G4_ARCHIVAL_2 || DEFAULT_ARCHIVALS[1],
  ];
}

async function rpc(url, method, params) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || [] }),
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`archival HTTP ${res.status}`);
    const body = await res.json();
    if (body && body.error) throw new Error(body.error.message || "rpc error");
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

/** Bounded-concurrency map; per-item failures are captured, never thrown. */
async function mapLimit(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  const runner = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = { ok: true, value: await work(items[i], i) };
      } catch (e) {
        out[i] = { ok: false, error: String((e && e.message) || e) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return out;
}

const SAT = /^\d{1,40}$/;
const HEX32 = /^[0-9a-f]{64}$/;
const uint = (v) => Number.isSafeInteger(v) && v >= 0;
const uintOrNull = (v) => v === null || uint(v);

/**
 * The fields the page uses, checked, from one `getfundeddelegation` answer.
 * Anything malformed is reported as unreadable rather than passed through:
 * a satoshi figure that is not a digit string would throw in the browser's
 * BigInt, and a page that cannot total its rows must say so.
 */
export function cleanPosition(position, v) {
  if (!v || typeof v !== "object") return null;
  const ok =
    v.position === position && uint(v.delegator) && uint(v.validator) &&
    typeof v.owner_pubkey_hash === "string" && HEX32.test(v.owner_pubkey_hash) &&
    typeof v.principal_sat === "string" && SAT.test(v.principal_sat) &&
    typeof v.activated_sat === "string" && SAT.test(v.activated_sat) &&
    uint(v.requested_epoch) && uintOrNull(v.deactivate_epoch) && uintOrNull(v.inactive_since) &&
    uintOrNull(v.withdrawable_epoch) && typeof v.withdrawn === "boolean" && typeof v.mature === "boolean";
  if (!ok) throw new Error("malformed getfundeddelegation answer");
  return {
    position: v.position,
    delegator: v.delegator,
    validator: v.validator,
    owner_pubkey_hash: v.owner_pubkey_hash,
    principal_sat: v.principal_sat,
    activated_sat: v.activated_sat,
    requested_epoch: v.requested_epoch,
    deactivate_epoch: v.deactivate_epoch,
    inactive_since: v.inactive_since,
    withdrawable_epoch: v.withdrawable_epoch,
    withdrawn: v.withdrawn,
    mature: v.mature,
  };
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  // Aligned to the page, so `?from=7` and `?from=0` are one cache entry.
  const raw = Number(url.searchParams.get("from") || 0);
  const wanted = Number.isFinite(raw) ? Math.min(MAX_FROM, Math.max(0, Math.floor(raw))) : 0;
  const from = wanted - (wanted % PAGE);

  {
    const refusal = gate(request, { clientCost: 1, upstreamCalls: 2, method: url.pathname });
    if (refusal) return gateResponse(refusal, CORS);
  }
  const urls = upstreams(env);
  // Both heads, then only the upstreams at (or within MAX_LAG_SLOTS of) the
  // freshest one. See "A NODE THAT IS NOT AT HEAD" above.
  const heads = (await Promise.all(urls.map(async (u) => {
    try {
      const v = await rpc(u, "getchaininfo", []);
      return v && Number.isSafeInteger(v.slot) ? { url: u, value: v } : null;
    } catch {
      return null;
    }
  }))).filter(Boolean);
  if (heads.length === 0) {
    return json(502, { error: "no archival answered getchaininfo" });
  }
  const top = heads.reduce((a, b) => (b.value.slot > a.value.slot ? b : a));
  const fresh = heads.filter((h) => h.value.slot >= top.value.slot - MAX_LAG_SLOTS).map((h) => h.url);
  const stale = heads.filter((h) => h.value.slot < top.value.slot - MAX_LAG_SLOTS).map((h) => h.url);
  const head = { value: top.value, source: top.url };
  const epoch = head.value.epoch;
  const minSlot = top.value.slot - MAX_LAG_SLOTS;

  const keyUrl = new URL(url.origin + url.pathname);
  keyUrl.searchParams.set("from", String(from));
  keyUrl.searchParams.set("epoch", String(epoch));
  const cacheKey = new Request(keyUrl.toString(), { method: "GET" });
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) {
    const withMark = new Response(hit.body, hit);
    withMark.headers.set("X-Bloch-Cache", "hit");
    return withMark;
  }

  {
    const refusal = gate(request, { clientCost: 2, upstreamCalls: PAGE, method: url.pathname });
    if (refusal) return gateResponse(refusal, CORS);
  }

  const wantedPositions = Array.from({ length: PAGE }, (_, i) => from + i);
  // One read from a fresh upstream (alternating, so neither carries the whole
  // page), checked against the head; a failure or a stale answer is retried
  // once on the other fresh upstream.
  const readAt = async (u, position) => {
    const v = await rpc(u, "getfundeddelegation", [position]);
    if (v && !(Number.isSafeInteger(v.as_of_slot) && v.as_of_slot >= minSlot)) {
      throw new Error(`stale answer (as of slot ${v.as_of_slot}, head ${top.value.slot})`);
    }
    return cleanPosition(position, v);
  };
  const settled = await mapLimit(wantedPositions, CONCURRENCY, async (position, n) => {
    const first = fresh[n % fresh.length];
    try {
      return await readAt(first, position);
    } catch (e) {
      const other = fresh.find((u) => u !== first);
      if (!other) throw e;
      return await readAt(other, position);
    }
  });

  const positions = [];
  const unread = [];
  settled.forEach((r, n) => {
    if (!r.ok) unread.push({ position: wantedPositions[n], error: r.error });
    else if (r.value) positions.push(r.value);
  });

  const payload = {
    epoch,
    head_slot: head.value && head.value.slot,
    from,
    to: from + PAGE,
    positions,
    unread,
    // The client decides where the book ends (two empty pages in a row).
    next: from + PAGE <= MAX_FROM ? from + PAGE : null,
    source: head.source,
    // Upstreams left out because they were behind the head (a node replaying).
    stale_upstreams: stale.length,
    generated_at: Math.floor(Date.now() / 1000),
  };

  // A page with an unread position is served but not cached: the next reader
  // gets a fresh walk instead of the gap for five minutes.
  const res = json(200, payload, {
    "Cache-Control": unread.length ? "no-store" : `public, max-age=${CACHE_SECONDS}`,
    "X-Bloch-Cache": "miss",
  });
  if (!unread.length) context.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}
