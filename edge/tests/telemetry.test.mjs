// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TELEMETRY_LIMITS, deriveHostKey, fleetAggregate, handleObservability, handlePeerDistribution,
  handlePeerHistory, handleTelemetryIngest, signReport, validateReport,
} from '../telemetry.js';
import { memoryD1 } from './d1-memory.mjs';

const MASTER = 'test-master-secret-0123456789abcdef-0123456789abcdef';
const NOW = 1720000000000;
const NOW_S = NOW / 1000;

function environment(hosts = 'g4-a g4-b') {
  return { TELEMETRY_DB: memoryD1(), TELEMETRY_HOSTS: hosts, TELEMETRY_INGEST_MASTER: MASTER };
}

function node(overrides = {}) {
  return { head_slot: 70001, finalized_epoch: 2187, behind_by_slots: 0, heartbeat_unix: NOW_S - 1,
    peer_count: 100, peer_count_p2p: 0, peer_count_devnet: 100, mempool_size: 0,
    blocks_per_minute: 2, rejected_1h: 0, ...overrides };
}

function report(overrides = {}) {
  const nodes = overrides.nodes ?? [node()];
  return { v: 1, at: NOW_S, targets: { total: nodes.length, up: nodes.length }, nodes,
    sys: { cpu_busy_cores: 0.5, mem_total_bytes: 100, mem_available_bytes: 40, root_avail_bytes: 80, root_size_bytes: 100 },
    ...overrides };
}

async function signed(host, body, timestamp, master = MASTER) {
  return { key: host, timestamp: String(timestamp), body,
    signature: await signReport(await deriveHostKey(master, host), String(timestamp), body) };
}

async function send(env, host, value, now = NOW) {
  const body = JSON.stringify(value);
  return handleTelemetryIngest(await signed(host, body, Math.floor(now / 1000)), env, { now: () => now });
}

function storedHosts(env) {
  return env.TELEMETRY_DB.sqlite.prepare('SELECT host FROM telemetry_hosts ORDER BY host').all().map(row => row.host);
}

test('reads and ingest are explicit when the store or the allowlist is absent', async () => {
  for (const env of [{}, { TELEMETRY_HOSTS: 'g4-a' }, { TELEMETRY_DB: memoryD1() }, { TELEMETRY_DB: memoryD1(), TELEMETRY_HOSTS: 'NOT VALID!' }]) {
    const out = await handleObservability(env, { now: () => 123 });
    assert.equal(out.status, 200);
    assert.equal(out.body.state, 'unconfigured');
    assert.equal(out.body.data, null);
    assert.equal(out.body.error.reason, 'telemetry_not_configured');
    assert.equal((await handlePeerDistribution(env, { now: () => 123 })).body.state, 'unconfigured');
    assert.equal((await handlePeerHistory(env, { now: () => 123 })).body.state, 'unconfigured');
  }
  // A short master secret is no secret: ingest stays closed.
  const weak = { TELEMETRY_DB: memoryD1(), TELEMETRY_HOSTS: 'g4-a', TELEMETRY_INGEST_MASTER: 'short' };
  const refused = await send(weak, 'g4-a', report());
  assert.equal(refused.status, 503);
  assert.equal(refused.body.error.reason, 'telemetry_ingest_unconfigured');
  assert.deepEqual(storedHosts(weak), []);
});

