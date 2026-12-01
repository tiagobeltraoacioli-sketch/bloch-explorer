// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The browser's read model of the telemetry routes (src/lib/fleetTelemetry.ts),
// checked against what the edge actually serves (edge/telemetry.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveHostKey, handleObservability, handlePeerDistribution, handlePeerHistory, handleTelemetryIngest, signReport } from '../telemetry.js';
import { TELEMETRY_LAYERS, appendPeerHistory, freshPeerReading, peerDistribution, peerDistributionCsv, peerDistributionInsights, peerHistoryCsv, peerRangeHistory, peerRangeQuality, peerSampleFresh, observabilityPromotion, observabilitySummary } from '../../src/lib/fleetTelemetry.ts';
import { memoryD1 } from './d1-memory.mjs';

const MASTER = 'client-test-master-0123456789abcdef-0123456789abcdef';
const NOW = 1720000000000;
const NOW_S = NOW / 1000;

function environment(hosts = 'g4-a') {
  return { TELEMETRY_DB: memoryD1(), TELEMETRY_HOSTS: hosts, TELEMETRY_INGEST_MASTER: MASTER };
}

async function send(env, host, nodes, now = NOW, sys = { cpu_busy_cores: 1, mem_total_bytes: 100, mem_available_bytes: 50, root_avail_bytes: 90, root_size_bytes: 100 }) {
  const at = Math.floor(now / 1000);
  const body = JSON.stringify({ v: 1, at, targets: { total: nodes.length, up: nodes.length }, sys,
    nodes: nodes.map(([peers, heartbeatAge = 1]) => ({ head_slot: 70001, finalized_epoch: 2187, behind_by_slots: 0,
      heartbeat_unix: at - heartbeatAge, peer_count: peers, peer_count_p2p: 0, peer_count_devnet: peers,
      mempool_size: 0, blocks_per_minute: 2, rejected_1h: 0 })) });
  const out = await handleTelemetryIngest({ key: host, timestamp: String(at), body,
    signature: await signReport(await deriveHostKey(MASTER, host), String(at), body) }, env, { now: () => now });
  assert.equal(out.status, 202);
}

test('homepage promotion requires real telemetry, not configuration or connectivity', () => {
  for (const value of [
    null,
    { data: null, state: 'unconfigured' },
    { data: { state: 'awaiting_telemetry', coverage: { collection: false, bloch: false, host: false } } },
    { data: { state: 'live', coverage: { collection: false, bloch: false, host: false } } },
  ]) assert.equal(observabilityPromotion(value), null);
  assert.deepEqual(observabilityPromotion({ data: { state: 'live', coverage: { collection: true, bloch: false, host: true } } }), { layers: 2, state: 'live' });
  assert.deepEqual(observabilityPromotion({ data: { state: 'partial', coverage: { collection: true } } }), { layers: 1, state: 'partial' });
  // A reading can never claim more layers than exist.
  assert.equal(TELEMETRY_LAYERS, 3);
  assert.deepEqual(observabilityPromotion({ data: { state: 'live', coverage: { collection: true, bloch: true, host: true, extra: true } } }), { layers: 3, state: 'live' });
});

test('the edge reading promotes itself only once a host has reported', async () => {
  const env = environment();
  assert.equal(observabilityPromotion((await handleObservability(env, { now: () => NOW })).body), null);
  await send(env, 'g4-a', [[104], [108]]);
  const body = (await handleObservability(env, { now: () => NOW })).body;
  assert.deepEqual(observabilityPromotion(body), { layers: 3, state: 'live' });
  const summary = observabilitySummary(body);
  assert.equal(summary.layers, 3);
  assert.equal(summary.hostsReporting, 1);
  assert.equal(summary.hostsExpected, 1);
  assert.equal(summary.targetsHealthy, 3);
  assert.equal(summary.targetsTotal, 3);
  assert.equal(summary.blochNodes, 2);
  assert.equal(summary.peerConnections, 212);
  assert.equal(summary.peerMedianPerNode, 106);
  assert.equal(summary.hostNodes, 1);
  assert.deepEqual(freshPeerReading(summary, NOW), { connections: 212, reportingNodes: 2, isolatedNodes: 0,
    p2pConnections: 0, devnetConnections: 212, minPerNode: 104, medianPerNode: 106, maxPerNode: 108,
    sampledAt: (NOW_S - 1) * 1000 });
});

