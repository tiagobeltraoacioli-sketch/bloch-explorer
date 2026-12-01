#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bloch Telemetry host agent.

Reads the loopback metrics of the Bloch nodes running on this host and the
host's own CPU, memory and root-disk counters, and posts one signed report to
the explorer every INTERVAL seconds. See README.md in this directory.

What it does, completely:
  - lists loopback TCP listeners in the configured port range (/proc/net/tcp);
  - GETs http://127.0.0.1:<port>/metrics on each and keeps ten bloch_pos_* values;
  - reads /proc/stat, /proc/meminfo and statvfs("/");
  - POSTs a JSON report of numbers, signed with this host's key (HMAC-SHA256).

What it never does: it opens no listening socket, writes no file, runs no
command, and reads nothing belonging to a node other than that metrics page.
The report carries no host name, address, port, unit name or mount point.

Standard library only; Python 3.8 or newer.
"""
import hashlib
import hmac
import http.client
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.request
from collections import deque

VERSION = "1.0.0"
METRICS = {
    "bloch_pos_head_slot": "head_slot",
    "bloch_pos_finalized_epoch": "finalized_epoch",
    "bloch_pos_behind_by_slots": "behind_by_slots",
    "bloch_pos_heartbeat_unix": "heartbeat_unix",
    "bloch_pos_peer_count": "peer_count",
    "bloch_pos_peer_count_p2p": "peer_count_p2p",
    "bloch_pos_peer_count_devnet": "peer_count_devnet",
    "bloch_pos_mempool_size": "mempool_size",
    "bloch_pos_blocks_applied_total": "_applied",
    "bloch_pos_blocks_rejected_total": "_rejected",
}
REPORTED = ("finalized_epoch", "behind_by_slots", "heartbeat_unix", "peer_count",
            "peer_count_p2p", "peer_count_devnet", "mempool_size")
MAX_METRICS_BYTES = 1 << 20
MAX_NODES = 256
RATE_WINDOW = 300.0        # block pace: the last five minutes
INCREASE_WINDOW = 3600.0   # rejected blocks: the last hour
FORGET_AFTER = 6 * 3600.0  # a target that stays gone this long is no longer expected
DISCOVERY_EVERY = 60.0


def log(message):
    print(message, file=sys.stderr, flush=True)


def parse_ranges(text):
    ranges = []
    for part in text.replace(",", " ").split():
        low, _, high = part.partition("-")
        low, high = int(low), int(high or low)
        if not (1024 <= low <= high <= 65535) or high - low > 4096:
            raise ValueError("port range out of bounds: %s" % part)
        ranges.append((low, high))
    if not ranges:
        raise ValueError("no port range configured")
    return ranges


def loopback_listeners(ranges):
    """Ports with a TCP listener bound to 127.0.0.1, read from /proc/net/tcp."""
    ports = set()
    with open("/proc/net/tcp", "r", encoding="ascii") as handle:
        next(handle, None)
        for line in handle:
            fields = line.split()
            if len(fields) < 4 or fields[3] != "0A":      # 0A = LISTEN
                continue
            address, _, port_hex = fields[1].partition(":")
            if address != "0100007F":                      # 127.0.0.1, little-endian
                continue
            port = int(port_hex, 16)
            if any(low <= port <= high for low, high in ranges):
                ports.add(port)
    return ports


def scrape(port, timeout):
    """One node's metrics page, reduced to the values this agent reports."""
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        connection.request("GET", "/metrics", headers={"Connection": "close", "Accept": "text/plain"})
        response = connection.getresponse()
        if response.status != 200:
            return None
        body = response.read(MAX_METRICS_BYTES + 1)
    finally:
        connection.close()
    if len(body) > MAX_METRICS_BYTES:
        return None
    values = {}
    for line in body.decode("utf-8", "replace").splitlines():
        if not line.startswith("bloch_pos_"):
            continue
        name, _, rest = line.partition(" ")
        key = METRICS.get(name)                            # labelled series never match
        if key is None:
            continue
        try:
            number = float(rest.split()[0])
        except (ValueError, IndexError):
            continue
        if number != number or number < 0 or number > 9.0e15:
            continue
        values[key] = int(number) if number == int(number) else number
    return values if isinstance(values.get("head_slot"), int) else None


