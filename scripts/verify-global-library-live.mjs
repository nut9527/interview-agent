import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { referenceServer } from '../services/mcp-reference/server.mjs';
import { command } from './global-library.mjs';
import { liveStack } from './verify/live-stack.mjs';

async function warmup(control) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      const state = await command('status', control);
      if (state.mode !== 'starting') return state;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await sleep(500);
  }
  throw new Error('全局资料库启动超时');
}

async function post(url, body) {
  const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error' });
  assert.equal(response.status, 200);
  return response.json();
}

// 独立空目录启动，只扫描验收过程中写入的样本。
const project = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const runtime = join(project, '.runtime');
await mkdir(runtime, { recursive: true });
assert.equal(await realpath(runtime), runtime);
const dir = await mkdtemp(join(runtime, 'global-live-'));
const root = join(dir, 'input'), control = join(dir, 'control');
const reservation = createServer();
let server, stack;
try {
  await mkdir(root);
  await mkdir(control);
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  server = referenceServer('http://127.0.0.1:' + port + '/internal/public-rag/search').listen(0, '127.0.0.1');
  await once(server, 'listening');
  const mcp = 'http://127.0.0.1:' + server.address().port + '/mcp';
  await new Promise(done => reservation.close(done));
  stack = await liveStack(false, { environment: {
    ...process.env, AGENT_MCP_REFERENCE_ENABLED: 'true', AGENT_MCP_REFERENCE_URL: mcp,
    AGENT_PUBLIC_RAG_ENABLED: 'true', AGENT_PUBLIC_RAG_PORT: String(port),
    AGENT_GLOBAL_LIBRARY_ENABLED: 'true', AGENT_GLOBAL_LIBRARY_ROOT: root,
    AGENT_GLOBAL_LIBRARY_CONTROL: control, AGENT_VECTOR_ENABLED: 'false',
    RUN_DISPATCH_MODE: 'database', KNOWLEDGE_DISPATCH_MODE: 'local',
    QUESTION_CACHE_ENABLED: 'false', REDIS_RATE_LIMIT_ENABLED: 'false',
  } });
  const initial = await warmup(control);
  assert.equal(initial.mode, 'bm25f');
  assert.equal(initial.vectorsEnabled, false);
  assert.equal(initial.files, 0);
  assert.equal(initial.lastFailure, '');
  const library = stack.origin + '/api/knowledge/library';
  assert.equal((await fetch(library, { signal: AbortSignal.timeout(10000) })).status, 401);
  const { data } = await post(stack.origin + '/api/auth/register',
    { username: 'gl_' + randomUUID().slice(0, 8), password: randomUUID(), displayName: '全局资料验收' });
  async function get(id) {
    const response = await fetch(id ? library + '/' + id : library, {
      headers: { Authorization: 'Bearer ' + data.token }, signal: AbortSignal.timeout(20000), redirect: 'error',
    });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  }
  const seeds = await get();
  const catalog = JSON.parse(await readFile(join(project, 'backend/src/main/resources/reference-library/catalog.json'), 'utf8'));
  const expectedIds = catalog.map(item => item.id).sort();
  assert.equal(new Set(expectedIds).size, expectedIds.length);
  assert.deepEqual(seeds.map(item => item.id).sort(), expectedIds, '空目录启动后应能读取全部内置资料');
  assert.ok(seeds.some(item => item.id === 'mq-consumption'));
  assert.ok(seeds.some(item => item.id === 'jg-rag-basis'));
  assert.equal(initial.documents + initial.duplicates, seeds.length);
  const first = join(root, 'first.md');
  const content = '# 共享资料\n\nAlphaLibraryMarker 初始版本';
  await writeFile(first, content);
  await writeFile(join(root, 'copy.md'), content.replaceAll('\n', '\r\n'));
  const scan = await command('scan', control);
  assert.equal(scan.dryRun, true);
  assert.equal(scan.added, 2);
  assert.equal(scan.revision, initial.revision);
  assert.deepEqual(await get(), seeds);

  const sync = await command('sync', control);
  assert.equal(sync.dryRun, false);
  assert.equal(sync.added, 2);
  assert.equal(sync.duplicates, initial.duplicates + 1);
  assert.equal(sync.documents, initial.documents + 1);
  const entries = await get();
  assert.equal(entries.length, seeds.length + 1);
  const local = entries.find(item => /^global-[a-f0-9]{64}$/.test(item.id));
  assert.ok(local);
  assert.equal((await get(local.id)).content, content);
  const { result } = await post(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'reference_search', arguments: { query: 'AlphaLibraryMarker', topK: 3 } } });
  assert.equal(result._meta.mode, 'bm25f');
  assert.equal(JSON.parse(result.content[0].text)[0].url, '/knowledge?reference=' + local.id);

  const again = await command('sync', control);
  assert.equal(again.revision, sync.revision);
  assert.equal(again.added, 0);
  assert.equal(again.changed, 0);
  assert.equal(again.unchanged, seeds.length + 2);
  const revised = '# 共享资料\n\nBetaLibraryMarker 新版本';
  await writeFile(first, revised);
  const update = await command('sync', control);
  assert.equal(update.changed, 1);
  assert.equal(update.documents, initial.documents + 2);
  const updated = await get();
  assert.equal(updated.length, seeds.length + 2);
  const next = updated.find(item => item.id.startsWith('global-') && item.id !== local.id);
  assert.ok(next);
  assert.equal((await get(next.id)).content, revised);
  assert.equal((await get(local.id)).content, content);
  const retry = await command('retry', control);
  assert.equal(retry.revision, update.revision);
  assert.equal(retry.lastFailure, '');
  assert.equal((await command('status', control)).request, retry.request);
  console.log('[全局资料库] 已验证 %d 条内置资料、试扫、同步、去重、增量更新、重试、网页预览与 MCP 本地链接。', seeds.length);
} finally {
  if (reservation.listening) await new Promise(done => reservation.close(done));
  if (server?.listening) await new Promise(done => server.close(done));
  try {
    if (stack) await stack.cleanup();
  } finally {
    assert.ok(dir.startsWith(runtime + sep + 'global-live-'));
    assert.equal(await realpath(dir), dir);
    await rm(dir, { recursive: true, maxRetries: 3 });
  }
}
