import assert from 'node:assert/strict';
import test from 'node:test';
import { envelope, sessionMetrics, sessionPlan } from './p0-session-plan.mjs';

test('逐笔释放预占，峰值可能出现在中间，未知用量不得当成零', () => {
  const call = { input:900, output:100, total:1000, bytes:4000, maxOutput:3000 };
  const large = { ...call, bytes:15000 };
  assert.deepEqual(envelope([call,large,call]), { requests:3, spent:3000, peak:19512 });
  assert.equal(envelope([large,call,call]).peak, 18512);
  assert.throws(() => envelope([call,{ ...large, total:undefined }]));
});

test('同轮双修复只计一轮，工具续轮不算修复，失败也计入每完成场消耗', () => {
  function row(status, phases) {
    const rounds = phases.map((steps,i) => ({ round:i+1, attempts:steps.length }));
    const calls = phases.flatMap((steps,i) => steps.map(phase =>
      ({ phase, round:i+1, input:100, output:20, total:120, cached:60, uncached:40 })));
    return { status, elapsedMs:1, attempts:calls.length, calls, rounds, rejections:[] };
  }
  const failed = row('FAILED',[['ACTION','ACTION_REPAIR','FINAL','FINAL_REPAIR']]);
  failed.rejections = [{ call:1 },{ call:3 }];
  assert.equal(sessionMetrics([failed]).perFinished.tokens, null);
  const done = row('SUCCEEDED',[['ACTION','ACTION_TOOL','FINAL'],...Array(5).fill(['ACTION','FINAL'])]);
  const metrics = sessionMetrics([failed,done]);
  assert.equal(metrics.repairRatePct, 14.29);
  assert.equal(metrics.rejected, 1);
  assert.deepEqual(metrics.perFinished, { tokens:2040, uncached:680 });
});

test('同题归档和修复版估算分账，次序改变准入额度，未出站的修复只记拒绝', () => {
  const plan = sessionPlan();
  assert.deepEqual(plan.baseline, { requests:12, spent:54763, peak:78496 });
  assert.deepEqual(plan.ordinary.candidate, { requests:12, spent:27471, peak:37458 });
  assert.deepEqual(plan.repaired.candidate, { requests:15, spent:34603, peak:44590 });
  const { baselineFirst, candidateFirst } = plan.repaired;
  assert.equal(baselineFirst.spent, candidateFirst.spent);
  assert.equal(baselineFirst.peak, 99353);
  assert.equal(candidateFirst.peak, 113099);
  assert.equal(plan.measured.v1.repaired, 2);
  assert.equal(plan.measured.v1.rejected, 3);
  assert.equal(plan.measured.v1.perFinished.tokens, null);
  assert.equal(plan.stress.pairPeak, 178000);
  assert.equal(plan.past.tools, 0);
});
