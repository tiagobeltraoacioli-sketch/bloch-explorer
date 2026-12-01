#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Print the ingest key of one host, derived from the master secret exactly as
// the edge derives it (edge/telemetry.js, deriveHostKey).
//
//   BLOCH_TELEMETRY_MASTER_FILE=/path/to/master.key node deploy/telemetry/host-key.mjs g4-a
//
// The master is read from a file so that it never appears in a command line
// or in shell history. Generate one with:  openssl rand -hex 48 > master.key
import { readFileSync } from 'node:fs';
import { deriveHostKey } from '../../edge/telemetry.js';

const host = process.argv[2];
const file = process.env.BLOCH_TELEMETRY_MASTER_FILE;
if (!host || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(host) || !file) {
  console.error('usage: BLOCH_TELEMETRY_MASTER_FILE=<file> node host-key.mjs <host-label>');
  process.exit(2);
}
const master = readFileSync(file, 'utf8').trim();
if (master.length < 32) { console.error('the master secret must be at least 32 characters'); process.exit(2); }
console.log(await deriveHostKey(master, host));