test('ingest accepts only an allowlisted host with a valid signature', async () => {
  const env = environment();
  const body = JSON.stringify(report());
  const good = await signed('g4-a', body, NOW_S);
  const attempts = [
    { ...good, key: 'g4-z' },                                         // not on the allowlist
    { ...good, key: 'g4-b' },                                         // another host's signature
    { ...good, signature: 'v1=' + '0'.repeat(64) },
    { ...good, signature: good.signature.slice(3) },                  // no scheme prefix
    { ...good, signature: undefined },
    { ...good, timestamp: String(NOW_S + 1) },                        // signed time altered
    { ...good, timestamp: 'now' },
    { ...good, body: body.replace('70001', '70002') },                // body altered after signing
    { ...good, body: '' },
    await signed('g4-a', body, NOW_S, MASTER + 'x'),                  // wrong master
    { ...good, key: 'G4-A' },
  ];
  for (const attempt of attempts) {
    const out = await handleTelemetryIngest(attempt, env, { now: () => NOW });
    assert.equal(out.status, 401);
    assert.deepEqual(out.body, { ok: false, error: { reason: 'unauthorized' } });
  }
  assert.deepEqual(storedHosts(env), []);
  const accepted = await handleTelemetryIngest(good, env, { now: () => NOW });
  assert.equal(accepted.status, 202);
  assert.deepEqual(accepted.body, { ok: true });
  assert.deepEqual(storedHosts(env), ['g4-a']);
});

test('a host key is specific to its host and does not reveal the master', async () => {
  const a = await deriveHostKey(MASTER, 'g4-a'), b = await deriveHostKey(MASTER, 'g4-b');
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal(a, await deriveHostKey(MASTER, 'g4-a'));
  assert.ok(!a.includes(MASTER));
});

test('reports outside the clock window, replays and oversized bodies are refused', async () => {
  const env = environment();
  const late = NOW + (TELEMETRY_LIMITS.clockWindowSeconds + 1) * 1000;
  // Correctly signed, but the request is too old for the edge clock.
  const body = JSON.stringify(report());
  const old = await handleTelemetryIngest(await signed('g4-a', body, NOW_S), env, { now: () => late });
  assert.equal(old.status, 409);
  assert.equal(old.body.error.reason, 'timestamp_out_of_window');
  // A fresh request carrying an old sample.
  const stale = await handleTelemetryIngest(await signed('g4-a', body, late / 1000), env, { now: () => late });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.reason, 'report_time_out_of_window');
  assert.deepEqual(storedHosts(env), []);

  assert.equal((await send(env, 'g4-a', report())).status, 202);
  const replay = await send(env, 'g4-a', report());
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error.reason, 'stale_report');
  const earlier = await send(env, 'g4-a', report({ at: NOW_S - 5 }));
  assert.equal(earlier.body.error.reason, 'stale_report');
  assert.equal((await send(env, 'g4-a', report({ at: NOW_S + 20 }), NOW + 20_000)).status, 202);

  const huge = JSON.stringify({ ...report(), padding: 'x'.repeat(TELEMETRY_LIMITS.maxBodyBytes) });
  const tooLarge = await handleTelemetryIngest(await signed('g4-a', huge, NOW_S), env, { now: () => NOW });
  assert.equal(tooLarge.status, 413);
  const notJson = await handleTelemetryIngest(await signed('g4-b', '{not json', NOW_S), env, { now: () => NOW });
  assert.equal(notJson.status, 400);
  assert.equal(notJson.body.error.reason, 'report_not_json');
});

