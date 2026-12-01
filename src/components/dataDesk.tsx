// SPDX-License-Identifier: AGPL-3.0-or-later
import { fmtInt, timeAgo } from "../lib/format";
import { TELEMETRY_LAYERS, freshPeerReading, type ObservabilitySummary } from "../lib/fleetTelemetry";
import { Link } from "../lib/router";

function count(value: number | null | undefined): string {
  return value == null ? "—" : fmtInt(Math.round(value));
}

function percent(value: number | null | undefined): string {
  return value == null ? "—" : `${Math.round(value)}%`;
}

export function DataDesk({ summary }: { summary: ObservabilitySummary | null }) {
  const sampled = summary?.sampledAt;
  // A connection count is shown only while its oldest node heartbeat is current.
  const peers = sampled == null ? null : freshPeerReading(summary, sampled);
  return <section className="data-desk" aria-labelledby="data-desk-title">
    <div className="data-desk-heading">
      <div>
        <span className="eyebrow">BLOCH INC. / NETWORK INTELLIGENCE</span>
        <h2 id="data-desk-title">The operating picture.</h2>
        <p>The fleet's own measurements alongside the chain's state. Each number links to its source and scope.</p>
      </div>
      <Link to="/observability" className="data-desk-link">Explore all telemetry <span aria-hidden="true">↗</span></Link>
    </div>
    <div className="data-desk-grid">
      <Link to="/observability" className="data-desk-card">
        <span className="data-desk-index">01 / COLLECTION</span>
        <strong>{count(summary?.targetsHealthy)}<small> / {count(summary?.targetsTotal)}</small></strong>
        <span className="data-desk-label">healthy collection targets</span>
        <span className="data-desk-detail">{count(summary?.hostsReporting)} of {count(summary?.hostsExpected)} host agents reporting · node metrics endpoints answering in the latest reports</span>
      </Link>
      <Link to="/observability" className="data-desk-card">
        <span className="data-desk-index">02 / PROTOCOL</span>
        <strong>{count(summary?.blochNodes)}</strong>
        <span className="data-desk-label">Bloch nodes observed</span>
        <span className="data-desk-detail">{summary?.blocksPerMinute == null ? "—" : summary.blocksPerMinute.toFixed(1)} blocks/min · worst head lag {count(summary?.worstLagSlots)} {summary?.worstLagSlots === 1 ? "slot" : "slots"} · {count(summary?.rejectedBlocks1h)} rejected blocks in 1h</span>
      </Link>
      <Link to="/observability" className="data-desk-card">
        <span className="data-desk-index">03 / HOSTS</span>
        <strong>{count(summary?.hostNodes)}</strong>
        <span className="data-desk-label">hosts sending metrics</span>
        <span className="data-desk-detail">{summary?.hostMemoryUsedBytes != null && summary.hostMemoryTotalBytes ? percent(summary.hostMemoryUsedBytes / summary.hostMemoryTotalBytes * 100) : "—"} memory used · lowest root disk free {percent(summary?.rootDiskMinFreePercent)}</span>
      </Link>
      <Link to="/observability" className="data-desk-card">
        <span className="data-desk-index">04 / CONNECTIONS</span>
        <strong>{count(peers?.connections)}</strong>
        <span className="data-desk-label">peer connections reported</span>
        <span className="data-desk-detail">{count(peers?.reportingNodes)} reporting nodes · median {peers?.medianPerNode == null ? "—" : peers.medianPerNode.toFixed(1)} per node · {count(peers?.isolatedNodes)} with no connection</span>
      </Link>
    </div>
    <div className="data-desk-foot">
      <span>Source: Bloch Telemetry · monitored endpoints only</span>
      <span>{sampled == null ? "Waiting for the first sample" : `Sampled ${timeAgo(sampled / 1000)}`} · {summary ? `${summary.layers}/${TELEMETRY_LAYERS} telemetry layers` : "telemetry pending"}</span>
    </div>
  </section>;
}
