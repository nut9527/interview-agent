import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { referenceServer } from './server.mjs';

const hit = { title: '示例标题', url: 'https://example.org/source', summary: '仅供技术参考的摘要。' };

async function fixture(t, reply) {
  const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    return 'http://127.0.0.1:' + server.address().port;
  };
  const requests = [];
  const backend = await listen(createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ method: req.method, path: req.url, headers: req.headers, input });
    res.setHeader('content-type', 'application/json; charset=utf-8');
    reply(input, res);
  }));
  const origin = await listen(referenceServer(backend + '/internal/public-rag/search'));
  const rpc = (method, params, headers = {}) => fetch(origin + '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const call = async (args, headers) => (await rpc('tools/call', {
    name: 'reference_search', arguments: args,
  }, headers)).json();
  return { requests, origin, rpc, call };
}

test('MCP forwards only query and topK and preserves the public RAG response order and mode', async t => {
  const other = { ...hit, title: '第二条', url: 'https://example.org/other' };
  const { origin, requests, rpc, call } = await fixture(t, (input, res) => {
    res.end(JSON.stringify(input.query === '空结果' ? { mode: 'bm25f', references: [] }
      : { mode: 'hybrid', references: [hit, other] }));
  });
  assert.equal((await fetch(origin + '/health')).status, 200);
  assert.equal((await (await rpc('initialize', {})).json()).result.protocolVersion, '2025-06-18');
  assert.deepEqual((await (await rpc('tools/list', {})).json()).result.tools.map(tool => tool.name), ['reference_search']);
  const input = { query: 'HTTP 协商缓存 ETag', topK: 2 };
  const { result } = await call(input, { authorization: 'Bearer fixture', cookie: 'visitor=fixture', 'x-user-id': 'user' });
  assert.equal(result._meta.mode, 'hybrid');
  assert.deepEqual(JSON.parse(result.content[0].text), [hit, other]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].path, '/internal/public-rag/search');
  assert.deepEqual(requests[0].input, input);
  for (const name of ['authorization', 'cookie', 'x-user-id']) assert.equal(requests[0].headers[name], undefined);
  const empty = await call({ query: '空结果', topK: 1 });
  assert.equal(empty.result._meta.mode, 'bm25f');
  assert.deepEqual(JSON.parse(empty.result.content[0].text), []);
});

test('only accepts canonical local links to shared documents', async t => {
  const link = '/knowledge?reference=global-' + 'a'.repeat(64);
  const { call } = await fixture(t, ({ query }, res) => {
    res.end(JSON.stringify({ mode: 'bm25f', references: [{ ...hit, url: query }] }));
  });
  const { result } = await call({ query: link, topK: 1 });
  assert.equal(JSON.parse(result.content[0].text)[0].url, link);
  for (const query of [link.slice(0, -1), link + '&userId=1', '/' + link, '/knowledge?reference=private-1']) {
    assert.equal((await call({ query, topK: 1 })).result.isError, true);
  }
});

test('rejects invalid scopes, identity, control fields and origin before contacting public search', async t => {
  const { requests, rpc, call } = await fixture(t, (_, res) => res.end('{}'));
  for (const extra of [{ scope: 'private' }, { ids: ['private'] }, { userId: 'foreign' }, { url: hit.url },
    { topK: 99 }, { topK: 1.2 }, { query: ' ' }, { query: 'Q'.repeat(301) }]) {
    assert.equal((await call({ query: '索引', topK: 1, ...extra })).error.code, -32602);
  }
  assert.equal((await rpc('tools/list', {}, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal(requests.length, 0);
});

test('does not follow redirects, relay backend errors, or return unvalidated or private fields', async t => {
  const { call, requests } = await fixture(t, ({ query }, res) => {
    if (query === 'redirect') return res.writeHead(307, { location: '/private' }).end();
    if (query === 'failed') return res.writeHead(503).end('backend-error');
    if (query === 'invalid-json') return res.end('{');
    if (query === 'oversize') return res.end('x'.repeat(25000));
    const invalid = { field: [{ ...hit, userId: 'private' }], url: [{ ...hit, url: 'file:///data' }],
      blank: [{ ...hit, summary: ' ' }], tooMany: [hit, hit], budget: [{ ...hit, summary: 'x'.repeat(6001) }] };
    res.end(JSON.stringify({ mode: query === 'mode' ? 'private' : 'hybrid', references: invalid[query] ?? [hit] }));
  });
  const queries = ['redirect', 'failed', 'invalid-json', 'oversize', 'field', 'url', 'blank', 'tooMany', 'budget', 'mode'];
  for (const query of queries) {
    const { result } = await call({ query, topK: 1 });
    assert.equal(result.isError, true, query);
    assert.equal(result.content[0].text, 'Public reference search unavailable');
  }
  assert.equal(requests.length, queries.length);
});

test('only fixed internal loopback or Compose search endpoints are allowed', () => {
  const path = '/internal/public-rag/search';
  for (const url of ['https://example.org:18094' + path, 'http://example.org:18094' + path,
    'http://backend:18094/private', 'http://user@backend:18094' + path, 'http://backend:18094' + path + '?scope=private']) {
    assert.throws(() => referenceServer(url), /Invalid PUBLIC_RAG_URL/);
  }
  assert.doesNotThrow(() => referenceServer('http://backend:18094' + path));
});

test('stalled upstream returns a tool error without taking down MCP discovery', { timeout: 10000 }, async t => {
  const { call, rpc } = await fixture(t, (_, res) => {
    res.write('{"mode":"hybrid","references":[');
    // 模拟只返回部分正文后停止响应，适配层的超时应覆盖读取阶段。
  });
  const { result } = await call({ query: '超时', topK: 1 });
  assert.equal(result.isError, true);
  assert.equal((await rpc('tools/list', {})).status, 200);
});