test('a report is reduced to the fixed numeric shape and anything else is refused', () => {
  const checked = validateReport({ ...report({ nodes: [{ ...node(), validator: 'v42', instance: '10.0.0.1:17442' }] }),
    hostname: 'must-not-be-stored', labels: { rack: 'a' } });
  assert.equal(checked.ok, true);
  assert.deepEqual(Object.keys(checked.report), ['v', 'at', 'targets', 'nodes', 'sys']);
  assert.deepEqual(Object.keys(checked.report.nodes[0]).sort(), ['behind_by_slots', 'blocks_per_minute',
    'finalized_epoch', 'head_slot', 'heartbeat_unix', 'mempool_size', 'peer_count', 'peer_count_devnet',
    'peer_count_p2p', 'rejected_1h']);
  assert.ok(!JSON.stringify(checked.report).includes('must-not-be-stored'));
  assert.ok(!JSON.stringify(checked.report).includes('10.0.0.1'));
  // Gauges an older node does not export arrive as null and stay null.
  const sparse = validateReport(report({ nodes: [{ head_slot: 5 }], sys: null }));
  assert.equal(sparse.ok, true);
  assert.equal(sparse.report.nodes[0].peer_count, null);
  assert.equal(sparse.report.sys, null);

  for (const [bad, reason] of [
    [null, 'report_not_an_object'], [[], 'report_not_an_object'],
    [{ ...report(), v: 2 }, 'unsupported_report_version'],
    [{ ...report(), at: -1 }, 'invalid_report_time'], [{ ...report(), at: 1.5 }, 'invalid_report_time'],
    [{ ...report(), targets: { total: 1, up: 2 } }, 'invalid_targets'],
    [{ ...report(), targets: { total: 1000, up: 1 } }, 'invalid_targets'],
    [{ ...report(), nodes: 'none' }, 'invalid_nodes'],
    [report({ nodes: [node(), node()], targets: { total: 2, up: 1 } }), 'invalid_nodes'],
    [report({ nodes: ['x'] }), 'invalid_node'],
    [report({ nodes: [node({ head_slot: -1 })] }), 'invalid_node_head_slot'],
    [report({ nodes: [node({ peer_count: 1.5 })] }), 'invalid_node_peer_count'],
    [report({ nodes: [node({ peer_count: '100' })] }), 'invalid_node_peer_count'],
    [report({ nodes: [node({ mempool_size: -3 })] }), 'invalid_node_mempool_size'],
    [report({ nodes: [node({ blocks_per_minute: Infinity })] }), 'invalid_node_blocks_per_minute'],
    [report({ sys: { cpu_busy_cores: 1, mem_total_bytes: 10, mem_available_bytes: 11, root_avail_bytes: 1, root_size_bytes: 2 } }), 'invalid_sys'],
    [report({ sys: { cpu_busy_cores: 1, mem_total_bytes: 0, mem_available_bytes: 0, root_avail_bytes: 1, root_size_bytes: 2 } }), 'invalid_sys'],
    [report({ sys: 'busy' }), 'invalid_sys'],
  ]) assert.deepEqual(validateReport(bad), { ok: false, reason });
});

