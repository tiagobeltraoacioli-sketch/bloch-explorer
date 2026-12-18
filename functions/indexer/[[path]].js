// SPDX-License-Identifier: AGPL-3.0-or-later
// A bounded, read-only route to the independent archival indexer process.
import { Bucket, clientBucket, clientKey } from '../../edge/governor.js';
import { handleRead, buildOpts, runtimeFor } from '../../edge/core.js';
const budget = new Bucket(40, 15, Date.now);
const HASH = '[a-fA-F0-9]{64}';
const route = new RegExp(`^(?:health|holders|transactions|(?:utxos|history|tx)/${HASH}|script/${HASH}/balance|outpoint/${HASH}/[0-9]{1,10}|block/${HASH}/transactions)$`);
const origin = 'http://139.180.166.5.nip.io:8080/indexer/';
const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers });

// The read origin is one host, far from most callers: the largest answer
// (48 receipts, about 220 KB uncompressed) crosses a path of about 320 ms
// round trip from the edge location nearest a South American reader. Measured
// 2026-12-18 from that location, 255 reads: 0.6 to 0.8 s on a reused
// connection, 2.2 to 2.9 s on a new one, three between 3 and 5 s, and one that
// stalled past the deadline while the origin had answered in 7 ms. A stall
// belongs to one connection, so the remedy is a second connection, not a
// longer wait.
//
// DEADLINE_MS bounds the whole request, exactly as before. HEDGE_AFTER_MS is
// when a second, independent attempt starts if the first has not answered; the
// first is NOT cancelled, so no read that succeeded before this change can fail
// because of it. Whichever attempt answers first is served and the other is
// aborted. A second attempt also starts at once when the first fails in
// transport. There are never more than two attempts, and each one spends its
// own token of the shared budget: without a token there is no second attempt.
export const DEADLINE_MS = 7000;
export const HEDGE_AFTER_MS = 3000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** A definitive answer from this route that is not the upstream's own. */
class Refusal extends Error {
  constructor(status, body) { super(body.error); this.status = status; this.body = body; }
}

/** One complete upstream read: status, type and size checked, body parsed. */
async function readOnce(target, signal) {
  const upstream = await fetch(target, { signal, redirect: 'manual', headers: { accept: 'application/json' } });
  if (![200, 400, 404, 409, 503].includes(upstream.status) || !upstream.headers.get('content-type')?.includes('application/json')) {
    throw new Refusal(503, { error: 'Historical index unavailable.' });
  }
  const reader = upstream.body.getReader();
  let bytes = 0; const chunks = [];
  while (true) {
    const { value, done } = await reader.read(); if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) { await reader.cancel(); throw new Refusal(502, { error: 'Indexer response exceeded its size limit.' }); }
    chunks.push(value);
  }
  const text = await new Blob(chunks).text();
  let data;
  // A complete answer that is not JSON is the origin's answer, not a stall.
  try { data = JSON.parse(text); } catch { throw new Refusal(503, { error: 'Historical index unavailable; retry shortly.' }); }
  return { status: upstream.status, ok: upstream.ok, data };
}

/**
 * Read `target` with at most two attempts inside one deadline.
 *
 * Resolves with the first complete read. Rejects with a `Refusal` as soon as
 * an attempt gets a definitive refusal (the origin answered; asking again
 * would only double its load), or with the last transport error once no
 * attempt is left, or with a timeout at the deadline.
 *
 * @param {string} target
 * @param {() => boolean} maySpend  takes one token for a second attempt
 */
export function readHedged(target, maySpend) {
  return new Promise((resolve, reject) => {
    const controllers = [];
    let running = 0, settled = false, secondUsed = false;
    let hedge = null, deadline = null;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hedge); clearTimeout(deadline);
      for (const controller of controllers) controller.abort();
      settle(value);
    };
    const launch = () => {
      const controller = new AbortController();
      controllers.push(controller); running += 1;
      readOnce(target, controller.signal).then(
        result => finish(resolve, result),
        error => {
          running -= 1;
          if (settled) return;
          if (error instanceof Refusal) return finish(reject, error);
          if (second()) return;
          if (running === 0) finish(reject, error);
        },
      );
    };
    const second = () => {
      if (settled || secondUsed) return false;
      secondUsed = true;
      if (!maySpend()) return false;
      launch();
      return true;
    };
    hedge = setTimeout(second, HEDGE_AFTER_MS);
    deadline = setTimeout(() => finish(reject, new DOMException('Historical index deadline exceeded', 'TimeoutError')), DEADLINE_MS);
    launch();
  });
}
export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== 'GET') return answer(405, { error: 'Read-only endpoint; GET required.' });
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/indexer\//, '');
  if (!route.test(path)) return answer(404, { error: 'Unknown indexer endpoint.' });
  if (url.search.length > 350) return answer(400, { error: 'Query too long.' });
  const seen = new Set();
  for (const [key, value] of url.searchParams) {
    if (seen.has(key)) return answer(400, { error: 'Duplicate parameter.' });
    seen.add(key);
    if (key === 'limit' && /^[0-9]{1,4}$/.test(value) && +value >= 1 && +value <= (path === 'holders' ? 256 : 1000)) continue;
    if (key === 'cursor' && /^[0-9]{1,16}-[a-f0-9]{64}-[0-9]{1,16}$/.test(value)) continue;
    if (key === 'block' && /^[a-f0-9]{64}$/.test(value)) continue;
    return answer(400, { error: 'Invalid indexer parameter.' });
  }
  if (!clientBucket(clientKey(request), Date.now).take(2) || !budget.take()) {
    return answer(429, { error: 'Read budget exceeded; retry shortly.' });
  }
  try {
    const upstream = await readHedged(origin + path + url.search, () => budget.take());
    const data = upstream.data;
    if (path === 'health' && upstream.ok) {
      const observed = await handleRead({ jsonrpc: '2.0', id: 1, method: 'getchaininfo', params: [] }, { ...buildOpts(env, request, runtimeFor(context)), budgetMs: 4000 });
      const head = observed.body?.result;
      if (!head || !Number.isSafeInteger(head.slot)) {
        // A network-read failure must not erase verified historical receipts.
        // Preserve storage health and state explicitly that live lag is unknown.
        data.lag_slots = null;
        data.lag_basis = 'live network comparison unavailable';
        data.live_head_available = false;
      } else {
        data.lag_slots = Math.max(0, head.slot - data.indexed_to_slot);
        data.lag_basis = 'explorer corroborated archival head';
        data.observed_head_slot = head.slot;
        data.live_head_available = true;
      }
    }
    return answer(upstream.status, data);
  } catch (error) {
    if (error instanceof Refusal) return answer(error.status, error.body);
    console.error('Historical index request failed:', error?.name, error?.message);
    return answer(503, { error: 'Historical index unavailable; retry shortly.' });
  }
}
