// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Cloudflare Pages Function: GET /api/v1/*  — the public explorer API.
//
// A catch-all so the routes live in `edge/api.js`, which knows nothing about
// the Workers runtime and is therefore testable without one. Everything this
// file does is translate: URL in, runtime bindings in, JSON out.
//
// GET only for the public. There is no chain write surface here on purpose —
// see EDGE_ABSENT in `edge/surface.js` for why `sendrawtransaction` is not
// served from behind a cache.
//
// The one POST is not public API: /api/v1/telemetry/ingest takes the signed
// reports of the fleet's own telemetry agents (edge/telemetry.js). It answers
// nothing to a caller without a host key and never touches the chain.

import { handleApi } from '../../edge/api.js';
import { buildOpts, runtimeFor } from '../../edge/core.js';
import { handleObservability, handlePeerHistory, handlePeerDistribution } from '../../edge/observability.js';
import { handleTelemetryIngest, TELEMETRY_LIMITS } from '../../edge/telemetry.js';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
  'access-control-expose-headers': 'x-edge-corroboration, x-edge-cache, retry-after',
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const opts = buildOpts(env, request, runtimeFor(context));

  let out;
  try {
    out = url.pathname === '/api/v1/observability'
      ? await handleObservability(env, opts)
      : url.pathname === '/api/v1/observability/peer-history'
        ? await handlePeerHistory(env, { ...opts, period: url.searchParams.get('period') ?? undefined })
        : url.pathname === '/api/v1/observability/peer-distribution'
          ? await handlePeerDistribution(env, opts)
          : await handleApi(url.pathname, url.searchParams, opts);
  } catch (e) {
    // An unhandled fault at the edge is an edge fault. Say so, rather than
    // letting a 500 read as a chain problem — which is exactly the confusion
    // `noUpstreamAnsweredError` in `functions/g4rpc.js` was written to end.
    out = {
      status: 500,
      body: {
        error: {
          reason: 'edge_fault',
          detail: String((e && e.message) || e),
          chainStatusKnown: false,
        },
      },
    };
  }

  const level = (out.body && out.body.corroboration && out.body.corroboration.level) || 'none';
  const infrastructureRead = url.pathname === '/api/v1/observability' ||
    url.pathname === '/api/v1/observability/peer-history' ||
    url.pathname === '/api/v1/observability/peer-distribution';
  const headers = {
    'content-type': 'application/json',
    // Never at a shared cache. The corroboration and the cache age in the body
    // are computed per request; a CDN copy of them would be a stale statement
    // about staleness.
    'cache-control': infrastructureRead
      ? 'public, max-age=10, s-maxage=20, stale-while-revalidate=60'
      : 'no-store',
    'x-edge-corroboration': level,
    'x-edge-cache': (out.body && out.body.cache && out.body.cache.state) || 'bypass',
    ...CORS,
  };
  const retry =
    out.body?.retry_after_ms ?? out.body?.error?.data?.retry_after_ms ?? out.body?.truncated_because?.retry_after_ms;
  if (out.status === 429 && retry) headers['retry-after'] = String(Math.ceil(retry / 1000));

  return new Response(JSON.stringify(out.body, null, 2), { status: out.status, headers });
}

const INGEST_PATH = '/api/v1/telemetry/ingest';

/** Signed reports from the fleet's telemetry agents. Server to server: no CORS. */
async function onTelemetryIngest({ request, env }) {
  const reply = out => new Response(JSON.stringify(out.body), {
    status: out.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
  // The length is checked before a byte of the body is read.
  const declared = request.headers.get('content-length');
  if (declared === null || !/^\d{1,9}$/.test(declared)) {
    return reply({ status: 411, body: { ok: false, error: { reason: 'length_required' } } });
  }
  if (Number(declared) > TELEMETRY_LIMITS.maxBodyBytes) {
    return reply({ status: 413, body: { ok: false, error: { reason: 'report_too_large' } } });
  }
  let out;
  try {
    out = await handleTelemetryIngest({
      key: request.headers.get('x-bloch-telemetry-key') ?? undefined,
      timestamp: request.headers.get('x-bloch-telemetry-timestamp') ?? undefined,
      signature: request.headers.get('x-bloch-telemetry-signature') ?? undefined,
      body: await request.text(),
    }, env);
  } catch {
    out = { status: 500, body: { ok: false, error: { reason: 'edge_fault' } } };
  }
  return reply(out);
}

/** Anything but GET. Stated, rather than falling through to a 405 with no reason. */
export async function onRequest(context) {
  if (context.request.method === 'GET') return onRequestGet(context);
  if (context.request.method === 'OPTIONS') return onRequestOptions();
  if (context.request.method === 'POST' && new URL(context.request.url).pathname === INGEST_PATH) {
    return onTelemetryIngest(context);
  }
  return new Response(
    JSON.stringify({
      error: {
        reason: 'read_only',
        detail:
          'the explorer API is read-only. Signed transactions are broadcast at ' +
          'posternlabs.com/g4rpc, which fans them out to every node rather than ' +
          'to the two observers this endpoint reads from.',
      },
    }),
    { status: 405, headers: { 'content-type': 'application/json', allow: 'GET, OPTIONS', ...CORS } },
  );
}