test('observability exposes fleet aggregates without host labels, keys or addresses', async () => {
  const env = environment();
  const a = report({
    targets: { total: 4, up: 3 },
    nodes: [
      node({ peer_count: 104, peer_count_p2p: 100, peer_count_devnet: 4, heartbeat_unix: NOW_S - 1, mempool_size: 0, blocks_per_minute: 2.1 }),
      node({ peer_count: 105, peer_count_p2p: 100, peer_count_devnet: 5, heartbeat_unix: NOW_S - 9, mempool_size: 5, behind_by_slots: 1, rejected_1h: 2 }),
      node({ head_slot: 0, heartbeat_unix: 0, peer_count: 0, peer_count_p2p: 0, peer_count_devnet: 0, behind_by_slots: null, finalized_epoch: 0, blocks_per_minute: null, mempool_size: 7 }),
    ],
    sys: { cpu_busy_cores: 0.75, mem_total_bytes: 1000, mem_available_bytes: 400, root_avail_bytes: 125, root_size_bytes: 1000 },
  });
  const b = report({
    nodes: [
      node({ head_slot: 70002, finalized_epoch: 2188, peer_count: 106, peer_count_p2p: 106, peer_count_devnet: 0, heartbeat_unix: NOW_S - 3, blocks_per_minute: 2.4, behind_by_slots: 3 }),
      node({ peer_count: 108, peer_count_p2p: 100, peer_count_devnet: 8, heartbeat_unix: NOW_S - 2, mempool_size: 1 }),
    ],
    sys: { cpu_busy_cores: 0.25, mem_total_bytes: 3000, mem_available_bytes: 2100, root_avail_bytes: 900, root_size_bytes: 1000 },
  });
  assert.equal((await send(env, 'g4-a', a)).status, 202);
  assert.equal((await send(env, 'g4-b', b)).status, 202);
  const out = await handleObservability(env, { now: () => NOW });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, 'live');
  assert.equal(out.body.partial, false);
  assert.equal(out.body.error, null);
  assert.deepEqual(out.body.reports, { received: 2, expected: 2 });
  const data = out.body.data;
  assert.equal(data.provider, 'Bloch Telemetry');
  assert.deepEqual(data.coverage, { collection: true, bloch: true, host: true });
  // Each host agent is itself a target: 4 + 2 node targets, plus two agents.
  assert.deepEqual(data.collection, { hosts_expected: 2, hosts_reporting: 2,
    targets_total: 8, targets_healthy: 7, targets_unhealthy: 1 });
  assert.deepEqual(data.bloch, {
    nodes: 4, head_slot: 70002, finalized_epoch: 2188, worst_lag_slots: 3,
    peers: 423, peer_reporting_nodes: 4, peer_isolated_nodes: 0, peer_sampled_at: (NOW_S - 9) * 1000,
    peer_min_per_node: 104, peer_median_per_node: 105.5, peer_max_per_node: 108,
    peer_p2p_connections: 406, peer_devnet_connections: 17,
    // The booting node's pool counts toward the total but is not a sampled chain observer.
    mempool_transactions: 13, mempool_sampled_nodes: 4, mempool_min_transactions: 0, mempool_max_transactions: 5,
    // One synchronized node's rate: the 2.4 reading is three slots behind and is not used.
    blocks_per_minute: 2.1, rejected_blocks_1h: 2, heartbeat_age_seconds: 9,
  });
  assert.deepEqual(data.host, { nodes: 2, cpu_busy_cores: 1, memory_used_bytes: 1500, memory_total_bytes: 4000,
    root_disk_free_bytes: 1025, root_disk_min_free_percent: 12.5 });
  const publicBody = JSON.stringify(out.body);
  for (const secret of ['g4-a', 'g4-b', MASTER, await deriveHostKey(MASTER, 'g4-a'), 'targets":{"total"']) {
    assert.ok(!publicBody.includes(secret), secret);
  }
});

test('old peer samples cannot be represented as a current network reading', async () => {
  const env = environment('g4-a');
  await send(env, 'g4-a', report({ nodes: [node({ heartbeat_unix: NOW_S - 200 }), node({ heartbeat_unix: NOW_S - 91 })] }));
  const bloch = (await handleObservability(env, { now: () => NOW })).body.data.bloch;
  for (const name of ['peers', 'peer_reporting_nodes', 'peer_isolated_nodes', 'peer_sampled_at', 'peer_min_per_node',
    'peer_median_per_node', 'peer_max_per_node', 'peer_p2p_connections', 'peer_devnet_connections']) {
    assert.equal(bloch[name], null, name);
  }
  // The rest of the reading is still the node's own report.
  assert.equal(bloch.nodes, 2);
  assert.equal(bloch.head_slot, 70001);
  assert.equal(bloch.heartbeat_age_seconds, 200);
  // A heartbeat from the future is not evidence of freshness either.
  const future = environment('g4-a');
  await send(future, 'g4-a', report({ nodes: [node({ heartbeat_unix: NOW_S + 6 })] }));
  assert.equal((await handleObservability(future, { now: () => NOW })).body.data.bloch.peers, null);
  // Exactly at the limit is still current; one node's stale heartbeat removes only that node.
  const edge = environment('g4-a');
  await send(edge, 'g4-a', report({ nodes: [node({ heartbeat_unix: NOW_S - 90, peer_count: 7, peer_count_devnet: 7 }), node({ heartbeat_unix: NOW_S - 91 })] }));
  const kept = (await handleObservability(edge, { now: () => NOW })).body.data.bloch;
  assert.equal(kept.peers, 7);
  assert.equal(kept.peer_reporting_nodes, 1);
});