test('homepage summary preserves measured zeros and rejects invalid metrics', () => {
  const summary = observabilitySummary({ data: {
    state: 'live', sampled_at: 1720000000000,
    coverage: { collection: true, bloch: true, host: true },
    collection: { hosts_reporting: 7, hosts_expected: 7, targets_healthy: 56, targets_total: 56 },
    bloch: { nodes: 44, peers: 0, peer_reporting_nodes: 44, peer_isolated_nodes: 44,
      peer_sampled_at: 1720000000000,
      peer_p2p_connections: 0, peer_devnet_connections: 0,
      peer_min_per_node: 0, peer_median_per_node: 0, peer_max_per_node: 0,
      worst_lag_slots: 0, blocks_per_minute: 2, rejected_blocks_1h: 0 },
    host: { nodes: 7, memory_used_bytes: 50, memory_total_bytes: 100, root_disk_min_free_percent: 90 },
  } });
  assert.deepEqual(summary, {
    layers: 3, state: 'live', sampledAt: 1720000000000,
    hostsReporting: 7, hostsExpected: 7,
    targetsHealthy: 56, targetsTotal: 56, blochNodes: 44, peerConnections: 0, peerReportingNodes: 44,
    peerIsolatedNodes: 44,
    peerSampledAt: 1720000000000,
    peerP2pConnections: 0, peerDevnetConnections: 0,
    peerMinPerNode: 0, peerMedianPerNode: 0, peerMaxPerNode: 0,
    worstLagSlots: 0, blocksPerMinute: 2, rejectedBlocks1h: 0,
    hostNodes: 7, hostMemoryUsedBytes: 50, hostMemoryTotalBytes: 100,
    rootDiskMinFreePercent: 90,
  });
  assert.deepEqual(freshPeerReading(summary, 1720000089999), {
    connections: 0, reportingNodes: 44, isolatedNodes: 44,
    p2pConnections: 0, devnetConnections: 0,
    minPerNode: 0, medianPerNode: 0, maxPerNode: 0,
    sampledAt: 1720000000000,
  });
  assert.equal(freshPeerReading(summary, 1720000090001), null);
  assert.equal(peerSampleFresh(1720000000000, 1720000090001), false);
  assert.equal(freshPeerReading({ ...summary, peerSampledAt: null }, 1720000000000), null);
  assert.equal(observabilitySummary({ data: { state: 'awaiting_telemetry', coverage: { collection: false } } }), null);
  // Negative, fractional-count and non-numeric values never become a reading.
  const broken = observabilitySummary({ data: { state: 'live', coverage: { collection: true },
    collection: { hosts_reporting: -1, hosts_expected: 'seven', targets_healthy: NaN },
    bloch: { peers: 10.5, peer_reporting_nodes: -2 } } });
  assert.equal(broken.hostsReporting, null);
  assert.equal(broken.hostsExpected, null);
  assert.equal(broken.targetsHealthy, null);
  assert.equal(broken.peerConnections, null);
  assert.equal(broken.peerReportingNodes, null);
});

