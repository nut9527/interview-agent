import assert from 'node:assert/strict';
import test from 'node:test';
import { replayBudget, v3Budget } from './p0-v3-budget.mjs';

const report = v3Budget();

test('V3 重放 e01 按能力对齐路由，交接只去掉规则和等值副本，首轮保留目标列表', () => {
  assert.deepEqual(report.routing, [705,691,499,507,514,502]);
  assert.deepEqual(report.projected.map(p => p.targets), [56,0,0,0,0,0]);
  assert.deepEqual(report.projected.map(p => p.delta), [-572,-637,-676,-655,-652,-643]);
  assert.deepEqual(report.projected.flatMap(p => [p.ACTION,p.FINAL]),
    [7019,8302,7594,7592,7661,7746,8141,7948,8581,8118,9028,8808]);
  assert.deepEqual(report.rates.ACTION, { count:5, input:10775, bytes:40064 });
  assert.deepEqual(report.rates.FINAL, { count:3, input:5577, bytes:24278 });
});

test('同轨修复追加真实拒绝与反馈长度，取证关闭工具，未出站的修复只借长度', () => {
  assert.deepEqual(report.tails, { tools:2331, firstAction:2732, final:4613, lastAction:1595 });
  assert.deepEqual(report.repairBytes.baseline, [12175,27163,17306,32685]);
  assert.deepEqual(report.repairBytes.v3, [7420,12915,8292,13421]);
  assert.deepEqual(report.rates.ACTION_REPAIR, { count:2, input:5531, bytes:24147 });
  assert.deepEqual(report.rates.FINAL_REPAIR, { count:2, input:11751, bytes:51922 });
});

test('独立六轮对照逐笔释放预占，交换次序改变准入峰值，两种顺序均验证峰值恰够', () => {
  const { ordinary, first, last, both } = report;
  assert.deepEqual(ordinary.baseline, { requests:12, spent:54763, peak:78496 });
  assert.deepEqual(ordinary.v3, { requests:12, spent:27125, peak:37029 });
  for (const [s, n, spent, peak, reverse] of [
    [ordinary,12,81888,91792,105621], [first,14,97182,107086,120915],
    [last,15,103733,113637,128707], [both,16,114953,128456,143360],
  ]) {
    assert.equal(s.baseline.requests,n);
    assert.equal(s.v3.requests,n);
    assert.equal(s.baseline.spent + s.v3.spent,spent);
    assert.deepEqual(s.baselineFirst,{ requests:n*2, spent, peak });
    assert.deepEqual(s.v3First,{ requests:n*2, spent, peak:reverse });
  }
  assert.deepEqual(report.stress, { historical:27, base12:64000, v3Top12:30000, extra:8000, gap:29000,
    peak:187000, independent:{ cap:190000, limit:32, perArm:16 } });
});

test('次数不足提前拦截，少一个 Token 不出站，用量未知只保留当笔全额预占并停发', () => {
  const { perArm13, oneShort, unknownBaseline, unknownV3 } = report.interrupted;
  assert.deepEqual(perArm13, { count:3, spent:11621, held:0, finished:0,
    stop:{ reason:'ROUND_BUDGET', round:1, phase:'FINAL_REPAIR' } });
  assert.deepEqual(oneShort, { count:29, spent:101317, held:0, finished:1,
    stop:{ reason:'BUDGET', round:6, phase:'FINAL' } });
  const stop = { reason:'UNKNOWN', round:6, phase:'ACTION_REPAIR' };
  assert.deepEqual(unknownBaseline, { count:14, spent:58657, held:20818, finished:0, stop });
  assert.deepEqual(unknownV3, { count:29, spent:99247, held:11804, finished:1, stop });
});

test('单场余量和总次数都要满足，缺失回执不能继续或记为零消耗', () => {
  const c = { phase:'ACTION', round:1, bytes:1000, maxOutput:3000 };
  const limits = { cap:4512, perArm:12, limit:12 };
  assert.equal(replayBudget([[c]],{ ...limits, limit:11 }).count,0);
  assert.equal(replayBudget([[c]],{ ...limits, perArm:11 }).count,0);
  assert.equal(replayBudget([[c]],{ ...limits, cap:4511 }).held,0);
  assert.equal(replayBudget([[{ ...c, input:42, output:1, total:0 }]],limits).stop.reason,'UNKNOWN');
  assert.deepEqual(replayBudget([[c,c]],limits), { count:1, spent:0, held:4512, finished:0,
    stop:{ reason:'UNKNOWN', round:1, phase:'ACTION' } });
});