test('transport breakdown requires full reporter coverage and an exact total', async () => {
  for (const nodes of [
    [node({ peer_count: 10, peer_count_p2p: 6, peer_count_devnet: 4 }), node({ peer_count: 5, peer_count_p2p: null, peer_count_devnet: null })],
    [node({ peer_count: 10, peer_count_p2p: 6, peer_count_devnet: 3 }), node({ peer_count: 5, peer_count_p2p: 5, peer_count_devnet: 0 })],
  ]) {
    const env = environment('g4-a');
    await send(env, 'g4-a', report({ nodes }));
    const bloch = (await handleObservability(env, { now: () => NOW })).body.data.bloch;
    assert.equal(bloch.peers, 15);
    assert.equal(bloch.peer_p2p_connections, null);
    assert.equal(bloch.peer_devnet_connections, null);
  }
});

test('a measured zero is reported as zero, never as missing', async () => {
  const env = environment('g4-a');
  await send(env, 'g4-a', report({ nodes: [node({ peer_count: 0, peer_count_devnet: 0 }), node({ peer_count: 0, peer_count_devnet: 0 })] }));
  const bloch = (await handleObservability(env, { now: () => NOW })).body.data.bloch;
  assert.equal(bloch.peers, 0);
  assert.equal(bloch.peer_isolated_nodes, 2);
  assert.equal(bloch.peer_min_per_node, 0);
  assert.equal(bloch.peer_median_per_node, 0);
  assert.equal(bloch.mempool_transactions, 0);
  assert.equal(bloch.rejected_blocks_1h, 0);
});

test('a configured fleet with no reports is awaiting telemetry, not down', async () => {
  const env = environment();
  const out = await handleObservability(env, { now: () => 789 });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, 'awaiting_telemetry');
  assert.deepEqual(out.body.data.coverage, { collection: false, bloch: false, host: false });
  assert.deepEqual(out.body.reports, { received: 0, expected: 2 });
  assert.equal(out.body.data.bloch.nodes, null);
  assert.equal(out.body.data.host.nodes, null);
  // Two agents are expected and neither has answered.
  assert.deepEqual(out.body.data.collection, { hosts_expected: 2, hosts_reporting: 0,
    targets_total: 2, targets_healthy: 0, targets_unhealthy: 2 });
});

test('a host that goes quiet makes the reading partial and its targets unhealthy', async () => {
  const env = environment();
  await send(env, 'g4-a', report({ nodes: [node({ peer_count: 50, peer_count_devnet: 50 })] }));
  await send(env, 'g4-b', report({ nodes: [node(), node()], targets: { total: 3, up: 2 } }));
  const later = NOW + TELEMETRY_LIMITS.reportMaxAgeMs + 1_000;
  await send(env, 'g4-a', report({ at: later / 1000, nodes: [node({ peer_count: 51, peer_count_devnet: 51, heartbeat_unix: later / 1000 - 2 })] }), later);
  const out = await handleObservability(env, { now: () => later });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, 'partial');
  assert.equal(out.body.partial, true);
  assert.equal(out.body.error.reason, 'telemetry_partial_read');
  assert.deepEqual(out.body.reports, { received: 1, expected: 2 });
  assert.equal(out.body.data.bloch.nodes, 1);
  assert.equal(out.body.data.bloch.peers, 51);
  assert.equal(out.body.data.host.nodes, 1);
  // g4-a: its agent and one node. g4-b: its agent and three node targets, all unhealthy.
  assert.deepEqual(out.body.data.collection, { hosts_expected: 2, hosts_reporting: 1,
    targets_total: 6, targets_healthy: 2, targets_unhealthy: 4 });
});

test('a host removed from the allowlist stops counting and can no longer write', async () => {
  const db = memoryD1();
  const before = { TELEMETRY_DB: db, TELEMETRY_HOSTS: 'g4-a g4-b', TELEMETRY_INGEST_MASTER: MASTER };
  await send(before, 'g4-a', report());
  await send(before, 'g4-b', report());
  const after = { ...before, TELEMETRY_HOSTS: 'g4-a' };
  const out = await handleObservability(after, { now: () => NOW + 10_000 });
  assert.equal(out.body.state, 'live');
  assert.deepEqual(out.body.reports, { received: 1, expected: 1 });
  assert.equal(out.body.data.bloch.nodes, 1);
  assert.equal((await send(after, 'g4-b', report({ at: NOW_S + 30 }), NOW + 30_000)).status, 401);
});

