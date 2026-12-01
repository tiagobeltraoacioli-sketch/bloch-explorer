// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bloch Telemetry: the explorer's own fleet telemetry path.
//
// A small agent on each monitored host (deploy/telemetry/) reads the loopback
// metrics of the Bloch nodes running there and the host's own counters, and
// posts one signed report every few seconds. This module is everything on the
// receiving side: it authenticates the report, validates it into a fixed
// shape, keeps the latest report of each host in the explorer's own database,
// and computes the public aggregates from those reports.
//
// Nothing here talks to a third-party monitoring service, and there is no
// query language: every aggregate is a fixed function below. A report carries
// numbers only. Node names, ports, addresses and mount points never leave the
// host, so they cannot reach the browser from here.

export const TELEMETRY_LIMITS = Object.freeze({
  /** Largest accepted report body, in UTF-8 bytes. */
  maxBodyBytes: 48 * 1024,
  /** Nodes one host may report. */
  maxNodesPerHost: 256,
  /** Hosts the allowlist may name. */
  maxHosts: 64,
  /** Accepted distance between the edge clock and a report's clock. */
  clockWindowSeconds: 120,
  /** A host whose last report is older than this is not part of the reading. */
  reportMaxAgeMs: 150_000,
  /** A peer count is current only while its node heartbeat is this recent. */
  peerMaxSampleAgeSeconds: 90,
  /** History points are rewritten at most this often. */
  pointWriteIntervalMs: 50_000,
});

const PEER_HISTORY_WINDOWS = Object.freeze({
  '6h': { stepSeconds: 300, steps: 72 },
  '24h': { stepSeconds: 900, steps: 96 },
  '7d': { stepSeconds: 3600, steps: 168 },
});
// How long each resolution is kept: its window plus a margin.
const POINT_RETENTION_SECONDS = Object.freeze({ 300: 7 * 3600, 900: 25 * 3600, 3600: 8 * 86400 });
const HOST_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SIGNATURE = /^v1=([0-9a-f]{64})$/;
const HOST_KEY_CONTEXT = 'bloch-telemetry/v1/host/';
const READ_MEMO_MS = 4_000;
const HISTORY_MEMO_MS = 30_000;

const encoder = new TextEncoder();

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

