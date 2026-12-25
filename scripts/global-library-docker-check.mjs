// 在本次隔离网络中的 Node 容器执行。仅输出计数和断言结果，不记录资料正文。
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

const backend = 'http://backend:18094';
const mcp = 'http://127.0.0.1:18091/mcp';
async function health() {
  const response = await fetch(backend + '/health', { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}

if (process.argv[2] === 'status') {
  const state = await health().catch(() => ({}));
  const fields = ['mode', 'documents', 'linkedDocuments', 'chunks', 'ready', 'pending', 'failed',
    'added', 'unchanged', 'duplicates', 'files', 'hybridQueries', 'vectorCandidates', 'embeddings'];
  console.log(JSON.stringify(Object.fromEntries(fields.map(field => [field, state[field]]))));
  process.exit(0);
}

function post(url, body) {
  return fetch(url, { method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

let id = 0;
async function call(args) {
  const response = await post(mcp, { jsonrpc: '2.0', id: ++id, method: 'tools/call',
    params: { name: 'reference_search', arguments: args } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, id);
  return body;
}

const direct = args => post(backend + '/internal/public-rag/search', args);
const before = await health();
const initial = { query: 'RocketMQ 消费确认和重投', topK: 3 };
for (const extra of [{ scope: 'private' }, { ids: ['private'] }, { userId: 42 }]) {
  const args = { ...initial, ...extra };
  assert.equal((await call(args)).error.code, -32602);
  assert.equal((await direct(args)).status, 400);
}
assert.equal((await health()).hybridQueries, before.hybridQueries);

const internal = /^\/knowledge\?reference=global-[a-f0-9]{64}$/;
const seedUrl = 'https://rocketmq.apache.org/docs/featureBehavior/10consumerretrypolicy/';
async function compare(input) {
  const response = await direct(input);
  assert.equal(response.status, 200);
  const data = await response.json();
  const { result } = await call(input);
  assert(result && !result.isError, 'MCP returned a tool error');
  assert.equal(result._meta.mode, 'hybrid');
  assert.equal(data.mode, 'hybrid');
  const hits = JSON.parse(result.content[0].text);
  assert(hits.length >= 1 && hits.length <= input.topK, 'Missing source or incorrect reference limit');
  assert(isDeepStrictEqual(hits, data.references), 'MCP and direct global retrieval disagree');
  for (const hit of hits) {
    assert.deepEqual(Object.keys(hit).sort(), ['summary', 'title', 'url']);
    assert(internal.test(hit.url) || hit.url.startsWith('https://'), 'Unexpected local path or URL');
    assert(!/(?:\b[a-z]:[\\/]|file:\/\/|\/library\/)/i.test(hit.title + ' ' + hit.summary), 'Host path leaked');
  }
  return hits;
}

const articles = await compare(initial);
assert(articles.some(hit => hit.url === seedUrl), 'RocketMQ source absent from top three');
const local = await compare({ query: process.env.GLOBAL_VERIFY_QUERY || 'AbstractQueuedSynchronizer AQS 队列同步器', topK: 3 });
assert(local.some(hit => internal.test(hit.url)), 'No local document in top three');
const after = await health();
assert.equal(after.hybridQueries - before.hybridQueries, 4);
assert(after.vectorCandidates > before.vectorCandidates, 'No real vector matches');
console.log(JSON.stringify({ directAndMcp: true, privateScopeRejected: true, rocketMqSeed: true,
  localDocument: true, vectorCandidates: after.vectorCandidates - before.vectorCandidates }));