test('a failing store is reported as unavailable on every route', async () => {
  const broken = { prepare() { return { bind() { return this; }, async all() { throw new Error('d1 down'); } }; },
    async batch() { throw new Error('d1 down'); } };
  const env = { TELEMETRY_DB: broken, TELEMETRY_HOSTS: 'g4-a', TELEMETRY_INGEST_MASTER: MASTER };
  const read = await handleObservability(env, { now: () => NOW });
  assert.equal(read.status, 503);
  assert.equal(read.body.state, 'unavailable');
  assert.equal(read.body.data, null);
  assert.equal(read.body.error.reason, 'telemetry_store_unavailable');
  assert.equal((await handlePeerDistribution(env, { now: () => NOW })).body.error.reason, 'telemetry_distribution_unavailable');
  assert.equal((await handlePeerHistory(env, { now: () => NOW })).body.error.reason, 'telemetry_history_unavailable');
  const write = await send(env, 'g4-a', report());
  assert.equal(write.status, 503);
  assert.equal(write.body.error.reason, 'telemetry_store_unavailable');
  assert.ok(!JSON.stringify([read, write]).includes('d1 down'));
});

test('peer distribution exposes only sorted aggregate frequencies', async () => {
  const env = environment();
  await send(env, 'g4-a', report({ nodes: [node({ peer_count: 127, peer_count_devnet: 127 }), node({ peer_count: 4, peer_count_devnet: 4, heartbeat_unix: NOW_S - 30 })] }));
  await send(env, 'g4-b', report({ nodes: [node({ peer_count: 127, peer_count_devnet: 127 }), node({ head_slot: 0, peer_count: 9 })] }));
  const out = await handlePeerDistribution(env, { now: () => NOW });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, 'live');
  assert.deepEqual(out.body.data, { bins: [
    { connections_per_node: 4, reporting_nodes: 1 },
    { connections_per_node: 127, reporting_nodes: 2 },
  ], reporting_nodes: 3, peer_sampled_at: (NOW_S - 30) * 1000 });
  for (const secret of ['g4-a', 'g4-b', MASTER]) assert.ok(!JSON.stringify(out.body).includes(secret));
});

test('peer distribution withholds bins when the node heartbeats are stale', async () => {
  const env = environment('g4-a');
  await send(env, 'g4-a', report({ nodes: [node({ heartbeat_unix: NOW_S - 200 })] }));
  const out = await handlePeerDistribution(env, { now: () => NOW });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, 'awaiting_telemetry');
  assert.equal(out.body.data, null);
  // A reading that was fresh when cached is re-dated against a later request.
  const aging = environment('g4-a');
  await send(aging, 'g4-a', report({ nodes: [node({ heartbeat_unix: NOW_S - 88 })] }));
  assert.equal((await handlePeerDistribution(aging, { now: () => NOW })).body.state, 'live');
  assert.equal((await handlePeerDistribution(aging, { now: () => NOW + 3_000 })).body.state, 'awaiting_telemetry');
});

