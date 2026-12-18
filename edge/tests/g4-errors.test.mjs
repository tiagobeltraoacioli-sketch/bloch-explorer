import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { onRequestPost } from '../../functions/g4.js';
import { _resetGovernorForTests } from '../governor.js';

const request = (query = '') => ({ request: new Request('https://blochl1.com/g4' + query, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 17, method: 'getsupply', params: [] }),
}) });
const refusal = { code: -32601, message: 'method not found: getsupply' };
async function run(t, fetcher, query = '') {
  _resetGovernorForTests();
  const mocked = t.mock.method(globalThis, 'fetch', fetcher);
  try {
    const response = await onRequestPost(request(query));
    return { response, body: await response.json() };
  } finally { mocked.mock.restore(); }
}

/**
 * The address the function asks for each archival, by index, learned from the
 * function itself: a pinned read (`?node=N`) asks exactly that one node.
 *
 * Three tests below used to tell the two nodes apart by a fragment of a
 * production address. The archival list changed on 2026-10-13 and neither
 * address contained the fragment any more, so both nodes received the same
 * scripted answer and the tests failed with the behaviour they pin unchanged.
 * Keyed on the index, they follow whatever list the function uses.
 */
async function nodeUrls(t) {
  const urls = [];
  for (const index of [0, 1]) {
    const { response } = await run(t, async url => { urls[index] = String(url); return Response.json({ error: refusal }); }, `?node=${index}`);
    assert.equal(response.headers.get('x-bloch-node-index'), String(index));
  }
  assert.equal(urls.length, 2);
  assert.notEqual(urls[0], urls[1], 'the two indexes are two different nodes');
  const { response } = await run(t, async () => { throw new Error('there is no third archival'); }, '?node=2');
  assert.equal(response.status, 400);
  return urls;
}
test('matching node refusals preserve their RPC code instead of reporting an outage', async t => {
  const { response, body } = await run(t, async () => Response.json({ error: refusal }));
  assert.equal(response.status, 200);
  assert.equal(body.id, 17);
  assert.deepEqual(body.error, refusal);
  assert.equal(body.corroboration.state, 'corroborated');
});
test('a pinned refusal retains the answering node and original error', async t => {
  const { response, body } = await run(t, async () => Response.json({ error: refusal }), '?node=1');
  assert.deepEqual(body.error, refusal);
  assert.equal(response.headers.get('x-bloch-node-index'), '1');
  assert.equal(response.headers.get('x-bloch-source'), 'archival');
});
test('one refusal and one outage are reported as a single-source response', async t => {
  const urls = await nodeUrls(t);
  for (const refusing of [0, 1]) {
    const { response, body } = await run(t, async url => {
      if (String(url) === urls[refusing]) return Response.json({ error: refusal });
      throw new Error('connection refused');
    });
    assert.equal(response.status, 200);
    assert.deepEqual(body.error, refusal);
    assert.equal(body.corroboration.state, 'single');
    assert.equal(response.headers.get('x-bloch-node-index'), String(refusing), 'the node that answered is the one named');
    const sources = body.corroboration.sources;
    assert.equal(sources.length, 2);
    assert.deepEqual(sources[refusing].rpcError, refusal);
    assert.equal(sources[1 - refusing].rpcError, undefined, 'an outage is not turned into a refusal');
    assert.equal(sources[1 - refusing].error, 'connection refused');
  }
});
test('HTML HTTP failures remain transport failures with the client outage code', async t => {
  const { response, body } = await run(t, async () => new Response('<html>Forbidden</html>', { status: 403 }));
  assert.equal(response.status, 502);
  assert.equal(body.error.code, -32050);
  assert.equal(body.error.message, 'no archival answered');
});
test('malformed JSON-RPC is not accepted as successful data', async t => {
  const { response, body } = await run(t, async () => Response.json({ unexpected: true }));
  assert.equal(response.status, 502);
  assert.equal(body.error.code, -32050);
});
test('a successful response remains usable when the other node refuses', async t => {
  const urls = await nodeUrls(t);
  for (const answering of [0, 1]) {
    const { response, body } = await run(t, async url => Response.json(String(url) === urls[answering] ? { result: { supply: 123 } } : { error: refusal }));
    assert.equal(response.status, 200);
    assert.deepEqual(body.result, { supply: 123 });
    assert.equal(body.error, undefined);
    assert.equal(body.corroboration.state, 'single');
    assert.equal(response.headers.get('x-bloch-node-index'), String(answering));
    const sources = body.corroboration.sources;
    assert.equal(body.corroboration.answered_by, sources[answering].id);
    assert.equal(sources[answering].ok, true);
    assert.equal(sources[1 - answering].ok, false);
    assert.equal(sources[1 - answering].error, refusal.message);
  }
});
test('different node errors are not reported as corroborated', async t => {
  const urls = await nodeUrls(t);
  const other = { code: -32602, message: 'invalid params' };
  for (const first of [0, 1]) {
    const { response, body } = await run(t, async url => Response.json({ error: String(url) === urls[first] ? refusal : other }));
    assert.equal(response.status, 502);
    assert.equal(body.error.code, -32050);
    assert.equal(body.error.message, 'archival RPC errors disagree');
    assert.equal(body.corroboration.state, 'none');
    assert.deepEqual(body.corroboration.sources[first].rpcError, refusal);
    assert.deepEqual(body.corroboration.sources[1 - first].rpcError, other);
  }
});
