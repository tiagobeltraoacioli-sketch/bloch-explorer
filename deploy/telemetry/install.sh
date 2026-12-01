#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Install or update the Bloch Telemetry agent on THIS host. Run as root, from a
# directory holding this script, bloch-telemetry-agent.py and
# bloch-telemetry-agent.service.
#
#   BLOCH_TELEMETRY_HOST=g4-a BLOCH_TELEMETRY_KEY=<64 hex> ./install.sh
#
# BLOCH_TELEMETRY_HOST is this host's label on the explorer's allowlist.
# BLOCH_TELEMETRY_KEY is this host's ingest key (derive it with host-key.mjs).
# On an update both may be omitted: the stored label and key are kept.
# Remove with:  ./install.sh --remove
set -euo pipefail

here="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
etc=/etc/bloch-telemetry
lib=/usr/local/lib/bloch-telemetry
unit=/etc/systemd/system/bloch-telemetry-agent.service

[[ "$(id -u)" == 0 ]] || { echo "run as root" >&2; exit 1; }

if [[ "${1:-}" == "--remove" ]]; then
  systemctl disable --now bloch-telemetry-agent.service 2>/dev/null || true
  rm -f -- "$unit"
  rm -rf -- "$lib" "$etc"
  systemctl daemon-reload
  echo "bloch-telemetry-agent removed"
  exit 0
fi

command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }
python3 -I -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' || { echo "python 3.8 or newer is required" >&2; exit 1; }

install -d -m 0755 "$lib" "$etc"
install -m 0644 "$here/bloch-telemetry-agent.py" "$lib/bloch-telemetry-agent.py"
install -m 0644 "$here/bloch-telemetry-agent.service" "$unit"

if [[ -n "${BLOCH_TELEMETRY_KEY:-}" ]]; then
  [[ "$BLOCH_TELEMETRY_KEY" =~ ^[0-9a-f]{64}$ ]] || { echo "BLOCH_TELEMETRY_KEY must be 64 lowercase hexadecimal characters" >&2; exit 1; }
  ( umask 077; printf '%s\n' "$BLOCH_TELEMETRY_KEY" >"$etc/ingest.key.new" )
  mv -f -- "$etc/ingest.key.new" "$etc/ingest.key"
fi
[[ -s "$etc/ingest.key" ]] || { echo "no ingest key: set BLOCH_TELEMETRY_KEY" >&2; exit 1; }
chown root:root "$etc/ingest.key"; chmod 0400 "$etc/ingest.key"

if [[ -n "${BLOCH_TELEMETRY_HOST:-}" || ! -s "$etc/agent.env" ]]; then
  host="${BLOCH_TELEMETRY_HOST:?set BLOCH_TELEMETRY_HOST to the allowlist label of this host}"
  [[ "$host" =~ ^[a-z0-9][a-z0-9-]{0,31}$ ]] || { echo "invalid host label" >&2; exit 1; }
  {
    printf 'BLOCH_TELEMETRY_URL=%s\n' "${BLOCH_TELEMETRY_URL:-https://blochl1.com/api/v1/telemetry/ingest}"
    printf 'BLOCH_TELEMETRY_HOST=%s\n' "$host"
    printf 'BLOCH_TELEMETRY_PORTS=%s\n' "${BLOCH_TELEMETRY_PORTS:-17400-17599}"
    printf 'BLOCH_TELEMETRY_INTERVAL=%s\n' "${BLOCH_TELEMETRY_INTERVAL:-20}"
  } >"$etc/agent.env"
  chmod 0644 "$etc/agent.env"
fi

systemctl daemon-reload
systemctl enable bloch-telemetry-agent.service >/dev/null
systemctl restart bloch-telemetry-agent.service
sleep 3
systemctl --no-pager --lines=5 status bloch-telemetry-agent.service || true
