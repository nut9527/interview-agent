import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { amortized, costs, summarizeWaves } from './p1-runtime.mjs';

const sample = JSON.parse(readFileSync(new URL('../docs/evidence/p1-waves.json', import.meta.url)));
test('按任务重算同序并发波次，领取前排队包含发布，SSE 单列', () => {
  const rows = summarizeWaves(sample);
  assert.equal(sample.delayMs, 600);
  assert.deepEqual(rows.map(r => r.submitted), [1, 4, 8, 12, 1, 4, 8, 12]);
  assert(rows.every(r => r.submitted === r.succeeded && !r.unknown && !r.tools && !r.neverStarted
    && r.providerSends === r.submitted * 2));
  for (const [i, row] of rows.entries()) {
    assert.equal(row.endToEnd, Math.max(...sample.waves[i].runs.map(r => r.total_ms)));
    assert(row.sse > 0 && row.model >= sample.delayMs);
  }
});
test('重复任务、漏记 SSE、零提交或错误分段都拒绝计入正常组', () => {
  for (const change of [{ id: sample.waves[0].runs[0].id }, { sse_ms: null }, { commits: 0 }, { queue_ms: -1 }]) {
    const copy = structuredClone(sample);
    Object.assign(copy.waves[1].runs[0], change);
    assert.throws(() => summarizeWaves(copy));
  }
});
test('计入失败消耗，单列共同完成场次和独立盲评；未知与零完成不记零成本', () => {
  const { rows, blind } = costs();
  assert.deepEqual(rows.map(r => [r.all.completed, r.all.tokens, r.common.completed]),
    [[12, 98818.9, 6], [11, 105290.4, 6]]);
  assert.deepEqual(rows.map(r => r.phases.FINAL_REPAIR), [145392, 148375]);
  assert.deepEqual(blind, { requests: 153, tokens: 239587, unknown: 0 });
  const total = { tokens: 45, requests: 2, cacheReported: 1, output: 10, unknownUsage: 0 };
  assert.deepEqual(amortized(total, 1), { completed: 1, attempts: 2, unknown: 0, tokens: 45, miss: null, output: 10 });
  assert.equal(amortized(total, 0).tokens, null);
  assert.equal(amortized({ ...total, unknownUsage: 1 }, 1).output, null);
});
