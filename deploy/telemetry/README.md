# Bloch Telemetry

The explorer's own fleet telemetry. It feeds `/observability`, the connection
panels on `/network`, the fleet mempool panel on `/mempool` and the operating
picture on the front page. No third-party monitoring service is involved at
any point: the agent, the ingest route, the store and the aggregates are all
in this repository.

```
 node metrics (127.0.0.1:174xx)  ┐
 /proc/stat, /proc/meminfo, /     ├─ bloch-telemetry-agent ── signed HTTPS POST ──▶ /api/v1/telemetry/ingest
                                  ┘   (one per host, 20 s)                           │  edge/telemetry.js
                                                                                     ▼
                                                              D1 `bloch-telemetry` (latest report per host,
                                                              bounded history of the connection total)
                                                                                     │
                       GET /api/v1/observability, /peer-distribution, /peer-history ◀┘
```

## What a host sends

One JSON report every 20 seconds, numbers only:

- for each Bloch node answering on a loopback metrics port: head slot,
  finalized epoch, slots behind, heartbeat time, peer counts (total and per
  transport), mempool size, block pace over the last five minutes and blocks
  rejected over the last hour;
- how many node metrics ports the host expects and how many answered;
- CPU cores busy over the last five minutes, memory total and available, and
  the root filesystem's size and free space.

A report never contains a host name, an address, a port, a unit name, a
validator index or a mount point. The edge validates every report into that
fixed shape (`validateReport`) before storing it and drops anything else, so
those details could not reach the public API even if an agent sent them.

## Trust model

- **The agent** reads and sends. It opens no listening socket, writes no file
  and runs no command. Its unit (`bloch-telemetry-agent.service`) runs it as a
  throwaway user with no capabilities, a read-only filesystem, a 96 MB memory
  cap and a 10% CPU quota. It reads the same loopback metrics page a scraper
  would, and nothing else of a node.
- **A host key** signs that host's reports (HMAC-SHA256 over the timestamp and
  the body). It is derived from the master secret and the host's label, so a
  host holds only its own key and the edge stores only the master.
- **The edge** accepts a report only from a label on the `TELEMETRY_HOSTS`
  allowlist, with a valid signature, within two minutes of its own clock, and
  newer than the report it already holds for that host. A caller without a
  key learns nothing: every failure before authentication is the same 401.
- **What a stolen host key can do**: send false numbers for that one host
  until its label is removed from the allowlist. It cannot read anything,
  write for another host, or reach the chain. The telemetry is operational
  context; finality and chain data never come from it.

## Install on a host

Copy `install.sh`, `bloch-telemetry-agent.py` and
`bloch-telemetry-agent.service` to the host, then as root:

    BLOCH_TELEMETRY_HOST=g4-a BLOCH_TELEMETRY_KEY=<64 hex> ./install.sh

`BLOCH_TELEMETRY_HOST` is the host's label on the allowlist. Derive
`BLOCH_TELEMETRY_KEY` on the operator's machine, where the master secret is
kept in a file readable only by its owner:

    BLOCH_TELEMETRY_MASTER_FILE=~/bloch-telemetry/master.key node deploy/telemetry/host-key.mjs g4-a

The installer writes the key to `/etc/bloch-telemetry/ingest.key` (root, mode
0400; the unit receives it as a systemd credential), the settings to
`/etc/bloch-telemetry/agent.env`, and starts the unit. Running it again
without the two variables updates the agent and keeps the label and key.

Check a host:

    systemctl status bloch-telemetry-agent
    journalctl -u bloch-telemetry-agent -n 20
    python3 -I /usr/local/lib/bloch-telemetry/bloch-telemetry-agent.py --print   # the report, not sent

The agent logs one line when it starts, one when reports stop being accepted
(with the edge's reason), one every fifteen minutes while that lasts, and one
when they are accepted again.

Remove: `./install.sh --remove`.

## Settings (`/etc/bloch-telemetry/agent.env`)

| Variable | Default | Meaning |
| --- | --- | --- |
| `BLOCH_TELEMETRY_URL` | `https://blochl1.com/api/v1/telemetry/ingest` | Ingest route. Must be https. |
| `BLOCH_TELEMETRY_HOST` | none | This host's allowlist label. |
| `BLOCH_TELEMETRY_PORTS` | `17400-17599` | Loopback port ranges searched for node metrics. |
| `BLOCH_TELEMETRY_INTERVAL` | `20` | Seconds between reports (5 to 60). |

A port in the range becomes a target once it has answered as a Bloch node. If
it later stops answering it stays expected, and is reported as down, for six
hours; after that the agent stops expecting it. Restarting the agent forgets
the ports that are down and restarts the five-minute and one-hour windows, so
block pace, CPU and rejected-block figures are absent from that host's
reports for the first half minute.

## Add or remove a host

1. Add its label to `TELEMETRY_HOSTS` in `wrangler.toml` and deploy.
2. Derive its key and run `install.sh` on it.

To stop trusting a host, remove its label and deploy; its stored report stops
being counted at once. To revoke one host's key without rotating the master,
give the host a new label (`g4-a` becomes `g4-a2`).

Rotating the master invalidates every host key: set the new secret
(`npx wrangler pages secret put TELEMETRY_INGEST_MASTER --project-name bloch-explorer`),
then re-run `install.sh` on each host with its new key. Reports are refused
on a host until its key is replaced.

## Store

`schema.sql` creates the two tables in the D1 database `bloch-telemetry`
(binding `TELEMETRY_DB`):

- `telemetry_hosts`: the latest validated report of each host.
- `telemetry_peer_points`: the fleet's connection total as it stood at each
  five-minute close, kept for 7 hours; the closes that fall on a quarter hour
  are also kept for 25 hours and those on the hour for 8 days. These are the
  three series `/api/v1/observability/peer-history` serves (6 hours, 24 hours,
  7 days). A window with no fresh peer reading has no row and is shown as a
  gap.

Freshness rules, all in `edge/telemetry.js`: a host whose last report is older
than 150 seconds is not part of the reading and makes it `partial`; a node's
peer count is shown only while that node's own heartbeat is at most 90 seconds
old.

## Tests

    npm test

`edge/tests/telemetry.test.mjs` runs the ingest and every aggregate against a
real SQLite engine loaded with `schema.sql`.