test('peer session history rejects repeats and separates coverage changes or sampling gaps', () => {
  const first = { at: 1720000000000, connections: 5500, reportingNodes: 44 };
  assert.deepEqual(appendPeerHistory([], first), [first]);
  assert.deepEqual(appendPeerHistory([first], first), [first]);
  assert.deepEqual(appendPeerHistory([first], { ...first, at: first.at - 1 }), [first]);
  assert.deepEqual(appendPeerHistory([first], { ...first, at: first.at + 30_000, connections: 5505 }),
    [first, { ...first, at: first.at + 30_000, connections: 5505 }]);
  assert.deepEqual(appendPeerHistory([first], { ...first, at: first.at + 30_000, reportingNodes: 43 }),
    [{ ...first, at: first.at + 30_000, reportingNodes: 43 }]);
  assert.deepEqual(appendPeerHistory([first], { ...first, at: first.at + 75_001 }),
    [{ ...first, at: first.at + 75_001 }]);
  assert.deepEqual(appendPeerHistory([first], { ...first, at: first.at + 30_000, connections: -1 }), [first]);
  let history = [first];
  for (let i = 1; i <= 140; i++) history = appendPeerHistory(history,
    { ...first, at: first.at + i * 30_000, connections: 5500 + i });
  assert.equal(history.length, 120);
  assert.equal(history[0].connections, 5521);
});

test('the served history is accepted by the browser for every period, gaps included', async () => {
  const env = environment();
  const base = Math.floor(NOW_S / 3600) * 3600 + 3600;
  await send(env, 'g4-a', [[5300]], (base + 3590) * 1000);       // closes on the hour: feeds all three series
  await send(env, 'g4-a', [[0]], (base + 3890) * 1000);          // a measured zero in the next window
  const now = (base + 4500) * 1000;
  for (const [period, length] of [['6h', 73], ['24h', 97], ['7d', 169]]) {
    const out = await handlePeerHistory(env, { period, now: () => now });
    const points = peerRangeHistory(out.body, period);
    assert.equal(points?.length, length);
    assert.ok(points.some(point => point.connections === 5300 && point.reportingNodes === 1));
    assert.equal(peerRangeHistory(out.body, period === '6h' ? '24h' : '6h'), null);
  }
  const six = peerRangeHistory((await handlePeerHistory(env, { now: () => now })).body);
  assert.deepEqual(six.slice(-3), [
    { at: (base + 3900) * 1000, connections: 0, reportingNodes: 1 },      // zero, not missing
    { at: (base + 4200) * 1000, connections: null, reportingNodes: null }, // missing, not zero
    { at: (base + 4500) * 1000, connections: null, reportingNodes: null },
  ]);
  assert.equal(peerRangeQuality(six).present, 2);
});

test('malformed history is rejected by the browser', () => {
  const start = 1720000000000;
  const points = Array.from({ length: 73 }, (_, index) =>
    ({ at: start + index * 300_000, connections: 5, reporting_nodes: 2 }));
  const good = { data: { period: '6h', start_at: start, end_at: start + 72 * 300_000, step_seconds: 300, points } };
  assert.equal(peerRangeHistory(good)?.length, 73);
  assert.equal(peerRangeHistory(good, '24h'), null);
  assert.equal(peerRangeHistory({ data: { ...good.data, points: points.slice(1) } }), null);
  assert.equal(peerRangeHistory({ data: { ...good.data, points: [{ ...points[0], reporting_nodes: 0 }, ...points.slice(1)] } }), null);
  assert.equal(peerRangeHistory({ data: { ...good.data, points: [{ ...points[0], at: start + 1 }, ...points.slice(1)] } }), null);
  assert.equal(peerRangeHistory({ data: { ...good.data, points: [{ ...points[0], connections: 5, reporting_nodes: null }, ...points.slice(1)] } }), null);
  assert.equal(peerRangeHistory({ data: null, state: 'unconfigured' }), null);
});

