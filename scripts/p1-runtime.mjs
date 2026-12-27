// 在本机重算分进程测试与历史费用口径。测试任务标识仅用于去重，无账号、问题、命令或日志正文。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarizeCache } from './cache-stats.mjs';
import { stats, summarize } from './phase4-report.mjs';

export function readWaves(dir) {
  const load = name => readFileSync(join(dir, name), 'utf8');
  const raw = JSON.parse(load('split-runtime-load.json'));
  const observations = load('observations.jsonl').trim().split(/\r?\n/).map(JSON.parse);
  const selected = observations.filter(row => /^wave-[12]-(1|4|8|12)$/.test(row.group));
  return { delayMs: raw.waveFinalDelayMs, waves: selected.map(({ group, runs }) => {
    const { peakProviderCalls: peak, elapsedSeconds: seconds, providerSends } = raw[group];
    const fields = ['status', 'commits', 'sessions', 'error_code', 'http_ms', 'publish_ms', 'queue_ms',
      'execution_ms', 'model_ms', 'total_ms', 'sse_ms', 'tool_executions', 'model_attempts', 'unknown_attempts'];
    return { group, peak, seconds, providerSends, runs: runs.map(r => ({
      id: createHash('sha256').update(r.id).digest('hex').slice(0, 16),
      ...Object.fromEntries(fields.map(k => [k, r[k]])),
    })) };
  }) };
}
export function summarizeWaves({ delayMs, waves }) {
  assert(Number.isInteger(delayMs) && delayMs >= 100 && delayMs <= 1500);
  assert.equal(waves.length, 8);
  const ids = new Set();
  return waves.map(({ group, peak, seconds, providerSends, runs }, i) => {
    const workers = i < 4 ? 1 : 2, size = [1, 4, 8, 12][i % 4];
    assert.equal(group, 'wave-' + workers + '-' + size);
    assert.equal(runs.length, size);
    assert(peak > 0 && peak <= workers * 2 && peak <= size && seconds > 0);
    for (const r of runs) {
      assert(r.id && !ids.has(r.id));
      ids.add(r.id);
      if (r.status === 'SUCCEEDED') {
        for (const field of ['http_ms', 'publish_ms', 'queue_ms', 'execution_ms', 'model_ms', 'total_ms', 'sse_ms'])
          assert(Number.isFinite(r[field]) && r[field] >= 0, 'Missing or invalid ' + field);
        assert(Math.abs(r.total_ms - r.queue_ms - r.execution_ms) < .01);
      }
    }
    assert.equal(runs.reduce((sum, r) => sum + r.model_attempts, 0), providerSends);
    const { submitted, succeeded, expired, neverStarted, successMs } = summarize(runs, seconds);
    const success = runs.filter(r => r.status === 'SUCCEEDED');
    const count = status => runs.filter(r => r.status === status).length;
    return { workers, submitted, succeeded, expired, neverStarted, cancelled: count('CANCELLED'), failed: count('FAILED'),
      unknown: runs.reduce((n, r) => n + r.unknown_attempts, 0),
      tools: runs.reduce((n, r) => n + r.tool_executions, 0),
      peak, providerSends, wallMs: Math.round(seconds * 1000),
      http: stats(success.map(r => r.http_ms)).p95, sse: stats(success.map(r => r.sse_ms)).p95,
      ...Object.fromEntries(Object.entries(successMs).map(([k, v]) => [k, v.p95])) };
  });
}

// 计入中断场、重试和修复。盲评按全批单列，不把混有首答的评审费用均摊到六轮面试。
export function amortized(total, completed) {
  const avg = n => completed > 0 && !total.unknownUsage ? Number((n / completed).toFixed(1)) : null;
  return { completed, attempts: total.requests, unknown: total.unknownUsage,
    tokens: avg(total.tokens), miss: total.cacheReported === total.requests ? avg(total.cacheMiss) : null,
    output: avg(total.output) };
}
export function costs() {
  const { formal, blind } = summarizeCache();
  const rows = Object.entries(formal).map(([version, { dialogues: d }]) => {
    const phases = { opening: d.round[0].tokens };
    for (const byPhase of Object.values(d.phaseByRound)) {
      for (const [key, usage] of Object.entries(byPhase)) phases[key] = (phases[key] ?? 0) + usage.tokens;
    }
    assert.equal(Object.values(phases).reduce((a, b) => a + b, 0), d.total.tokens);
    return { version, planned: d.sessions, all: amortized(d.total, d.completed),
      common: amortized(d.commonComplete.total, d.commonComplete.sessions), phases };
  });
  return { rows, blind: { requests: blind.requests, tokens: blind.tokens, unknown: blind.unknownUsage } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  const sample = dir ? readWaves(dir) : JSON.parse(readFileSync(new URL('../docs/evidence/p1-waves.json', import.meta.url)));
  console.table(summarizeWaves(sample));
  console.log(JSON.stringify(costs()));
}