function unhex(text) {
  const bytes = new Uint8Array(text.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = parseInt(text.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

async function hmacKey(secretBytes, usages) {
  return crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

/**
 * The key of one host, derived from the master secret. The edge stores only
 * the master; a host stores only its own key. Adding a host is one derivation
 * and one allowlist entry, and a host key reveals nothing about another's.
 */
export async function deriveHostKey(master, hostId) {
  const key = await hmacKey(encoder.encode(master), ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(HOST_KEY_CONTEXT + hostId)));
}

function signedMessage(timestamp, body) {
  return encoder.encode(`v1.${timestamp}.${body}`);
}

/** The signature an agent sends. Exported so tests exercise the real scheme. */
export async function signReport(hostKeyHex, timestamp, body) {
  const key = await hmacKey(unhex(hostKeyHex), ['sign']);
  return 'v1=' + hex(await crypto.subtle.sign('HMAC', key, signedMessage(timestamp, body)));
}

function telemetryConfig(env) {
  const db = env?.TELEMETRY_DB && typeof env.TELEMETRY_DB.prepare === 'function' ? env.TELEMETRY_DB : null;
  const raw = typeof env?.TELEMETRY_HOSTS === 'string' ? env.TELEMETRY_HOSTS : '';
  const hosts = [...new Set(raw.split(/[\s,]+/).filter(id => HOST_ID.test(id)))].slice(0, TELEMETRY_LIMITS.maxHosts);
  const master = typeof env?.TELEMETRY_INGEST_MASTER === 'string' && env.TELEMETRY_INGEST_MASTER.length >= 32
    ? env.TELEMETRY_INGEST_MASTER : null;
  return { db, hosts, master };
}

// ── Report validation ───────────────────────────────────────────────────────

function count(value, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined;
}

function optionalCount(value, max) {
  return value === null || value === undefined ? null : count(value, max);
}

function optionalRate(value, max) {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
}

const NODE_COUNTS = Object.freeze([
  ['finalized_epoch', Number.MAX_SAFE_INTEGER], ['behind_by_slots', Number.MAX_SAFE_INTEGER],
  ['heartbeat_unix', 32_503_680_000], ['peer_count', 1_000_000], ['peer_count_p2p', 1_000_000],
  ['peer_count_devnet', 1_000_000], ['mempool_size', 100_000_000], ['rejected_1h', 100_000_000],
]);

/**
 * Turn an untrusted report into the fixed shape the store keeps, or name the
 * first reason it is refused. Unknown fields are dropped, never stored.
 */
export function validateReport(input) {
  const refuse = reason => ({ ok: false, reason });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return refuse('report_not_an_object');
  if (input.v !== 1) return refuse('unsupported_report_version');
  const at = count(input.at, 32_503_680_000);
  if (at === undefined || at === 0) return refuse('invalid_report_time');
  const targets = input.targets;
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) return refuse('invalid_targets');
  const total = count(targets.total, TELEMETRY_LIMITS.maxNodesPerHost);
  const up = count(targets.up, TELEMETRY_LIMITS.maxNodesPerHost);
  if (total === undefined || up === undefined || up > total) return refuse('invalid_targets');
  if (!Array.isArray(input.nodes) || input.nodes.length > TELEMETRY_LIMITS.maxNodesPerHost ||
      input.nodes.length > up) return refuse('invalid_nodes');
  const nodes = [];
  for (const item of input.nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return refuse('invalid_node');
    const headSlot = count(item.head_slot);
    if (headSlot === undefined) return refuse('invalid_node_head_slot');
    const node = { head_slot: headSlot };
    for (const [name, max] of NODE_COUNTS) {
      const value = optionalCount(item[name], max);
      if (value === undefined) return refuse(`invalid_node_${name}`);
      node[name] = value;
    }
    const pace = optionalRate(item.blocks_per_minute, 100_000);
    if (pace === undefined) return refuse('invalid_node_blocks_per_minute');
    node.blocks_per_minute = pace;
    nodes.push(node);
  }
  let sys = null;
  if (input.sys !== null && input.sys !== undefined) {
    const source = input.sys;
    if (typeof source !== 'object' || Array.isArray(source)) return refuse('invalid_sys');
    const cpu = optionalRate(source.cpu_busy_cores, 65_536);
    const memTotal = count(source.mem_total_bytes);
    const memAvailable = count(source.mem_available_bytes);
    const rootAvail = count(source.root_avail_bytes);
    const rootSize = count(source.root_size_bytes);
    if (cpu === undefined || memTotal === undefined || memTotal === 0 || memAvailable === undefined ||
        memAvailable > memTotal || rootAvail === undefined || rootSize === undefined || rootSize === 0 ||
        rootAvail > rootSize) return refuse('invalid_sys');
    sys = { cpu_busy_cores: cpu, mem_total_bytes: memTotal, mem_available_bytes: memAvailable,
      root_avail_bytes: rootAvail, root_size_bytes: rootSize };
  }
  return { ok: true, report: { v: 1, at, targets: { total, up }, nodes, sys } };
}

// ── Aggregation ─────────────────────────────────────────────────────────────

function median(sorted) {
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * The nodes whose peer count may be shown as current. The node writes its
 * heartbeat and its peer count in the same pass, so the heartbeat VALUE dates
 * the observation; the time a report arrived does not.
 */
function freshPeerNodes(nodes, nowSeconds) {
  return nodes.filter(node => node.peer_count !== null && node.head_slot > 0 && node.heartbeat_unix !== null &&
    node.heartbeat_unix <= nowSeconds + 5 &&
    nowSeconds - node.heartbeat_unix <= TELEMETRY_LIMITS.peerMaxSampleAgeSeconds);
}

function peerReading(nodes, nowMs) {
  const fresh = freshPeerNodes(nodes, nowMs / 1000);
  if (!fresh.length) return null;
  const counts = fresh.map(node => node.peer_count).sort((a, b) => a - b);
  const connections = counts.reduce((sum, value) => sum + value, 0);
  // Older node builds may export the total without the transport gauges. A
  // breakdown is shown only when both gauges cover every node in the total
  // and add up to it exactly.
  const withTransports = fresh.filter(node => node.peer_count_p2p !== null && node.peer_count_devnet !== null);
  const p2p = withTransports.reduce((sum, node) => sum + node.peer_count_p2p, 0);
  const devnet = withTransports.reduce((sum, node) => sum + node.peer_count_devnet, 0);
  const transportComplete = withTransports.length === fresh.length && p2p + devnet === connections;
  const bins = new Map();
  for (const value of counts) bins.set(value, (bins.get(value) ?? 0) + 1);
  return {
    connections,
    reportingNodes: fresh.length,
    isolatedNodes: counts.filter(value => value === 0).length,
    sampledAtMs: Math.min(...fresh.map(node => node.heartbeat_unix)) * 1000,
    min: counts[0], median: median(counts), max: counts[counts.length - 1],
    p2p: transportComplete ? p2p : null, devnet: transportComplete ? devnet : null,
    bins: [...bins].map(([connectionsPerNode, reportingNodes]) =>
      ({ connections_per_node: connectionsPerNode, reporting_nodes: reportingNodes })),
  };
}

function maxOf(values) {
  return values.length ? Math.max(...values) : null;
}

function minOf(values) {
  return values.length ? Math.min(...values) : null;
}

function sumOf(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}

/**
 * Every public aggregate, from the latest report of each allowlisted host.
 * `rows` are { host, received_at, report } with `report` already validated.
 * A measured zero stays zero; a quantity nobody reported is null.
 */
export function fleetAggregate(rows, nowMs, expectedHosts) {
  const expected = new Set(expectedHosts);
  const known = rows.filter(row => expected.has(row.host));
  const current = known.filter(row => row.received_at <= nowMs + 5_000 &&
    nowMs - row.received_at <= TELEMETRY_LIMITS.reportMaxAgeMs);
  const currentHosts = new Set(current.map(row => row.host));
  const nodes = current.flatMap(row => row.report.nodes);
  const active = nodes.filter(node => node.head_slot > 0);
  const peers = peerReading(nodes, nowMs);

  // The agent on a host is itself one collection target. A host that has gone
  // quiet keeps its last known targets in the total, all of them unhealthy; a
  // host that has never reported contributes its agent alone.
  let targetsTotal = 0, targetsHealthy = 0;
  for (const host of expected) {
    const row = known.find(item => item.host === host);
    targetsTotal += 1 + (row ? row.report.targets.total : 0);
    if (row && currentHosts.has(host)) targetsHealthy += 1 + row.report.targets.up;
  }

  const paced = active.filter(node => node.blocks_per_minute !== null && node.behind_by_slots !== null &&
    node.behind_by_slots <= 2).map(node => node.blocks_per_minute);
  const lags = nodes.map(node => node.behind_by_slots).filter(value => value !== null);
  const finalized = nodes.map(node => node.finalized_epoch).filter(value => value !== null);
  const pools = nodes.map(node => node.mempool_size).filter(value => value !== null);
  const activePools = active.map(node => node.mempool_size).filter(value => value !== null);
  const rejected = nodes.map(node => node.rejected_1h).filter(value => value !== null);
  const heartbeats = nodes.map(node => node.heartbeat_unix).filter(value => value !== null && value > 0);
  const systems = current.map(row => row.report.sys).filter(Boolean);
  const cpu = systems.map(sys => sys.cpu_busy_cores).filter(value => value !== null);

  const state = current.length === 0 ? 'awaiting_telemetry' : current.length < expected.size ? 'partial' : 'live';
  return {
    state,
    hostsExpected: expected.size,
    hostsReporting: current.length,
    peers,
    data: {
      provider: 'Bloch Telemetry',
      state,
      sampled_at: nowMs,
      coverage: { collection: current.length > 0, bloch: nodes.length > 0, host: systems.length > 0 },
      collection: {
        hosts_expected: expected.size,
        hosts_reporting: current.length,
        targets_total: expected.size ? targetsTotal : null,
        targets_healthy: expected.size ? targetsHealthy : null,
        targets_unhealthy: expected.size ? targetsTotal - targetsHealthy : null,
      },
      bloch: {
        nodes: active.length ? active.length : null,
        head_slot: maxOf(nodes.map(node => node.head_slot)),
        finalized_epoch: maxOf(finalized),
        worst_lag_slots: maxOf(lags),
        peers: peers ? peers.connections : null,
        peer_reporting_nodes: peers ? peers.reportingNodes : null,
        peer_isolated_nodes: peers ? peers.isolatedNodes : null,
        peer_sampled_at: peers ? peers.sampledAtMs : null,
        peer_min_per_node: peers ? peers.min : null,
        peer_median_per_node: peers ? peers.median : null,
        peer_max_per_node: peers ? peers.max : null,
        peer_p2p_connections: peers ? peers.p2p : null,
        peer_devnet_connections: peers ? peers.devnet : null,
        mempool_transactions: sumOf(pools),
        mempool_sampled_nodes: activePools.length ? activePools.length : null,
        mempool_min_transactions: minOf(activePools),
        mempool_max_transactions: maxOf(activePools),
        // Every node applies the same canonical blocks, so adding the rates
        // would multiply chain throughput by the number of reporters. Take
        // one synchronized node's rate instead.
        blocks_per_minute: maxOf(paced),
        rejected_blocks_1h: sumOf(rejected),
        heartbeat_age_seconds: heartbeats.length ? Math.max(0, nowMs / 1000 - Math.min(...heartbeats)) : null,
      },
      host: {
        nodes: systems.length ? systems.length : null,
        cpu_busy_cores: sumOf(cpu),
        memory_used_bytes: sumOf(systems.map(sys => sys.mem_total_bytes - sys.mem_available_bytes)),
        memory_total_bytes: sumOf(systems.map(sys => sys.mem_total_bytes)),
        root_disk_free_bytes: sumOf(systems.map(sys => sys.root_avail_bytes)),
        root_disk_min_free_percent: minOf(systems.map(sys => 100 * sys.root_avail_bytes / sys.root_size_bytes)),
      },
    },
  };
}

// ── Store ───────────────────────────────────────────────────────────────────

const SQL = Object.freeze({
  // A report replaces the stored one only if the host's own clock moved
  // forward, so a captured request cannot be replayed over a newer reading.
  upsertHost:
    'INSERT INTO telemetry_hosts (host, sampled_at, received_at, report) VALUES (?1, ?2, ?3, ?4) ' +
    'ON CONFLICT(host) DO UPDATE SET sampled_at = excluded.sampled_at, received_at = excluded.received_at, ' +
    'report = excluded.report WHERE excluded.sampled_at > telemetry_hosts.sampled_at',
  readHosts: 'SELECT host, sampled_at, received_at, report FROM telemetry_hosts',
  readPointStamp: 'SELECT written_at FROM telemetry_peer_points WHERE res = 300 AND at = ?1',
  upsertPoint:
    'INSERT INTO telemetry_peer_points (res, at, connections, reporting_nodes, written_at) VALUES (?1, ?2, ?3, ?4, ?5) ' +
    'ON CONFLICT(res, at) DO UPDATE SET connections = excluded.connections, ' +
    'reporting_nodes = excluded.reporting_nodes, written_at = excluded.written_at',
  prunePoints:
    'DELETE FROM telemetry_peer_points WHERE (res = 300 AND at < ?1) OR (res = 900 AND at < ?2) OR (res = 3600 AND at < ?3)',
  readPoints:
    'SELECT at, connections, reporting_nodes FROM telemetry_peer_points WHERE res = ?1 AND at >= ?2 AND at <= ?3',
});

function parseRows(results) {
  const rows = [];
  for (const row of results ?? []) {
    try {
      const checked = validateReport(JSON.parse(row.report));
      if (checked.ok && HOST_ID.test(row.host) && Number.isSafeInteger(row.received_at)) {
        rows.push({ host: row.host, received_at: row.received_at, report: checked.report });
      }
    } catch { /* an unreadable row is absent, not fatal */ }
  }
  return rows;
}

async function readFleet(config, nowMs) {
  const { results } = await config.db.prepare(SQL.readHosts).all();
  return fleetAggregate(parseRows(results), nowMs, config.hosts);
}

// One isolate answers many readers from one database read. Keyed by the
// binding so two databases (or two tests) never share a reading.
const memo = new WeakMap();

async function memoized(db, key, ttlMs, nowMs, produce) {
  let entries = memo.get(db);
  if (!entries) memo.set(db, entries = new Map());
  const hit = entries.get(key);
  if (hit && nowMs >= hit.at && nowMs - hit.at < ttlMs) return hit.value;
  const value = await produce();
  entries.set(key, { at: nowMs, value });
  return value;
}

// ── Ingest ──────────────────────────────────────────────────────────────────

function refusal(status, reason) {
  return { status, body: { ok: false, error: { reason } } };
}

/**
 * POST /api/v1/telemetry/ingest. `input` is { key, timestamp, signature, body }
 * exactly as received: three header values and the raw body text. An
 * unauthenticated caller gets the same answer whatever was wrong, and nothing
 * is parsed or stored before the signature has been checked.
 */
export async function handleTelemetryIngest(input, env, runtime = {}) {
  const nowMs = (runtime.now ?? Date.now)();
  const config = telemetryConfig(env);
  if (!config.db || !config.master || !config.hosts.length) return refusal(503, 'telemetry_ingest_unconfigured');
  const body = typeof input?.body === 'string' ? input.body : '';
  if (encoder.encode(body).length > TELEMETRY_LIMITS.maxBodyBytes) return refusal(413, 'report_too_large');

  const host = typeof input?.key === 'string' ? input.key : '';
  const timestamp = typeof input?.timestamp === 'string' && /^[1-9]\d{9,10}$/.test(input.timestamp) ? input.timestamp : '';
  const signature = SIGNATURE.exec(typeof input?.signature === 'string' ? input.signature : '');
  if (!HOST_ID.test(host) || !config.hosts.includes(host) || !timestamp || !signature || !body) {
    return refusal(401, 'unauthorized');
  }
  const hostKey = await hmacKey(unhex(await deriveHostKey(config.master, host)), ['verify']);
  const authentic = await crypto.subtle.verify('HMAC', hostKey, unhex(signature[1]), signedMessage(timestamp, body));
  if (!authentic) return refusal(401, 'unauthorized');

  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > TELEMETRY_LIMITS.clockWindowSeconds) {
    return refusal(409, 'timestamp_out_of_window');
  }
  let parsed;
  try { parsed = JSON.parse(body); } catch { return refusal(400, 'report_not_json'); }
  const checked = validateReport(parsed);
  if (!checked.ok) return refusal(400, checked.reason);
  if (Math.abs(nowSeconds - checked.report.at) > TELEMETRY_LIMITS.clockWindowSeconds) {
    return refusal(409, 'report_time_out_of_window');
  }

  const pointAt = (Math.floor(nowSeconds / 300) + 1) * 300;
  try {
    const [stored, hosts, stamp] = await config.db.batch([
      config.db.prepare(SQL.upsertHost).bind(host, checked.report.at, nowMs, JSON.stringify(checked.report)),
      config.db.prepare(SQL.readHosts),
      config.db.prepare(SQL.readPointStamp).bind(pointAt),
    ]);
    if (!stored?.meta?.changes) return refusal(409, 'stale_report');

    // The history keeps the fleet's connection total as it stood when each
    // five-minute window closed. Windows that close on a quarter hour or on
    // the hour also feed the coarser series, so a long chart never needs to
    // read the fine one.
    const lastWrite = stamp?.results?.[0]?.written_at;
    if (!Number.isSafeInteger(lastWrite) || nowMs - lastWrite >= TELEMETRY_LIMITS.pointWriteIntervalMs) {
      const peers = fleetAggregate(parseRows(hosts?.results), nowMs, config.hosts).peers;
      if (peers) {
        const writes = [300, 900, 3600].filter(res => pointAt % res === 0).map(res =>
          config.db.prepare(SQL.upsertPoint).bind(res, pointAt, peers.connections, peers.reportingNodes, nowMs));
        writes.push(config.db.prepare(SQL.prunePoints).bind(
          nowSeconds - POINT_RETENTION_SECONDS[300], nowSeconds - POINT_RETENTION_SECONDS[900],
          nowSeconds - POINT_RETENTION_SECONDS[3600]));
        await config.db.batch(writes);
      }
    }
  } catch {
    return refusal(503, 'telemetry_store_unavailable');
  }
  memo.delete(config.db);
  return { status: 202, body: { ok: true } };
}

// ── Public reads ────────────────────────────────────────────────────────────

function unconfigured(sampledAt) {
  return { status: 200, body: { data: null, state: 'unconfigured', sampled_at: sampledAt,
    error: { reason: 'telemetry_not_configured' } } };
}

/**
 * GET /api/v1/observability. Returns the same { status, body } envelope as
 * edge/api.js so the Pages adapter applies one response policy to chain and
 * infrastructure reads.
 */
export async function handleObservability(env, runtime = {}) {
  const sampledAt = (runtime.now ?? Date.now)();
  const config = telemetryConfig(env);
  if (!config.db || !config.hosts.length) return unconfigured(sampledAt);
  try {
    const fleet = await memoized(config.db, 'fleet', READ_MEMO_MS, sampledAt, () => readFleet(config, sampledAt));
    return {
      status: 200,
      body: {
        data: fleet.data,
        state: fleet.state,
        sampled_at: fleet.data.sampled_at,
        partial: fleet.state === 'partial',
        reports: { received: fleet.hostsReporting, expected: fleet.hostsExpected },
        error: fleet.state === 'partial' ? { reason: 'telemetry_partial_read' } : null,
      },
    };
  } catch {
    return { status: 503, body: { data: null, state: 'unavailable', sampled_at: sampledAt,
      error: { reason: 'telemetry_store_unavailable' } } };
  }
}

/** Exact frequency of reported connection counts, without node identity. */
export async function handlePeerDistribution(env, runtime = {}) {
  const sampledAt = (runtime.now ?? Date.now)();
  const config = telemetryConfig(env);
  if (!config.db || !config.hosts.length) return { status: 200, body: { data: null, state: 'unconfigured', sampled_at: sampledAt } };
  try {
    const fleet = await memoized(config.db, 'fleet', READ_MEMO_MS, sampledAt, () => readFleet(config, sampledAt));
    const peers = fleet.peers;
    // The memoized reading may be a few seconds old; date it against this request.
    if (!peers || sampledAt - peers.sampledAtMs > TELEMETRY_LIMITS.peerMaxSampleAgeSeconds * 1000) {
      return { status: 200, body: { data: null, state: 'awaiting_telemetry', sampled_at: sampledAt } };
    }
    return { status: 200, body: { data: { bins: peers.bins, reporting_nodes: peers.reportingNodes,
      peer_sampled_at: peers.sampledAtMs }, state: 'live', sampled_at: sampledAt } };
  } catch {
    return { status: 503, body: { data: null, state: 'unavailable', sampled_at: sampledAt,
      error: { reason: 'telemetry_distribution_unavailable' } } };
  }
}

/** A fixed, bounded public history. Missing windows stay missing. */
export async function handlePeerHistory(env, runtime = {}) {
  const sampledAt = (runtime.now ?? Date.now)();
  const period = runtime.period ?? '6h';
  const window = Object.hasOwn(PEER_HISTORY_WINDOWS, period) ? PEER_HISTORY_WINDOWS[period] : null;
  if (!window) return { status: 400, body: { data: null, state: 'invalid_request', sampled_at: sampledAt,
    error: { reason: 'unsupported_peer_history_period', allowed: Object.keys(PEER_HISTORY_WINDOWS) } } };
  const config = telemetryConfig(env);
  if (!config.db || !config.hosts.length) return { status: 200, body: { data: null, state: 'unconfigured', sampled_at: sampledAt } };
  const { stepSeconds, steps } = window;
  const end = Math.floor(sampledAt / (stepSeconds * 1000)) * stepSeconds;
  const start = end - steps * stepSeconds;
  try {
    const samples = await memoized(config.db, `history:${period}:${end}`, HISTORY_MEMO_MS, sampledAt, async () => {
      const { results } = await config.db.prepare(SQL.readPoints).bind(stepSeconds, start, end).all();
      const map = new Map();
      for (const row of results ?? []) {
        if (Number.isSafeInteger(row.at) && (row.at - start) % stepSeconds === 0 &&
            Number.isSafeInteger(row.connections) && row.connections >= 0 &&
            Number.isSafeInteger(row.reporting_nodes) && row.reporting_nodes > 0) {
          map.set(row.at, { connections: row.connections, reporting_nodes: row.reporting_nodes });
        }
      }
      return map;
    });
    const points = Array.from({ length: steps + 1 }, (_, index) => {
      const seconds = start + index * stepSeconds;
      const sample = samples.get(seconds);
      return { at: seconds * 1000, connections: sample ? sample.connections : null,
        reporting_nodes: sample ? sample.reporting_nodes : null };
    });
    const validPoints = points.filter(point => point.connections !== null).length;
    return { status: 200, body: { data: { period, points, step_seconds: stepSeconds,
      start_at: start * 1000, end_at: end * 1000, valid_points: validPoints },
      state: validPoints ? 'live' : 'awaiting_telemetry', sampled_at: sampledAt } };
  } catch {
    return { status: 503, body: { data: null, state: 'unavailable', sampled_at: sampledAt,
      error: { reason: 'telemetry_history_unavailable' } } };
  }
}
