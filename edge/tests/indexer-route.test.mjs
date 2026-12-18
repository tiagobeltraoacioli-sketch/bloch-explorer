import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest, readHedged, DEADLINE_MS, HEDGE_AFTER_MS } from '../../functions/indexer/[[path]].js';
const hash = 'ab'.repeat(32);
function ctx(path, method = 'GET') { return { request: new Request(`https://blochl1.com/indexer/${path}`, { method }), env: {}, waitUntil() {} }; }
test('indexer route rejects writes, unknown paths and malformed pagination without forwarding', async () => {
  const old = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('unexpected upstream request'); };
  try {
    for (const [path, method, status] of [
      ['transactions', 'POST', 405], ['admin', 'GET', 404],
      [`utxos/${hash}?limit=0`, 'GET', 400], [`utxos/${hash}?limit=1001`, 'GET', 400],
      ['transactions?url=http://localhost', 'GET', 400], ['transactions?cursor=bad', 'GET', 400],
      ['transactions?limit=5&limit=10', 'GET', 400],
      ['holders?limit=257', 'GET', 400],
    ]) assert.equal((await onRequest(ctx(path, method))).status, status);
  } finally { globalThis.fetch = old; }
});
test('indexer route preserves exact amounts and only uses its fixed read origin', async () => {
  const old = globalThis.fetch; let target;
  globalThis.fetch = async url => { target = url; return Response.json({ transactions: [{ fee_sat: '9007199254740993' }], next_cursor: null, as_of_slot: 10 }); };
  try {
    const response = await onRequest(ctx('transactions?limit=5'));
    assert.equal(response.status, 200);
    assert.equal(target, 'http://139.180.166.5.nip.io:8080/indexer/transactions?limit=5');
    assert.equal((await response.json()).transactions[0].fee_sat, '9007199254740993');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  } finally { globalThis.fetch = old; }
});
test('holder balance route forwards one validated script reference and exact satoshis', async () => {
  const old = globalThis.fetch; let target;
  globalThis.fetch = async url => { target = url; return Response.json({ script_hash: hash, balance_sat: '9007199254740993', utxo_count: 2, height: 90, chain_tip: hash }); };
  try {
    const response = await onRequest(ctx(`script/${hash}/balance`));
    assert.equal(response.status, 200);
    assert.equal(target, `http://139.180.166.5.nip.io:8080/indexer/script/${hash}/balance`);
    assert.equal((await response.json()).balance_sat, '9007199254740993');
    assert.equal((await onRequest(ctx('script/bad/balance'))).status, 404);
  } finally { globalThis.fetch = old; }
});
test('Oculum holder route forwards bounded rankings without losing amount precision', async () => {
  const old = globalThis.fetch; let target;
  globalThis.fetch = async url => { target = url; return Response.json({ holders: [{ rank: 1, script_hash: hash, balance_sat: '9007199254740993', utxo_count: 1 }], returned: 1 }); };
  try {
    const response = await onRequest(ctx('holders?limit=64'));
    assert.equal(response.status, 200);
    assert.equal(target, 'http://139.180.166.5.nip.io:8080/indexer/holders?limit=64');
    assert.equal((await response.json()).holders[0].balance_sat, '9007199254740993');
  } finally { globalThis.fetch = old; }
});
test('indexer route fails closed on HTML and preserves a reorg conflict', async () => {
  const old = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('<html>not an index</html>');
    assert.equal((await onRequest(ctx('transactions'))).status, 503);
    globalThis.fetch = async () => Response.json({ error: 'snapshot reorganized' }, { status: 409 });
    assert.equal((await onRequest(ctx('transactions'))).status, 409);
  } finally { globalThis.fetch = old; }
});
test('historical availability survives unavailable live corroboration without inventing zero lag', async () => {
  const old = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes('/indexer/health')) return Response.json({ ok: true, indexed_to_slot: 100, indexed_to_height: 90, lag_slots: 0, source: 'archival-1' });
    throw new Error('controlled live RPC outage');
  };
  try {
    const response = await onRequest(ctx('health'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.lag_slots, null);
    assert.equal(body.live_head_available, false);
  } finally { globalThis.fetch = old; }
});

// ── Second attempt on a stalled or failed read ──────────────────────────────
//
// The origin is one distant host. Measured 2026-12-18: it answered a receipts
// read in 7 ms while the same read stalled past the deadline on its way back.
// These tests pin the remedy and its limits: a second connection after
// HEDGE_AFTER_MS, the first one left running, one deadline, two attempts at
// most, and no second attempt when the origin itself has answered.
const stall = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
const receipts = () => Response.json({ transactions: [], next_cursor: null, as_of_slot: 10, source: 'test' });
const turn = () => new Promise(resolve => setImmediate(resolve));

