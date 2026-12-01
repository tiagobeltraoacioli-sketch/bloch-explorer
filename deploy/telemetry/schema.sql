-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- Bloch Telemetry store (Cloudflare D1, binding TELEMETRY_DB). See README.md.
-- Apply with:
--   npx wrangler d1 execute bloch-telemetry --remote --file deploy/telemetry/schema.sql
--
-- Both tables are small by construction: one row per monitored host, and a
-- bounded number of history points per resolution (edge/telemetry.js prunes
-- them as it writes).

-- The latest validated report of each host. `host` is the opaque label from
-- the TELEMETRY_HOSTS allowlist, never an address. `report` is the normalised
-- JSON produced by validateReport: numbers only.
CREATE TABLE IF NOT EXISTS telemetry_hosts (
  host        TEXT PRIMARY KEY,
  sampled_at  INTEGER NOT NULL,  -- the host's clock when it sampled, unix seconds
  received_at INTEGER NOT NULL,  -- the edge's clock when it stored the report, unix milliseconds
  report      TEXT NOT NULL
) WITHOUT ROWID;

-- Fleet connection totals for the public history charts. A row (res, at)
-- holds the reading as it stood when the five-minute window ending at `at`
-- closed. `res` is the series it belongs to: 300, 900 or 3600 seconds.
CREATE TABLE IF NOT EXISTS telemetry_peer_points (
  res             INTEGER NOT NULL,
  at              INTEGER NOT NULL,  -- unix seconds, a multiple of res
  connections     INTEGER NOT NULL,
  reporting_nodes INTEGER NOT NULL,
  written_at      INTEGER NOT NULL,  -- unix milliseconds
  PRIMARY KEY (res, at)
) WITHOUT ROWID;
