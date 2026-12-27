import assert from 'node:assert/strict';
import test from 'node:test';
import { adjacent, history, stats, timeline } from './p2-history.mjs';

const plan = { model: 'mock', parallelism: 2 };
const time = n => new Date(n).toISOString();
const start = (id, n) => ({ id, kind: 'reserved', at: time(n), fingerprint: 'a'.repeat(64),
  batch: 'test', model: 'mock', version: 'v2', round: id });
const end = (id, n) => ({ id, kind: 'reported', at: time(n), batch: 'test', providerModel: 'mock',
  http: 200, finish: 'stop', input: 9, output: 1, tokens: 10, cached: 0, ms: 5 });

test('predecessor is the preceding reservation, including overlaps, ties and reversed round labels', () => {
  const rows = timeline([start(1, 0), end(1, 10), start(3, 10), start(2, 12), end(2, 19), end(3, 25)], plan);
  assert.deepEqual(rows.map(r => r.load), [1, 1, 2]);
  const edges = adjacent(rows, 'fingerprint');
  assert.deepEqual(edges.map(e => [e.row.round, e.startMs, e.afterReceiptMs]), [[3, 10, 0], [2, 2, -13]]);
  assert.equal(stats(rows).latencyMs.p95, 5);
});

test('unknown, duplicate, missing, over-capacity and inconsistent receipts fail closed', () => {
  const a = start(1, 0), b = end(1, 10);
  for (const events of [[a], [a, b, b], [a, a, b], [a, { ...b, kind: 'unknown' }],
    [a, { ...b, cached: undefined }], [a, { ...b, cached: 10 }], [a, { ...b, tokens: 8 }],
    [start(1, 12), b], [a, start(2, 1), start(3, 2)]]) assert.throws(() => timeline(events, plan));
});

test('hit ratio is weighted by input and p95 takes the nearest rank', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    ms: i + 1, input: i ? 1 : 81, hit: i ? 0 : 81, output: 7,
  }));
  const s = stats(rows);
  assert.equal(s.hitPct, 81);
  assert.equal(s.latencyMs.p95, 19);
  assert.equal(s.output, 140);
});

test('frozen claim ledger separates round one, exact repeats, order and non-review tasks', () => {
  const { total, otherTasks, v1, v2 } = history();
  assert.deepEqual([total.n, total.input, total.output, otherTasks.n], [402, 175229, 28262, 54]);
  assert.deepEqual([v2.primary.n, v2.primary.hit, v2.primary.input, v2.primary.latencyMs.p95], [162, 20224, 83070, 986]);
  assert.deepEqual(v2.held.hitsPerCall, { 128: 114 });
  assert.deepEqual(v2.heldBothAtCapacity.map(r => r.n), [52, 51]);
  assert.deepEqual([v2.sameFamily.n, v2.sameFamily.overlap], [135, 120]);
  assert.deepEqual(v2.repeats.map(r => r.hit), [768, 1785, 1785]);
  for (const version of [v1, v2]) {
    assert.equal(version.round3Before2, 1);
    assert.deepEqual(version.repeats.slice(1).map(r => r.gaps.overlap), [0, 5]);
  }
});