test('a read that stalls is rescued by a second connection, and the stalled one is aborted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = globalThis.fetch; const signals = [];
  globalThis.fetch = (url, init) => { signals.push(init.signal); return signals.length === 1 ? stall(init.signal) : Promise.resolve(receipts()); };
  try {
    const pending = onRequest(ctx('transactions?limit=48'));
    await turn();
    assert.equal(signals.length, 1);
    t.mock.timers.tick(HEDGE_AFTER_MS - 1);
    assert.equal(signals.length, 1, 'no second attempt before its time');
    t.mock.timers.tick(1);
    assert.equal(signals.length, 2);
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).as_of_slot, 10);
    assert.equal(signals[0].aborted, true);
  } finally { globalThis.fetch = old; }
});

test('the first read is not cancelled by the second: if it answers first, it is served', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = globalThis.fetch; const signals = []; let answerFirst;
  globalThis.fetch = (url, init) => {
    signals.push(init.signal);
    return signals.length === 1 ? new Promise(resolve => { answerFirst = resolve; }) : stall(init.signal);
  };
  try {
    const pending = onRequest(ctx('transactions?limit=48'));
    await turn();
    t.mock.timers.tick(HEDGE_AFTER_MS);
    assert.equal(signals.length, 2);
    assert.equal(signals[0].aborted, false, 'the slow first read keeps running');
    answerFirst(receipts());
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal(signals[1].aborted, true);
  } finally { globalThis.fetch = old; }
});

test('a transport failure is tried once more at once; two failures are a 503, never a third attempt', async () => {
  const old = globalThis.fetch; let calls = 0;
  try {
    globalThis.fetch = async () => { calls += 1; if (calls === 1) throw new TypeError('connection reset'); return receipts(); };
    assert.equal((await onRequest(ctx('transactions?limit=48'))).status, 200);
    assert.equal(calls, 2);
    calls = 0;
    globalThis.fetch = async () => { calls += 1; throw new TypeError('connection reset'); };
    const response = await onRequest(ctx('transactions?limit=48'));
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'Historical index unavailable; retry shortly.');
    assert.equal(calls, 2);
  } finally { globalThis.fetch = old; }
});

test('an answer from the origin is final: a wrong type, a wrong status or bad JSON is not asked twice', async () => {
  const old = globalThis.fetch; let calls = 0;
  try {
    for (const upstream of [
      () => new Response('<html>not an index</html>'),
      () => Response.json({ error: 'bad gateway' }, { status: 502 }),
      () => new Response('{"transactions":[', { headers: { 'content-type': 'application/json' } }),
    ]) {
      calls = 0;
      globalThis.fetch = async () => { calls += 1; return upstream(); };
      assert.equal((await onRequest(ctx('transactions'))).status, 503);
      assert.equal(calls, 1);
    }
    calls = 0;
    globalThis.fetch = async () => { calls += 1; return Response.json({ error: 'snapshot reorganized' }, { status: 409 }); };
    assert.equal((await onRequest(ctx('transactions'))).status, 409);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = old; }
});

test('one deadline bounds both attempts, and both are aborted when it passes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = globalThis.fetch; const signals = [];
  globalThis.fetch = (url, init) => { signals.push(init.signal); return stall(init.signal); };
  try {
    const pending = onRequest(ctx('transactions?limit=48'));
    await turn();
    t.mock.timers.tick(HEDGE_AFTER_MS);
    assert.equal(signals.length, 2);
    t.mock.timers.tick(DEADLINE_MS - HEDGE_AFTER_MS - 1);
    assert.equal(signals.some(signal => signal.aborted), false, 'nothing is cut before the deadline');
    t.mock.timers.tick(1);
    const response = await pending;
    assert.equal(response.status, 503);
    assert.equal(signals.every(signal => signal.aborted), true);
    assert.equal(signals.length, 2);
  } finally { globalThis.fetch = old; }
});

test('a second attempt needs its own token: without one the first read runs alone to the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = globalThis.fetch; const signals = []; let asked = 0;
  globalThis.fetch = (url, init) => { signals.push(init.signal); return stall(init.signal); };
  try {
    const pending = readHedged('http://origin.test/indexer/transactions', () => { asked += 1; return false; });
    const outcome = pending.then(() => 'answered', error => error.name);
    await turn();
    t.mock.timers.tick(HEDGE_AFTER_MS);
    assert.equal(asked, 1);
    assert.equal(signals.length, 1);
    t.mock.timers.tick(DEADLINE_MS);
    assert.equal(await outcome, 'TimeoutError');
    assert.equal(asked, 1, 'the token is asked for once, not on every failure');
    assert.equal(signals[0].aborted, true);
  } finally { globalThis.fetch = old; }
});

test('a fast read makes exactly one upstream request and spends no second token', async () => {
  const old = globalThis.fetch; let calls = 0, asked = 0;
  globalThis.fetch = async () => { calls += 1; return receipts(); };
  try {
    const result = await readHedged('http://origin.test/indexer/transactions', () => { asked += 1; return true; });
    assert.equal(result.status, 200);
    assert.equal(result.data.as_of_slot, 10);
    await turn();
    assert.equal(calls, 1);
    assert.equal(asked, 0);
  } finally { globalThis.fetch = old; }
});
