import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheStats, checkBaseline } from '../../../p0-cache-stats.mjs';

const call = (phase, round = 1, cached = 8, uncached = 2) =>
  ({ phase, round, input: cached + uncached, output: 1, total: cached + uncached + 1, cached, uncached });
const row = (...calls) => ({ status: 'SUCCEEDED', attempts: calls.length, calls, elapsedMs: 100 });

test('冻结 12 场新版六轮归档，未标阶段不根据顺序或修复次数反推', () => {
  const stats = checkBaseline();
  assert.equal(stats.byPhase.UNKNOWN.requests, 154);
  assert.equal(stats.total.hitRatePct, 59.6807);
  assert.equal(stats.bands['4-6'].hitRatePct, 50.3668);
  assert.deepEqual(stats.perFinished, { tokens: 57695, uncached: 21979 });
  assert.deepEqual(stats.perFaithful, { tokens: 173084, uncached: 65937 });
  assert.equal(stats.p95Ms, 28173);
});

test('Token 加权，失败中的工具请求和修复照计，单轮记忆按第 1 轮统计', () => {
  const failed = {
    ...row(call('ACTION'), call('ACTION_TOOL'), call('FINAL'), call('ACTION', 2),
      call('ACTION_REPAIR', 2), call('FINAL', 2), call('FINAL_REPAIR', 2, 0, 90)),
    rounds: [{ round: 1, attempts: 3 }, { round: 2, attempts: 4 }], status: 'FAILED', elapsedMs: 900,
  };
  const stats = cacheStats([failed, row(call('ACTION'), call('FINAL'))], 1);
  assert.equal(stats.p95Ms, 900);
  assert.equal(stats.byRound[1].requests, 5);
  assert.equal(stats.byRoundPhase[2].FINAL_REPAIR.uncached, 90);
  assert.equal(stats.byPhase.FINAL.requests, 3);
  assert.equal(stats.byPhase.ACTION_TOOL.requests, 1);
  assert.equal(stats.byPhase.ACTION_REPAIR.requests, 1);
  assert.equal(stats.bands['2-3'].hitRatePct, 20);
  assert.equal(stats.bands['4-6'].hitRatePct, null);
  assert.deepEqual(stats.perFinished, { tokens: 179, uncached: 106 });
  assert.deepEqual(stats.perFaithful, stats.perFinished);
});

test('总用量与缓存拆分独立核算，缺失和矛盾不给节省结论', () => {
  const good = call('ACTION');
  const partial = row(good, { ...good, cached: null }, { ...good, uncached: 1 }, { ...good, cached: -1 });
  const stats = cacheStats([partial], 1);
  assert.equal(stats.total.cacheMissing, 1);
  assert.equal(stats.total.cacheInvalid, 2);
  assert.equal(stats.total.hitRatePct, 80);
  assert.deepEqual(stats.perFaithful, { tokens: 44, uncached: null });
  const unknown = cacheStats([row({}, { ...good, total: 1 }, { ...good, output: -1 }), partial]);
  assert.equal(unknown.total.usageMissing, 1);
  assert.equal(unknown.total.usageInvalid, 2);
  assert.equal(unknown.total.input, 40);
  assert.deepEqual(unknown.perFinished, { tokens: null, uncached: null });
});

test('零完成、零忠实、没有回执都不输出摊销收益，P95 使用整场最近秩', () => {
  const failed = { ...row(call('ACTION')), status: 'FAILED' };
  const stats = cacheStats([failed], 0);
  assert.deepEqual(stats.perFinished, { tokens: null, uncached: null });
  assert.deepEqual(stats.perFaithful, stats.perFinished);
  assert.deepEqual(cacheStats([row()]).perFinished, { tokens: null, uncached: null });
  assert.equal(cacheStats([]).p95Ms, null);
  assert.equal(cacheStats([]).total.hitRatePct, null);
  assert.equal(cacheStats(Array.from({ length: 20 }, (_, i) => ({ ...failed, elapsedMs: 20 - i }))).p95Ms, 19);
  assert.throws(() => cacheStats([failed], 1));
});

test('缺少或多出尝试、轮次错位、错标阶段时拒绝统计', () => {
  for (const edit of [
    r => r.attempts++,
    r => r.rounds[0].attempts--,
    r => r.rounds[0].attempts++,
    r => r.rounds[0].round++,
    r => r.calls[0].round++,
    r => r.calls[0].phase = 'OTHER',
    r => delete r.calls[0].phase,
  ]) {
    const data = { ...row(call('ACTION')), rounds: [{ round: 1, attempts: 1 }] };
    edit(data);
    assert.throws(() => cacheStats([data]));
  }
});