class Counter:
    """Recent (time, value) samples of a counter that only grows."""

    def __init__(self, window):
        self.window = window
        self.samples = deque()

    def add(self, now, value):
        if self.samples and value < self.samples[-1][1]:   # the process restarted
            self.samples.clear()
        self.samples.append((now, value))
        while self.samples and now - self.samples[0][0] > self.window:
            self.samples.popleft()

    def increase(self):
        if len(self.samples) < 2:
            return None
        return self.samples[-1][1] - self.samples[0][1]

    def per_second(self):
        if len(self.samples) < 2:
            return None
        elapsed = self.samples[-1][0] - self.samples[0][0]
        return (self.samples[-1][1] - self.samples[0][1]) / elapsed if elapsed >= 30 else None


class Target:
    def __init__(self):
        self.applied = Counter(RATE_WINDOW)
        self.rejected = Counter(INCREASE_WINDOW)
        self.last_answer = 0.0


def cpu_busy_jiffies():
    with open("/proc/stat", "r", encoding="ascii") as handle:
        fields = handle.readline().split()
    if not fields or fields[0] != "cpu":
        raise ValueError("unexpected /proc/stat")
    numbers = [int(value) for value in fields[1:9]]        # user nice system idle iowait irq softirq steal
    return sum(numbers) - numbers[3]                       # everything except idle


def meminfo():
    wanted = {}
    with open("/proc/meminfo", "r", encoding="ascii") as handle:
        for line in handle:
            name, _, rest = line.partition(":")
            if name in ("MemTotal", "MemAvailable"):
                wanted[name] = int(rest.split()[0]) * 1024
            if len(wanted) == 2:
                break
    return wanted["MemTotal"], wanted["MemAvailable"]


class Agent:
    def __init__(self, ranges, scrape_timeout):
        self.ranges = ranges
        self.scrape_timeout = scrape_timeout
        self.targets = {}
        self.candidates = set()
        self.discovered_at = -DISCOVERY_EVERY
        self.cpu = Counter(RATE_WINDOW)
        self.ticks = os.sysconf("SC_CLK_TCK")

    def sample(self):
        mono = time.monotonic()
        if mono - self.discovered_at >= DISCOVERY_EVERY:
            self.candidates = loopback_listeners(self.ranges)
            self.discovered_at = mono
        nodes = []
        for port in sorted(self.candidates | set(self.targets)):
            if port not in self.candidates:
                continue                                   # known, not listening: counted as down below
            try:
                values = scrape(port, self.scrape_timeout)
            except (OSError, http.client.HTTPException):
                values = None
            if values is None:
                continue                                   # not a Bloch metrics page, or not answering
            target = self.targets.setdefault(port, Target())
            target.last_answer = mono
            node = {"head_slot": values["head_slot"]}
            for key in REPORTED:
                value = values.get(key)
                node[key] = value if isinstance(value, int) else None
            applied, rejected = values.get("_applied"), values.get("_rejected")
            if isinstance(applied, int):
                target.applied.add(mono, applied)
            if isinstance(rejected, int):
                target.rejected.add(mono, rejected)
            pace = target.applied.per_second()
            node["blocks_per_minute"] = None if pace is None else round(pace * 60, 4)
            node["rejected_1h"] = target.rejected.increase()
            nodes.append((port, node))
        # A port becomes a target once it has answered as a Bloch node. It
        # stays expected, and counts as down, until it has been gone for hours.
        for port in [port for port, target in self.targets.items() if mono - target.last_answer > FORGET_AFTER]:
            del self.targets[port]
        answered = [node for _, node in nodes][:MAX_NODES]
        total = min(len(self.targets), MAX_NODES)
        return {
            "v": 1,
            "at": int(time.time()),
            "agent": VERSION,
            "targets": {"total": max(total, len(answered)), "up": len(answered)},
            "nodes": answered,
            "sys": self.system(mono),
        }

    def system(self, mono):
        try:
            self.cpu.add(mono, cpu_busy_jiffies())
            rate = self.cpu.per_second()
            mem_total, mem_available = meminfo()
            root = os.statvfs("/")
            return {
                "cpu_busy_cores": None if rate is None else round(rate / self.ticks, 4),
                "mem_total_bytes": mem_total,
                "mem_available_bytes": min(mem_available, mem_total),
                "root_avail_bytes": root.f_bavail * root.f_frsize,
                "root_size_bytes": root.f_blocks * root.f_frsize,
            }
        except (OSError, ValueError, KeyError, IndexError):
            return None


