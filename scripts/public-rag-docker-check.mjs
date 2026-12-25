// 由 verify-public-rag-docker.mjs 在隔离的 Node 容器内调用。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { workload, regressionQueries, negativeQueries } from './mcp-reference-cases.mjs';

const catalog = JSON.parse(await readFile(new URL('catalog.json', import.meta.url), 'utf8'));
const allowed = new Set(catalog.map(entry => entry.url).filter(Boolean));
assert.equal(workload.length, 31);
for (const entry of workload) assert(allowed.has(entry.expectedUrl), entry.id);
const rag = 'http://backend:18094';
const mcp = 'http://127.0.0.1:18091/mcp';
const health = async () => (await fetch(rag + '/health', { signal: AbortSignal.timeout(3000) })).json();
const deadline = Date.now() + 175000;
let initial;
do {
  initial = await health().catch(() => undefined);
  if (initial?.mode === 'hybrid') break;
  await sleep(1000);
} while (Date.now() < deadline);
assert.equal(initial?.mode, 'hybrid', 'Public BGE index did not become ready: ' + JSON.stringify(initial));
assert.equal(initial.documents, catalog.length);
assert.equal(initial.linkedDocuments, allowed.size);
console.log('Public index ready', initial);

function post(url, data) {
  return fetch(url, { method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
}
let id = 0;
async function rpc(method, params) {
  const response = await post(mcp, { jsonrpc: '2.0', id: ++id, method, params });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, id);
  return body;
}
const direct = args => post(rag + '/internal/public-rag/search', args);
const call = args => rpc('tools/call', { name: 'reference_search', arguments: args });
const args = { query: 'RocketMQ 消费确认和重投', topK: 3 };
assert.equal((await rpc('initialize', {})).result.protocolVersion, '2025-06-18');
assert.deepEqual((await rpc('tools/list', {})).result.tools.map(t => t.name), ['reference_search']);
for (const extra of [{ scope: 'private' }, { ids: ['private'] }, { userId: 1 }]) {
  assert.equal((await call({ ...args, ...extra })).error.code, -32602);
  assert.equal((await direct({ ...args, ...extra })).status, 400);
}
assert.equal((await health()).hybridQueries, initial.hybridQueries);

let current = initial;
async function search(query, compare = false) {
  const input = { query, topK: 3 };
  const { result } = await call(input);
  assert(result && !result.isError, 'MCP tool failed: ' + query);
  assert.equal(result._meta.mode, 'hybrid');
  const references = JSON.parse(result.content[0].text);
  assert(references.length <= 3);
  for (const item of references) {
    assert.deepEqual(Object.keys(item).sort(), ['summary', 'title', 'url']);
    assert(allowed.has(item.url), 'Unknown public source: ' + item.url);
  }
  if (compare) {
    const response = await direct(input);
    assert.equal(response.status, 200);
    const directResult = await response.json();
    assert.equal(directResult.mode, 'hybrid');
    assert.deepEqual(references, directResult.references);
  }
  const snapshot = await health();
  assert(snapshot.hybridQueries > current.hybridQueries, 'No hybrid retrieval for ' + query);
  assert(snapshot.vectorCandidates >= current.vectorCandidates);
  current = snapshot;
  return references.map(item => item.url);
}

async function measure(name, cases, compare) {
  let top1 = 0, top3 = 0;
  const firstMisses = [];
  for (const item of cases) {
    const urls = await search(item.query, compare);
    const rank = urls.indexOf(item.expectedUrl) + 1;
    if (rank === 1) top1++;
    else firstMisses.push({ case: item.id ?? item.query, rank, first: urls[0] });
    if (rank > 0) top3++;
  }
  console.log(JSON.stringify({ name, queries: cases.length, top1, top3, firstMisses }));
  assert.equal(top3, cases.length, 'A known public source dropped out of the top three');
}

await measure('catalog', workload, true);
await measure('regression', regressionQueries, false);
const unexpected = [];
for (const query of negativeQueries) {
  const urls = await search(query);
  if (urls.length) unexpected.push({ query, urls });
}
console.log(JSON.stringify({ negatives: negativeQueries.length, unexpected, finalHealth: current }));
assert.deepEqual(unexpected, [], 'Unrelated prompts should not receive technical reading recommendations');
assert.equal(current.fallbacks, 0);
assert(current.vectorCandidates > initial.vectorCandidates, 'No vector candidates were used');
