// SPDX-License-Identifier: AGPL-3.0-or-later
// /g4/delegations (functions/g4/delegations.js), the per-validator totals in
// src/lib/delegations.ts, and the leak arithmetic on own + delegated stake in
// src/lib/validators.ts. The book below has the shape of mainnet's on
// 2026-12-03: positions 0..18, the first two withdrawn.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { reset, fakeCache } from './harness.mjs';
import { onRequestGet, cleanPosition, PAGE } from '../../functions/g4/delegations.js';
import { bookFrom, delegationStatus, delegatedActive } from '../../src/lib/delegations.ts';
import { leakedSat, leakedFraction } from '../../src/lib/validators.ts';

const BLCH = 100_000_000n;
const OWNER = 'e48c50ebeb7ecd1ea05593d24c81d340556e425df94d560c265e3a747ec1b555';

function position(n, validator, principalBlch, over = {}) {
  const principal = (BigInt(principalBlch) * BLCH).toString();
  return {
    position: n, delegator: n, validator, owner_pubkey_hash: OWNER, as_of_slot: 321690,
    principal_sat: principal, activated_sat: principal, requested_epoch: 5000 + n,
    deactivate_epoch: null, inactive_since: null, withdrawable_epoch: null, withdrawn: false, mature: false,
    fee_rewards_sat: '0', issuance_rewards_sat: '0', slash_losses_sat: '0', next_base_fee_millisat_per_gas: '10',
    ...over,
  };
}

// Positions 0..18. 0 and 1: withdrawn delegation to the exited validator 148.
const BOOK = [
  position(0, 148, 10_000, { activated_sat: '0', deactivate_epoch: 4939, inactive_since: 4971, withdrawable_epoch: 7019, withdrawn: true }),
  position(1, 148, 20_000_000, { activated_sat: '0', deactivate_epoch: 4939, inactive_since: 4971, withdrawable_epoch: 7019, withdrawn: true }),
  ...[[0, 20e6], [0, 20e6], [10, 40e6], [11, 20e6], [11, 20e6], [18, 40e6], [23, 20e6], [24, 20e6], [24, 20e6],
    [24, 20e6], [25, 20e6], [29, 20e6], [42, 20e6], [45, 40e6], [46, 40e6], [67, 10e6], [139, 1e6]]
    .map(([v, amount], i) => position(i + 2, v, amount)),
];

/**
 * Two upstreams. `behind` puts one of them (by url) that many slots behind the
 * head with a book cut at `knows` positions, as a node replaying from genesis
 * answers. `failAt` / `staleAt` / `malformedAt` take { url?, position }:
 * without a url every upstream misbehaves for that position.
 */
function upstream({ book = BOOK, epoch = 10052, failAt = null, malformedAt = null, staleAt = null, behind = null } = {}) {
  const calls = [];
  const hits = (rule, url, p) => rule && rule.position === p && (!rule.url || rule.url === url);
  const f = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ url, method, params });
    const lag = behind && behind.url === url ? behind.slots : 0;
    const slot = epoch * 32 + 5 - lag;
    if (method === 'getchaininfo') return Response.json({ jsonrpc: '2.0', id: 1, result: { epoch: Math.floor(slot / 32), slot } });
    if (method === 'getfundeddelegation') {
      const p = params[0];
      if (hits(failAt, url, p)) return new Response('bad gateway', { status: 502 });
      const known = behind && behind.url === url ? p < behind.knows : true;
      let result = known ? book[p] ?? null : null;
      if (result) result = { ...result, as_of_slot: hits(staleAt, url, p) ? slot - 100 : slot };
      if (result && hits(malformedAt, url, p)) result = { ...result, principal_sat: 12 };
      return Response.json({ jsonrpc: '2.0', id: 1, result });
    }
    return Response.json({ jsonrpc: '2.0', id: 1, error: { message: 'unknown method' } });
  };
  f.calls = calls;
  return f;
}

const ENV = { G4_ARCHIVAL_1: 'http://arch-a/', G4_ARCHIVAL_2: 'http://arch-b/' };
let cache;
beforeEach(() => {
  reset();
  cache = fakeCache();
  globalThis.caches = { default: cache };
});