test('history quality and CSV distinguish missing buckets from measured zero', () => {
  const start = 1720000000000;
  const points = [
    { at: start, connections: null, reportingNodes: null },
    { at: start + 300_000, connections: 0, reportingNodes: 44 },
    { at: start + 600_000, connections: 10, reportingNodes: 43 },
    { at: start + 900_000, connections: null, reportingNodes: null },
    { at: start + 1_200_000, connections: 12, reportingNodes: 44 },
  ];
  assert.deepEqual(peerRangeQuality(points), {
    total: 5, present: 3, missing: 2,
    firstAvailableAt: start + 300_000, lastAvailableAt: start + 1_200_000,
    minReportingNodes: 43, maxReportingNodes: 44, coverageChanges: 1,
  });
  const csv = peerHistoryCsv(points).trimEnd().split('\n');
  assert.equal(csv[0], 'sampled_at_utc,reported_connections,reporting_nodes');
  assert.equal(csv[1], `${new Date(start).toISOString()},,`);
  assert.equal(csv[2], `${new Date(start + 300_000).toISOString()},0,44`);
  assert.equal(csv.length, 6);
});

test('the served distribution is accepted by the browser and withheld when stale', async () => {
  const env = environment();
  await send(env, 'g4-a', [[127], [4, 30], [127]]);
  const out = await handlePeerDistribution(env, { now: () => NOW });
  assert.deepEqual(peerDistribution(out.body), { sampledAt: (NOW_S - 30) * 1000, reportingNodes: 3,
    bins: [{ connectionsPerNode: 4, reportingNodes: 1 }, { connectionsPerNode: 127, reportingNodes: 2 }] });
  const stale = await handlePeerDistribution(env, { now: () => NOW + 120_000 });
  assert.equal(stale.body.state, 'awaiting_telemetry');
  assert.equal(peerDistribution(stale.body), null);
});

test('distribution insights weight nodes, handle partial top bins, and export source time', () => {
  const distribution = peerDistribution({ data: { peer_sampled_at: 1720000000000, reporting_nodes: 20,
    bins: [
      { connections_per_node: 0, reporting_nodes: 3 },
      { connections_per_node: 2, reporting_nodes: 12 },
      { connections_per_node: 10, reporting_nodes: 5 },
    ] } });
  assert.ok(distribution);
  assert.deepEqual(peerDistributionInsights(distribution), {
    totalConnections: 74, p90Connections: 10, topNodeCount: 2, topConnectionShare: 20 / 74 * 100,
  });
  assert.equal(peerDistributionCsv(distribution), [
    'oldest_sample_at_utc,connections_per_node,reporting_nodes,reported_connections',
    '2024-07-03T09:46:40.000Z,0,3,0',
    '2024-07-03T09:46:40.000Z,2,12,24',
    '2024-07-03T09:46:40.000Z,10,5,50',
    '',
  ].join('\n'));
  assert.equal(peerDistributionInsights({ ...distribution, bins: [{ connectionsPerNode: Number.MAX_SAFE_INTEGER,
    reportingNodes: 20 }] }), null);
  assert.equal(peerDistributionInsights({ ...distribution, bins: [{ connectionsPerNode: 0,
    reportingNodes: 20 }] })?.topConnectionShare, null);
});

test('the browser rejects duplicate, unsorted or inconsistent distribution bins', () => {
  const base = { peer_sampled_at: 1720000000000, reporting_nodes: 3 };
  assert.equal(peerDistribution({ data: { ...base, bins: [{ connections_per_node: 4, reporting_nodes: 1 }] } }), null);
  assert.equal(peerDistribution({ data: { ...base, bins: [
    { connections_per_node: 4, reporting_nodes: 1 }, { connections_per_node: 4, reporting_nodes: 2 }] } }), null);
  assert.equal(peerDistribution({ data: { ...base, bins: [
    { connections_per_node: 9, reporting_nodes: 1 }, { connections_per_node: 4, reporting_nodes: 2 }] } }), null);
  assert.equal(peerDistribution({ data: { ...base, bins: [{ connections_per_node: 4, reporting_nodes: 0 }] } }), null);
  assert.equal(peerDistribution({ data: null, state: 'unconfigured' }), null);
});