def post(url, key_id, key, report, timeout, context):
    body = json.dumps(report, separators=(",", ":")).encode("utf-8")
    timestamp = str(int(time.time()))
    signature = hmac.new(key, b"v1." + timestamp.encode("ascii") + b"." + body, hashlib.sha256).hexdigest()
    request = urllib.request.Request(url, data=body, method="POST", headers={
        "Content-Type": "application/json",
        "User-Agent": "bloch-telemetry-agent/" + VERSION,
        "X-Bloch-Telemetry-Key": key_id,
        "X-Bloch-Telemetry-Timestamp": timestamp,
        "X-Bloch-Telemetry-Signature": "v1=" + signature,
    })
    try:
        with urllib.request.urlopen(request, timeout=timeout, context=context) as response:
            response.read(4096)
            return response.status, ""
    except urllib.error.HTTPError as error:
        return error.code, error.read(512).decode("utf-8", "replace")


def read_key(path):
    with open(path, "r", encoding="ascii") as handle:
        text = handle.read().strip()
    key = bytes.fromhex(text)
    if len(key) != 32:
        raise ValueError("the ingest key must be 64 hexadecimal characters")
    return key


def main():
    once = "--once" in sys.argv
    dry = "--print" in sys.argv
    ranges = parse_ranges(os.environ.get("BLOCH_TELEMETRY_PORTS", "17400-17599"))
    interval = float(os.environ.get("BLOCH_TELEMETRY_INTERVAL", "20"))
    if not 5 <= interval <= 60:
        raise ValueError("BLOCH_TELEMETRY_INTERVAL must be between 5 and 60 seconds")
    agent = Agent(ranges, float(os.environ.get("BLOCH_TELEMETRY_SCRAPE_TIMEOUT", "3")))
    if dry:
        print(json.dumps(agent.sample(), indent=1))
        return 0
    url = os.environ["BLOCH_TELEMETRY_URL"]
    if not url.startswith("https://"):
        raise ValueError("BLOCH_TELEMETRY_URL must be an https URL")
    key_id = os.environ["BLOCH_TELEMETRY_HOST"]
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    key_path = os.environ.get("BLOCH_TELEMETRY_KEY_FILE") or (
        os.path.join(credentials, "ingest-key") if credentials else "/etc/bloch-telemetry/ingest.key")
    key = read_key(key_path)
    context = ssl.create_default_context()
    log("bloch-telemetry-agent %s: host %s, every %gs, ports %s" % (
        VERSION, key_id, interval, os.environ.get("BLOCH_TELEMETRY_PORTS", "17400-17599")))
    failures, last_logged = 0, None
    next_at = time.monotonic()
    while True:
        outcome = "ok"
        try:
            report = agent.sample()
            status, detail = post(url, key_id, key, report, 8, context)
            if status != 202:
                outcome = "refused %s %s" % (status, detail.strip()[:200])
        except Exception as error:                         # keep running whatever one pass hits
            outcome = "error %s: %s" % (type(error).__name__, str(error)[:200])
        if outcome == "ok":
            if failures:
                log("reports accepted again after %d failed attempts" % failures)
            failures, last_logged = 0, None
        else:
            failures += 1
            # Say it once when it starts, once when the reason changes, and
            # then every fifteen minutes: enough to see, not enough to fill a disk.
            if outcome != last_logged or failures % max(1, int(900 / interval)) == 0:
                log("report not accepted (%d in a row): %s" % (failures, outcome))
                last_logged = outcome
        if once:
            return 0 if outcome == "ok" else 1
        next_at += interval
        delay = next_at - time.monotonic()
        if delay < 0:                                      # the pass overran: start a new schedule
            next_at, delay = time.monotonic(), 0
        time.sleep(delay)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