async function get(from, fetchImpl) {
  globalThis.fetch = fetchImpl;
  const request = new Request(`https://blochl1.com/g4/delegations?from=${from}`, { headers: { 'cf-connecting-ip': '203.0.113.7' } });
  const pending = [];
  const res = await onRequestGet({ request, env: ENV, waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return { res, body: await res.json() };
}

test('page 0 returns every position in it, checked, with a cursor; the walk alternates upstreams', async () => {
  const f = upstream();
  const { res, body } = await get(0, f);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-bloch-cache'), 'miss');
  assert.equal(body.epoch, 10052);
  assert.equal(body.from, 0);
  assert.equal(body.to, PAGE);
  assert.equal(body.next, PAGE);
  assert.deepEqual(body.positions.map((p) => p.position), BOOK.map((p) => p.position));
  assert.deepEqual(body.unread, []);
  // Only the fields the page uses travel; the per-delegator reward fields do not.
  assert.deepEqual(Object.keys(body.positions[0]).sort(), [
    'activated_sat', 'deactivate_epoch', 'delegator', 'inactive_since', 'mature', 'owner_pubkey_hash',
    'position', 'principal_sat', 'requested_epoch', 'validator', 'withdrawable_epoch', 'withdrawn',
  ]);
  const reads = f.calls.filter((c) => c.method === 'getfundeddelegation');
  assert.equal(reads.length, PAGE);
  assert.ok(reads.some((c) => c.url === 'http://arch-a/') && reads.some((c) => c.url === 'http://arch-b/'));
});

test('a second read in the same epoch is a cache hit and walks nothing; a new epoch walks again', async () => {
  await get(0, upstream());
  const f = upstream();
  const { res } = await get(0, f);
  assert.equal(res.headers.get('x-bloch-cache'), 'hit');
  assert.equal(f.calls.filter((c) => c.method === 'getfundeddelegation').length, 0);
  const g = upstream({ epoch: 10053 });
  const again = await get(0, g);
  assert.equal(again.res.headers.get('x-bloch-cache'), 'miss');
  assert.equal(g.calls.filter((c) => c.method === 'getfundeddelegation').length, PAGE);
});

test('the cursor is aligned to the page and clamped', async () => {
  const { body } = await get(7, upstream());
  assert.equal(body.from, 0);
  const neg = await get(-5, upstream());
  assert.equal(neg.body.from, 0);
  const junk = await get('abc', upstream());
  assert.equal(junk.body.from, 0);
});

test('an unreadable or malformed position is reported, and the page is not cached', async () => {
  const { res, body } = await get(0, upstream({ failAt: { position: 3 }, malformedAt: { position: 5 } }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(body.unread.map((u) => u.position).sort((a, b) => a - b), [3, 5]);
  assert.equal(body.positions.length, BOOK.length - 2);
  assert.equal(cache.store.size, 0);
});

test('a node behind the head (replaying) is left out; its partial book never reaches the page', async () => {
  // arch-b is 2,000 slots behind and knows only the first 5 positions.
  const f = upstream({ behind: { url: 'http://arch-b/', slots: 2000, knows: 5 } });
  const { body } = await get(0, f);
  assert.deepEqual(body.positions.map((p) => p.position), BOOK.map((p) => p.position));
  assert.deepEqual(body.unread, []);
  assert.equal(body.stale_upstreams, 1);
  assert.equal(f.calls.filter((c) => c.method === 'getfundeddelegation' && c.url === 'http://arch-b/').length, 0);
});

test('a failed or stale read on one node is retried on the other', async () => {
  const f = upstream({ failAt: { url: 'http://arch-a/', position: 2 }, staleAt: { url: 'http://arch-b/', position: 3 } });
  const { body } = await get(0, f);
  assert.deepEqual(body.unread, []);
  assert.deepEqual(body.positions.map((p) => p.position), BOOK.map((p) => p.position));
  const reads = (p) => f.calls.filter((c) => c.method === 'getfundeddelegation' && c.params[0] === p).map((c) => c.url);
  assert.deepEqual(reads(2), ['http://arch-a/', 'http://arch-b/']);
  assert.deepEqual(reads(3), ['http://arch-b/', 'http://arch-a/']);
  // Within the 50-subrequest budget even if every read were retried.
  assert.ok(2 + 2 * PAGE <= 50);
});

test('no upstream answering getchaininfo is a 502, not an empty book', async () => {
  globalThis.fetch = async () => new Response('down', { status: 503 });
  const request = new Request('https://blochl1.com/g4/delegations?from=0');
  const res = await onRequestGet({ request, env: ENV, waitUntil: () => {} });
  assert.equal(res.status, 502);
});

test('cleanPosition refuses a position that does not match what was asked or is malformed', () => {
  assert.equal(cleanPosition(4, null), null);
  assert.throws(() => cleanPosition(4, BOOK[5]));
  assert.throws(() => cleanPosition(5, { ...BOOK[5], activated_sat: '1e9' }));
  assert.throws(() => cleanPosition(5, { ...BOOK[5], owner_pubkey_hash: 'xyz' }));
  assert.equal(cleanPosition(5, BOOK[5]).validator, 11);
});

test('per-validator totals: active, not active, withdrawn history', () => {
  const leaving = position(19, 24, 5_000_000, { activated_sat: (2_000_000n * BLCH).toString(), deactivate_epoch: 10040 });
  const warming = position(20, 139, 3_000_000, { activated_sat: (1_000_000n * BLCH).toString() });
  const book = bookFrom([...BOOK, leaving, warming], { epoch: 10052, unread: [], readTo: 72, source: 'x', generatedAt: 0, cached: false });
  assert.equal(delegationStatus(BOOK[0]), 'withdrawn');
  assert.equal(delegationStatus(BOOK[2]), 'active');
  assert.equal(delegationStatus(leaving), 'leaving');
  assert.equal(delegationStatus(warming), 'activating');
  assert.equal(delegationStatus({ ...leaving, mature: true }), 'withdrawable');

  assert.equal(delegatedActive(book, 0), 40_000_000n * BLCH);
  assert.equal(delegatedActive(book, 24), 62_000_000n * BLCH);
  assert.equal(book.byValidator.get(24).leavingSat, 3_000_000n * BLCH);
  assert.equal(book.byValidator.get(139).activatingSat, 2_000_000n * BLCH);
  assert.equal(book.byValidator.get(148).positions.length, 0);
  assert.equal(book.byValidator.get(148).withdrawn, 2);
  assert.equal(delegatedActive(book, 148), 0n);
  assert.equal(delegatedActive(book, 1), 0n);
  assert.equal(delegatedActive(null, 0), 0n);
  assert.equal(book.live, 19);
  assert.equal(book.withdrawnSat, 20_010_000n * BLCH);
  // 391M activated in positions 2..18, plus 2M still activated in the leaving one and 1M in the warming one.
  assert.equal(book.activeSat, (391_000_000n + 2_000_000n + 1_000_000n) * BLCH);
});

test('leak on own + delegated stake: a delegated validator is not reported as unleaked', () => {
  // Validator 24 on 2026-12-03: own 20,871,976 BLCH, 60M delegated, weight 21,731,552 BLCH.
  const v24 = { own_stake_sat: (20_871_976n * BLCH).toString(), effective_stake_sat: (21_731_552n * BLCH).toString() };
  assert.equal(leakedSat(v24), 0n, 'against own alone the gap disappears');
  const lost = leakedSat(v24, 60_000_000n * BLCH);
  assert.equal(lost, (20_871_976n + 60_000_000n - 21_731_552n) * BLCH);
  assert.equal(Math.round(leakedFraction(v24, 60_000_000n * BLCH) * 1000), 731);
  // Validator 2, no delegation: the same fraction, as the proportional reduction predicts.
  const v2 = { own_stake_sat: (26_678_506n * BLCH).toString(), effective_stake_sat: (7_168_928n * BLCH).toString() };
  assert.equal(Math.round(leakedFraction(v2) * 1000), 731);
  // Not in the roster: no figure.
  assert.equal(leakedSat({ own_stake_sat: '1', effective_stake_sat: null }, 5n), null);
  // External validator 139: own + delegated = weight, nothing lost.
  const v139 = { own_stake_sat: (34_783n * BLCH).toString(), effective_stake_sat: (1_034_783n * BLCH).toString() };
  assert.equal(leakedSat(v139, 1_000_000n * BLCH), 0n);
});
