import assert from 'node:assert/strict';
import test from 'node:test';
import { readArchived } from '../../../evidence-archive.mjs';
import { sha } from './p0-design.mjs';
import { combinedReport, fixReport, verifyFixOpening } from './p0-v3-fix-study.mjs';

test('两次单场保留全部成本，同一首笔和取证系统段，零忠实场不计算单位消耗', () => {
  const r = combinedReport();
  assert.deepEqual([r.cap,r.spent,r.held,r.remaining], [200000,61607,0,138393]);
  assert.deepEqual([r.observed.requests,r.observed.cacheReported,r.observed.repairs], [27,27,3]);
  assert.deepEqual([r.observed.cached,r.observed.uncached,r.observed.hitRatePct], [30592,23431,56.6277]);
  assert(r.sameOpening && r.sameActionSystem);
  assert.equal(r.planned, 2);
  assert.deepEqual(r.finished, { count:2, tokens:30803.5, uncached:11715.5 });
  assert.deepEqual(r.faithful, { count:0, tokens:null, uncached:null });
  assert.deepEqual(r.allClean, r.faithful);
});

// 复用历史 e01 回执在内存中覆盖完成、拒绝和未决三条路径，不作为修复版实测。
const protocol = sha('offline v3Fix');
const history = JSON.parse(readArchived('p0-prefix/v3.json.gz'));
const report = data => fixReport(data, 'v3Fix', protocol);
function fixture(name = 'v3Session') {
  const data = structuredClone(history[name]);
  data.plan.limits = { cap:110000, limit:16, perArm:16 };
  data.plan.protocol = protocol;
  data.plan.variant = 'SESSION_PREFIX_V3';
  for (const s of data.row.rounds) for (const e of s.ledger) e.layout = data.plan.variant;
  return data;
}

test('第二场要求首场结算与归档逐笔一致，拒绝错位和未决回执', () => {
  const prior = JSON.parse(readArchived('p0-prefix/v3-fix.json.gz'));
  verifyFixOpening(prior);
  for (const change of [d => d.calls.pop(), d => d.calls.reverse(), d => d.calls[0].request = sha('changed'),
    d => d.calls[0].unknown = 'UNKNOWN', d => d.plan.source = sha('new'), d => d.row.status = 'FAILED']) {
    const changed = structuredClone(prior);
    change(changed);
    assert.throws(() => verifyFixOpening(changed), /receipts do not match/);
  }
});

test('第二场独立核算九万额度，拒绝混用第一场限额', () => {
  const data = fixture('v3Final');
  assert.throws(() => fixReport(data, 'v3Grounded', protocol));
  data.plan.limits.cap = 90000;
  assert.throws(() => report(data));
  assert.throws(() => fixReport(data, 'other', protocol));
  const r = fixReport(data, 'v3Grounded', protocol);
  assert.deepEqual(r.remaining, { requests:3, tokens:31736 });
  assert.deepEqual(r.budget, { count:13, spent:58264, held:0, unknown:0 });
});

test('单场六轮输入加权，末三轮和修复消耗单列', () => {
  const r = report(fixture('v3Final'));
  assert.deepEqual(r.budget, { count:13, spent:58264, held:0, unknown:0 });
  assert.deepEqual(r.remaining, { requests:3, tokens:51736 });
  assert.deepEqual(r.perFinished, { tokens:58264, uncached:18953 });
  assert.deepEqual([r.wholeHitRatePct,r.bands['4-6'].hitRatePct], [65.5707,61.9625]);
  assert.deepEqual([r.sentRounds,r.repairRounds,r.repairRoundPct,r.repairCost.tokens], [6,1,16.6667,3021]);
  assert(r.complete && r.evidence.summary);
});

test('首轮失败保留两次拒绝，未决只扣预占，均不报整场命中', () => {
  const data = fixture();
  const failed = report(data);
  assert.deepEqual(failed.rejectionsByCall.map(r => [r.call,r.reason,r.fieldPath,r.repaired]),
    [[1,'INVALID_VALUE','$',false],[2,'INVALID_VALUE','$',true]]);
  assert.deepEqual([failed.wholeHitRatePct,failed.perFinished.tokens,failed.repairRoundPct], [null,null,100]);
  assert.equal(failed.repairCost.tokens, 2185);
  assert.equal(failed.budget.spent, 4514);
  delete data.row;
  const [first] = data.calls;
  for (const key of ['input','output','total','cached','uncached','phase','round','change']) delete first[key];
  first.unknown = 'UNKNOWN';
  assert.throws(() => report(data));
  data.calls = [first];
  const interrupted = report(data);
  const held = first.bytes + 512 + first.maxOutput;
  assert.deepEqual(interrupted.budget, { count:1, spent:0, held, unknown:1 });
  assert.deepEqual(interrupted.remaining, { requests:15, tokens:110000 - held });
  assert.equal(interrupted.wholeHitRatePct, null);
});

test('拒绝模拟、协议漂移、改额、改版、换题或篡改首答', () => {
  for (const change of [d => d.plan.real = false, d => d.plan.protocol = sha('different'),
    d => d.plan.limits.cap++, d => d.plan.limits.limit++, d => d.plan.limits.perArm++,
    d => d.plan.variant = 'FINAL_PREFIX', d => d.plan.run = ['e02'],
    d => d.row.rounds[0].answer = d.row.answer = '替换后的作答']) {
    const data = fixture();
    change(data);
    assert.throws(() => report(data));
  }
});
