import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism, cpus, platform, release, totalmem } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { referenceServer } from '../services/mcp-reference/server.mjs';
import { workload, regressionQueries, negativeQueries } from './mcp-reference-cases.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const catalogPath = 'backend/src/main/resources/reference-library/catalog.json';
const sourcePaths = ['services/mcp-reference/server.mjs', 'services/mcp-reference/catalog.mjs', catalogPath,
  'backend/src/main/java/cn/edu/whu/zhizhida/knowledge/PublicReferenceSearch.java',
  'backend/src/main/java/cn/edu/whu/zhizhida/knowledge/HybridKnowledgeSearch.java',
  'scripts/mcp-reference-cases.mjs', 'scripts/benchmark-mcp-reference.mjs'];
const sourceHashes = Object.fromEntries(await Promise.all(sourcePaths.map(async path => [path, createHash('sha256').update(await readFile(join(root, path))).digest('hex')])));
const catalog = JSON.parse(await readFile(join(root, catalogPath), 'utf8'));
const catalogUrls = catalog.map(item => item.url).filter(Boolean);
assert.equal(workload.length, 31);
for (const { expectedUrl } of [...workload, ...regressionQueries]) assert.ok(catalogUrls.includes(expectedUrl), expectedUrl);

if (process.argv.includes('--server')) {
  const server = referenceServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.send({ port: server.address().port });
  process.once('message', () => server.close(() => process.exit()));
  process.once('disconnect', () => server.close(() => process.exit()));
} else if (process.argv.includes('--prepare')) {
  console.log(JSON.stringify({ prepared: true, catalogEntries: catalogUrls.length, queries: workload.length,
    regressionQueries: regressionQueries.length, negativeQueries: negativeQueries.length, sourceHashes }, null, 2));
} else {
  assert.equal(process.argv.length, 2, 'Usage: node scripts/benchmark-mcp-reference.mjs [--prepare]');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('MCP benchmark exceeded 240 seconds')), 240000);
  const child = fork(fileURLToPath(import.meta.url), ['--server'], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let childError = '';
  child.stderr.on('data', bytes => { childError += bytes.toString(); });
  let requestId = 0;
  const runId = randomUUID();
  const rounds = [];
  const relevance = [];
  const negatives = [];
  const regressions = [];
  const requestsPerRound = workload.length * 3;
  const report = { schemaVersion: 'mcp-http-benchmark-v2', runId, status: 'RUNNING', sourceHashes,
    environment: { node: process.version, platform: platform(), release: release(), architecture: process.arch,
      cpu: cpus()[0].model, logicalProcessors: cpus().length, availableParallelism: availableParallelism(), memoryBytes: totalmem() },
    method: { serverProcesses: 1, clientProcesses: 1, transport: 'HTTP/1.1 JSON-RPC POST on random loopback port', protocolVersion: '2025-06-18',
      catalogEntries: catalogUrls.length, topK: 3, requestsPerRound, roundsPerConcurrency: 3, concurrency: [1, 8],
      order: [1, 8, 8, 1, 1, 8], warmupPerRound: workload.length, workloadOrder: 'round-robin from index 0 in every round',
      latency: 'client monotonic time from request serialization through HTTP body and nested JSON parse; excludes result assertion',
      percentiles: 'nearest rank', loadModel: 'closed loop; next request starts after prior response on each client slot',
      modes: { hybrid: 0, bm25f: 0 } }, workload, negativeQueries, relevance, regressions, negatives, rounds,
    scope: '本机 MCP 通过 HTTP 调用已启动的公共 RAG 服务。记录 31 条定向查询、17 条回归查询和反例，耗时含客户端与检索。' };
  const stats = values => {
    const sorted = [...values].sort((a, b) => a - b);
    const percentile = p => sorted[Math.ceil(p * sorted.length) - 1];
    return { count: values.length, meanMs: values.reduce((a, b) => a + b, 0) / values.length,
      p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99), minMs: sorted[0], maxMs: sorted.at(-1) };
  };
  try {
    const [ready] = await once(child, 'message', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
    const url = 'http://127.0.0.1:' + ready.port + '/mcp';
    const rpc = async (method, params) => {
      const before = performance.now();
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
      const body = await response.json();
      assert.equal(body.result?.isError, undefined, 'Public RAG unavailable. Start the backend and check PUBLIC_RAG_URL.');
      const references = body.result?.content ? JSON.parse(body.result.content[0].text) : undefined;
      const elapsedMs = performance.now() - before;
      assert.equal(response.status, 200);
      assert.equal(body.error, undefined);
      if (method === 'tools/call') {
        const mode = body.result._meta?.mode;
        assert.ok(['hybrid', 'bm25f'].includes(mode));
        report.method.modes[mode]++;
      }
      return { body, references, elapsedMs };
    };
    const search = query => rpc('tools/call', { name: 'reference_search', arguments: { query, topK: 3 } });
    assert.equal((await rpc('initialize', {})).body.result.protocolVersion, '2025-06-18');
    assert.deepEqual((await rpc('tools/list', {})).body.result.tools.map(tool => tool.name), ['reference_search']);
    for (const item of workload) {
      const { references } = await search(item.query);
      relevance.push({ id: item.id, expectedUrl: item.expectedUrl, actualUrls: references.map(reference => reference.url),
        top1: references[0]?.url === item.expectedUrl, top3: references.some(reference => reference.url === item.expectedUrl) });
    }
    for (const { query, expectedUrl } of regressionQueries) {
      const { references } = await search(query);
      regressions.push({ query, expectedUrl, actualUrls: references.map(reference => reference.url),
        top1: references[0]?.url === expectedUrl, top3: references.some(reference => reference.url === expectedUrl) });
    }
    for (const query of negativeQueries) {
      const { references } = await search(query);
      negatives.push({ query, actualUrls: references.map(reference => reference.url), empty: references.length === 0 });
    }
    report.topicHits = [...new Set(workload.map(item => item.topic))].map(topic => {
      const ids = workload.filter(item => item.topic === topic).map(item => item.id);
      const results = relevance.filter(item => ids.includes(item.id));
      return { topic, queries: results.length, top1: results.filter(item => item.top1).length, top3: results.filter(item => item.top3).length };
    });
    const batch = async (concurrency, count) => {
      let next = 0, top1Matches = 0;
      const samplesMs = new Array(count), failures = [];
      const before = performance.now();
      await Promise.all(Array.from({ length: concurrency }, async () => {
        for (;;) {
          const index = next++;
          if (index >= count) return;
          const item = workload[index % workload.length];
          try {
            const { references, elapsedMs } = await search(item.query);
            samplesMs[index] = elapsedMs;
            if (references[0]?.url === item.expectedUrl) top1Matches++;
          } catch (error) { failures.push({ index, queryId: item.id, message: error.message }); }
        }
      }));
      const elapsedSeconds = (performance.now() - before) / 1000;
      return { concurrency, requests: count, successes: count - failures.length, top1Matches, failures, elapsedSeconds,
        throughputPerSecond: (count - failures.length) / elapsedSeconds, latency: stats(samplesMs.filter(Number.isFinite)), samplesMs };
    };
    for (const concurrency of report.method.order) {
      const warmup = await batch(concurrency, report.method.warmupPerRound);
      assert.equal(warmup.failures.length, 0, 'Warmup must succeed before recording a round');
      const result = await batch(concurrency, requestsPerRound);
      rounds.push({ round: rounds.length + 1, ...result });
      console.log(JSON.stringify({ round: rounds.length, concurrency, requests: result.requests, failures: result.failures.length,
        throughputPerSecond: result.throughputPerSecond, p95Ms: result.latency.p95Ms, p99Ms: result.latency.p99Ms }));
    }
    report.summary = [1, 8].map(concurrency => {
      const selected = rounds.filter(round => round.concurrency === concurrency);
      const successes = selected.reduce((sum, round) => sum + round.successes, 0);
      return { concurrency, successes, failures: selected.reduce((sum, round) => sum + round.failures.length, 0),
        top1Matches: selected.reduce((sum, round) => sum + round.top1Matches, 0),
        throughputPerSecond: successes / selected.reduce((sum, round) => sum + round.elapsedSeconds, 0),
        latency: stats(selected.flatMap(round => round.samplesMs).filter(Number.isFinite)) };
    });
    report.protocolStatus = rounds.every(row => !row.failures.length) ? 'PASSED' : 'FAILED';
    report.retrievalStatus = [...relevance, ...regressions].every(row => row.top1) && negatives.every(row => row.empty) ? 'PASSED' : 'MISMATCH';
    report.status = report.protocolStatus === 'PASSED' && report.retrievalStatus === 'PASSED' ? 'PASSED' : 'FAILED';
  } catch (error) { report.status = 'FAILED'; report.error = error.message; }
  finally {
    clearTimeout(timer);
    if (child.connected) child.send('stop');
    try { if (child.exitCode === null) await once(child, 'exit', { signal: AbortSignal.timeout(5000) }); }
    catch { child.kill(); await once(child, 'exit'); }
    if (childError) report.serverStderr = childError;
  }
  const evidenceDirectory = join(root, 'docs/evidence');
  await mkdir(evidenceDirectory, { recursive: true });
  const name = 'mcp-http-' + runId + '.json';
  await writeFile(join(evidenceDirectory, name), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, evidence: relative(root, join(evidenceDirectory, name)), summary: report.summary,
    error: report.error, modes: report.method.modes, top1: relevance.filter(row => row.top1).length + '/' + workload.length,
    top3: relevance.filter(row => row.top3).length + '/' + workload.length,
    regressionTop1: regressions.filter(row => row.top1).length + '/' + regressionQueries.length,
    emptyNegatives: negatives.filter(row => row.empty).length + '/' + negativeQueries.length }, null, 2));
  if (report.status !== 'PASSED') process.exitCode = 1;
}