test('history records the reading at each five-minute close and preserves gaps', async () => {
  const env = environment('g4-a');
  const base = Math.floor(NOW_S / 3600) * 3600 + 3600;            // an exact hour
  const at = seconds => base + seconds;
  const push = async (seconds, peers) => send(env, 'g4-a',
    report({ at: at(seconds), nodes: [node({ peer_count: peers, peer_count_devnet: peers, heartbeat_unix: at(seconds) - 1 })] }), at(seconds) * 1000);
  // Three reports inside the window that closes at base+300; the last one stands.
  for (const [seconds, peers] of [[10, 5300], [80, 5400], [290, 5500]]) assert.equal((await push(seconds, peers)).status, 202);
  // Nothing at all in the next window; then one report in the window closing at base+900.
  assert.equal((await push(700, 5600)).status, 202);
  const out = await handlePeerHistory(env, { now: () => at(905) * 1000 });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, 'live');
  assert.equal(out.body.data.period, '6h');
  assert.equal(out.body.data.step_seconds, 300);
  assert.equal(out.body.data.points.length, 73);
  assert.equal(out.body.data.end_at, at(900) * 1000);
  assert.equal(out.body.data.valid_points, 2);
  const tail = out.body.data.points.slice(-4);
  assert.deepEqual(tail, [
    { at: at(0) * 1000, connections: null, reporting_nodes: null },
    { at: at(300) * 1000, connections: 5500, reporting_nodes: 1 },
    { at: at(600) * 1000, connections: null, reporting_nodes: null },
    { at: at(900) * 1000, connections: 5600, reporting_nodes: 1 },
  ]);
  // The quarter-hour series received only the window that closed on a quarter hour.
  const day = await handlePeerHistory(env, { period: '24h', now: () => at(905) * 1000 });
  assert.equal(day.body.data.step_seconds, 900);
  assert.equal(day.body.data.points.length, 97);
  assert.equal(day.body.data.valid_points, 1);
  assert.deepEqual(day.body.data.points.at(-1), { at: at(900) * 1000, connections: 5600, reporting_nodes: 1 });
  const week = await handlePeerHistory(env, { period: '7d', now: () => at(905) * 1000 });
  assert.equal(week.body.data.points.length, 169);
  assert.equal(week.body.data.valid_points, 0);
  assert.equal(week.body.state, 'awaiting_telemetry');
  for (const secret of ['g4-a', MASTER]) assert.ok(!JSON.stringify([out.body, day.body]).includes(secret));
});

test('history writes are throttled, skipped without fresh peers, and pruned', async () => {
  const env = environment('g4-a');
  const db = env.TELEMETRY_DB.sqlite;
  const rows = () => db.prepare('SELECT res, at, connections, written_at FROM telemetry_peer_points ORDER BY res, at').all();
  const base = Math.floor(NOW_S / 3600) * 3600 + 3600;
  const push = async (seconds, peers, heartbeatAge = 1) => send(env, 'g4-a',
    report({ at: base + seconds, nodes: [node({ peer_count: peers, peer_count_devnet: peers, heartbeat_unix: base + seconds - heartbeatAge })] }), (base + seconds) * 1000);
  await push(10, 100);
  await push(30, 200);                                   // 20 s later: no rewrite yet
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].connections, 100);
  await push(61, 300);                                   // past the write interval
  assert.equal(rows()[0].connections, 300);
  await push(320, 400, 200);                             // stale heartbeat: no point for this window
  assert.equal(rows().length, 1);
  // A window closing on the hour feeds all three series.
  await push(3590, 500);
  assert.deepEqual(rows().map(row => [row.res, row.at - base]), [[300, 300], [300, 3600], [900, 3600], [3600, 3600]]);
  // Each series keeps its own window: 7 h, 25 h and 8 days.
  for (const [seconds, expected] of [
    [8 * 3600, [[900, 3600], [3600, 3600]]],
    [27 * 3600, [[3600, 3600]]],
    [9 * 86400, []],
  ]) {
    await push(seconds + 5, 600, 200);                   // no fresh peers: nothing written, nothing pruned
    await push(seconds + 70, 600);
    const kept = rows().filter(row => row.at - base <= 3600).map(row => [row.res, row.at - base]);
    assert.deepEqual(kept, expected);
  }
});

