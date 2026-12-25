import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { report, stats, summarize } from './phase4-report.mjs';

test('nearest rank uses actual finite timings including zero', () => {
  assert.deepEqual(stats([null, null]), { count: 0, p50: null, p95: null, max: null });
  assert.deepEqual(stats([NaN, null, 7, 0]), { count: 2, p50: 0, p95: 7, max: 7 });
  assert.equal(stats(Array.from({ length: 20 }, (_, n) => 20 - n)).p95, 19);
});

const ok = { id: 'a', status: 'SUCCEEDED', sessions: 1, commits: 1, queue_ms: 120, execution_ms: 40, http_ms: 10 };
const expired = { id: 'b', status: 'EXPIRED', commits: 0, queue_ms: null, execution_ms: null, http_ms: 21 };

test('all requests count towards acceptance, only successes count towards throughput and success latency', () => {
  const r = summarize([ok, expired], 2);
  assert.equal(r.submitted, 2);
  assert.equal(r.acceptHttpMs.count, 2);
  assert.equal(r.succeeded, 1);
  assert.equal(r.expired, 1);
  assert.equal(r.neverStarted, 1);
  assert.equal(r.completedPerSecond, .5);
  assert.equal(r.successMs.queue.count, 1);
  assert.equal(r.successMs.execution.p95, 40);
});

test('reject duplicate rows, duplicate commits, phantom timings and cancelled commits', () => {
  assert.throws(() => summarize([ok, ok]));
  assert.throws(() => summarize([{ ...ok, commits: 2 }]));
  assert.throws(() => summarize([{ ...expired, execution_ms: 0 }]));
  assert.throws(() => summarize([{ ...expired, status: 'CANCELLED', commits: 1 }]));
});

const dir = new URL('../docs/evidence/phase4/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8').trim();

test('live fault evidence accounts for every test, cancellation, expiry and shared command', () => {
  const passed = new Set();
  for (const file of ['faults', 'duplicates']) {
    const result = JSON.parse(read(file + '.json'));
    assert.equal(result.passed, true);
    assert(result.cleanup.every(item => item.removed));
    for (const item of result.tests) {
      assert(item.passed);
      passed.add(item.name);
    }
    for (const line of read(file + '.jsonl').split(/\r?\n/)) {
      const { test, runs, replay } = JSON.parse(line);
      assert(passed.has(test));
      summarize(runs);
      if (file === 'duplicates') {
        assert.equal(replay.requests, 8);
        assert.equal(replay.distinctRunIds, 1);
        assert.equal(replay.dailyUnits, 3);
        assert.equal(runs.length, 1);
        assert.equal(runs[0].commits, 1);
      }
      if (test.startsWith('queuedCancellation')) {
        assert.deepEqual(runs.map(r => r.status).sort(), ['CANCELLED', 'EXPIRED']);
        assert(runs.every(r => r.queue_ms == null && r.model_attempts === 0));
      }
    }
  }
  assert.equal(passed.size, 13);
});

test('recompute cohorts from archived samples without pooling warmups or recovery', () => {
  const result = report(fileURLToPath(dir));
  for (const key of ['batch1', 'batch8']) {
    assert.equal(result[key].submitted, 36);
    assert.equal(result[key].meterScope.submitted, 59);
  }
  assert.equal(result.takeover.succeeded, 1);
  assert.equal(result['takeover-final'].succeeded, 0);
});