test('history periods are allowlisted with bounded fixed resolutions', async () => {
  const env = environment('g4-a');
  for (const [period, step, steps] of [['6h', 300, 72], ['24h', 900, 96], ['7d', 3600, 168]]) {
    const out = await handlePeerHistory(env, { period, now: () => NOW });
    assert.equal(out.status, 200);
    assert.equal(out.body.state, 'awaiting_telemetry');
    assert.equal(out.body.data.period, period);
    assert.equal(out.body.data.step_seconds, step);
    assert.equal(out.body.data.points.length, steps + 1);
    assert.equal(out.body.data.valid_points, 0);
    assert.equal(out.body.data.end_at - out.body.data.start_at, steps * step * 1000);
  }
  for (const period of ['30d', '1h', '', '6h; DROP TABLE telemetry_hosts', '__proto__']) {
    const invalid = await handlePeerHistory(env, { period, now: () => NOW });
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.body.error.allowed, ['6h', '24h', '7d']);
  }
});

test('a new report is visible to the next read in the same isolate', async () => {
  const env = environment('g4-a');
  await send(env, 'g4-a', report({ nodes: [node({ peer_count: 10, peer_count_devnet: 10 })] }));
  assert.equal((await handleObservability(env, { now: () => NOW })).body.data.bloch.peers, 10);
  await send(env, 'g4-a', report({ at: NOW_S + 1, nodes: [node({ peer_count: 11, peer_count_devnet: 11 })] }), NOW + 1_000);
  assert.equal((await handleObservability(env, { now: () => NOW + 1_100 })).body.data.bloch.peers, 11);
});

test('aggregation ignores rows from hosts that are not on the allowlist', () => {
  const row = (host, peers) => ({ host, received_at: NOW, report: validateReport(report({ nodes: [node({ peer_count: peers, peer_count_devnet: peers })] })).report });
  const fleet = fleetAggregate([row('g4-a', 10), row('intruder', 999)], NOW, ['g4-a']);
  assert.equal(fleet.data.bloch.peers, 10);
  assert.equal(fleet.hostsReporting, 1);
});

test('the Pages route takes signed reports by POST and stays read-only otherwise', async () => {
  const { onRequest } = await import('../../functions/api/[[path]].js');
  const env = environment('g4-a');
  const body = JSON.stringify(report({ at: Math.floor(Date.now() / 1000) }));
  const timestamp = Math.floor(Date.now() / 1000);
  const good = await signed('g4-a', body, timestamp);
  const post = (path, headers, payload = body) => onRequest({ env, request: new Request('https://blochl1.com' + path, {
    method: 'POST', body: payload, headers }) });
  const headers = { 'content-type': 'application/json', 'content-length': String(body.length),
    'x-bloch-telemetry-key': good.key, 'x-bloch-telemetry-timestamp': good.timestamp,
    'x-bloch-telemetry-signature': good.signature };

  const unsigned = await post('/api/v1/telemetry/ingest', { 'content-length': String(body.length) });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.headers.get('cache-control'), 'no-store');
  assert.equal(unsigned.headers.get('access-control-allow-origin'), null);
  const unsized = await onRequest({ env, request: { method: 'POST', url: 'https://blochl1.com/api/v1/telemetry/ingest',
    headers: new Headers(), text: async () => { throw new Error('the body must not be read'); } } });
  assert.equal(unsized.status, 411);
  const oversized = await onRequest({ env, request: { method: 'POST', url: 'https://blochl1.com/api/v1/telemetry/ingest',
    headers: new Headers({ 'content-length': String(TELEMETRY_LIMITS.maxBodyBytes + 1) }),
    text: async () => { throw new Error('the body must not be read'); } } });
  assert.equal(oversized.status, 413);
  assert.deepEqual(storedHosts(env), []);

  const accepted = await post('/api/v1/telemetry/ingest', headers);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { ok: true });
  assert.deepEqual(storedHosts(env), ['g4-a']);

  // Every other POST is still refused as read-only, signed or not.
  for (const path of ['/api/v1/observability', '/api/v1/telemetry', '/api/v1/telemetry/ingest/', '/api/v1/blocks']) {
    const refused = await post(path, headers);
    assert.equal(refused.status, 405);
    assert.equal((await refused.json()).error.reason, 'read_only');
  }
});
