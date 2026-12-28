import assert from 'node:assert/strict';
import test from 'node:test';
import { readArchived } from '../../../evidence-archive.mjs';
import { sha } from './p0-design.mjs';
import { pairRetryReport } from '../../../p0-pair-retry-study.mjs';
import { minimumToFinish } from './p0-prefix.mjs';
import { archived } from '../../../p0-prefix-study.mjs';

const prior = JSON.parse(readArchived('p0-prefix/pair.json.gz')).pairFinal;
const { data:history } = archived(false, 'recovery');
const protocol = sha('retry-test');

// 只借用已登记的三条 e01 轨迹，在内存中换成重开协议的时间、布局和限额。
function arm(batch, second = false) {
  const { calls, ...row } = structuredClone(history.rows.find(r => r.batch === batch));
  const variant = second ? 'SESSION_PREFIX' : 'FINAL_PREFIX';
  const started = new Date(Date.parse(prior.plan.started) + (second ? 120000 : 60000)).toISOString();
  const plan = { ...prior.plan, protocol, started, variant, limits:{ cap:180000, limit:32, perArm:13 } };
  for (const r of row.rounds) for (const e of r.ledger) e.layout = variant;
  for (const c of calls) if (c.unknown) c.unknown = 'UNKNOWN';
  return { plan, row, calls };
}
const pair = () => ({ pairFinalRetry:arm('prefixLegacy'), pairSessionRetry:arm('prefixFinalRecovery',true) });

test('实测第六轮修复在出站前被拦截，保留首场开销和两笔已结算的首轮修复', () => {
  const data = JSON.parse(readArchived('p0-prefix/pair-retry.json.gz'));
  const result = pairRetryReport(data, data.pairFinalRetry.plan.protocol);
  const { arms:{ pairFinalRetry:a, pairSessionRetry:b }, baselineAll } = result;
  assert.deepEqual(result.retryBudget, { count:13, spent:58648, held:0, unknown:0 });
  assert.deepEqual(result.budget, { count:19, spent:82119, held:0, unknown:0 });
  assert.deepEqual(a.stop, { reason:'BUDGET', round:6, phase:'ACTION', required:20651 });
  assert.deepEqual([a.rounds,a.sentRounds,a.repairRounds,a.rejections], [5,6,1,3]);
  assert.equal(a.unfinished[0].repairs, 0);
  const { cached, input, cacheReported, repairs, byPhase } = a.observed;
  assert.deepEqual([cached,input,cacheReported,repairs], [37376,55442,13,2]);
  assert.equal(byPhase.ACTION_REPAIR.tokens + byPhase.FINAL_REPAIR.tokens, 9502);
  assert.deepEqual([b.started,result.complete,result.matchedRounds,baselineAll.finished], [false,false,null,0]);
  assert.deepEqual(baselineAll.perFinished, { tokens:null, uncached:null });
});

test('重开实测只比较相邻轮首次取证，拆分用户历史与其余消息字节，包含末轮未提交的首笔', () => {
  const data = JSON.parse(readArchived('p0-prefix/pair-retry.json.gz'));
  const { rounds,delta3To6 } = pairRetryReport(data, data.pairFinalRetry.plan.protocol).lateActionGrowth;
  assert.deepEqual(rounds.map(r => [r.round,r.input,r.cached,r.uncached,r.messageBytes]), [
    [1,2986,2688,298,9300], [2,3373,2560,813,10963], [3,3301,2176,1125,10629],
    [4,3659,2048,1611,12178], [5,4044,2048,1996,13838], [6,4394,2048,2346,15401],
  ]);
  assert.equal(rounds[0].prefixBytes, null);
  assert.deepEqual(rounds[2].firstChange, [0,'system','message']);
  assert.equal(rounds[2].prefixBytes, 0);
  for (const r of rounds.slice(3)) {
    assert.deepEqual(r.firstChange, [1,'user','agentCheckpoint']);
    assert.equal(r.prefixBytes, 4668);
    assert.equal(r.prefixBytes + r.suffixBytes, r.messageBytes);
  }
  assert.deepEqual(delta3To6, { input:1093, cached:-128, uncached:1221, messageBytes:4772,
    untrustedEvidenceBytes:2639, turnBytes:2160, otherBytes:-27 });
});

test('取证用量未知、轮次不足或未取得逐轮记录时不推算增量', () => {
  const retry = arm('prefixFinal');
  const growth = () => pairRetryReport({ pairFinalRetry:retry }, protocol).lateActionGrowth;
  const { rounds,delta3To6 } = growth();
  assert.equal(rounds.length, 1);
  assert.deepEqual([rounds[0].input,rounds[0].cached,rounds[0].uncached,delta3To6], [null,null,null,null]);
  delete retry.row;
  assert.equal(growth(), null);
});

test('按脱敏轨迹离线回放整场次数检查，最早可在首轮生成修复前停发', () => {
  const { plan,calls } = JSON.parse(readArchived('p0-prefix/pair-retry.json.gz')).pairFinalRetry;
  const index = calls.findIndex(({ round,phase }, i) =>
    plan.limits.perArm - i < minimumToFinish(round, phase.startsWith('FINAL')));
  assert.equal(index, 3);
  assert.equal(calls.slice(index).reduce((sum,c) => sum + c.total, 0), 47027);
  const { attempt,round,phase,bytes,maxOutput } = calls[index];
  const stop = { reason:'ROUND_BUDGET', caseId:'e01', attempt, round, phase,
    requestBytes:bytes, maxOutputTokens:maxOutput };
  const data = { pairFinalRetry:{ plan, calls:calls.slice(0,index), stop } };
  const replay = () => pairRetryReport(data, plan.protocol);
  assert.deepEqual(replay().retryBudget, { count:3, spent:11621, held:0, unknown:0 });
  stop.round = 2;
  assert.throws(replay);
});

test('新增两臂独立比较，六笔历史只在总账和基线摊销中各计一次', () => {
  const data = pair();
  const result = pairRetryReport(data, protocol);
  const { priorBudget, retryBudget, budget, arms, baselineAll:b } = result;
  assert(result.complete && result.matchedRounds === 6);
  assert.deepEqual(priorBudget, { count:6, spent:23471, held:0, unknown:0 });
  assert.deepEqual(retryBudget, { count:25, spent:113613, held:0, unknown:0 });
  assert.deepEqual(budget, { count:31, spent:137084, held:0, unknown:0 });
  assert.deepEqual(arms.pairFinalRetry.perFinished, { tokens:58850, uncached:24520 });
  assert.deepEqual(arms.pairSessionRetry.perFinished, { tokens:54763, uncached:19192 });
  assert.deepEqual([b.sessions,b.finished,b.failed,b.sentRounds,b.repairRounds,b.repairRoundPct], [2,1,1,9,2,22.2222]);
  assert.deepEqual(b.perFinished, { tokens:82321, uncached:31120 });
  assert.deepEqual(b.rejectedByKind, { action:2, validation:0 });
  assert.equal(b.observed.byPhase.ACTION_REPAIR.tokens, 3012 + 3018);
  assert.equal(b.observed.requests, 19);
  assert.equal(b.bands['1'].tokens + b.bands['2-6'].tokens, b.observed.tokens);
  assert.equal(b.bands['4-6'].tokens, arms.pairFinalRetry.bands['4-6'].tokens);
  assert.deepEqual(pairRetryReport(data, protocol), result);
});

test('重开再次中断则合并旧账、保留预占，不得取得完成场摊销或继续第二臂', () => {
  const pairFinalRetry = arm('prefixFinal');
  const { budget, arms, baselineAll:b } = pairRetryReport({ pairFinalRetry }, protocol);
  assert.deepEqual(budget, { count:7, spent:23471, held:15286, unknown:1 });
  assert.equal(arms.pairSessionRetry.started, false);
  assert.equal(b.finished, 0);
  assert.equal(b.observed.unknown, 1);
  assert.deepEqual(b.perFinished, { tokens:null, uncached:null });
  assert.throws(() => pairRetryReport({ ...pair(), pairFinalRetry }, protocol), /incomplete first arm/);
});

test('新候选中断时前四轮匹配，保留实际出站的未完成轮和独立的首场成本', () => {
  const data = pair(), saved = JSON.parse(readArchived('p0-prefix/session.json.gz'));
  data.pairSessionRetry = { ...saved, plan:data.pairSessionRetry.plan, stop:{ ...saved.stop, reason:'TLS_PREFLIGHT' } };
  const result = pairRetryReport(data, protocol), b = result.arms.pairSessionRetry;
  assert(!result.complete && result.matchedRounds === 4);
  assert.deepEqual(result.budget, { count:30, spent:115122, held:0, unknown:0 });
  assert.equal(b.unfinished[0].tokens, 2482);
  assert.equal(b.repairRoundPct, 40);
  assert.equal(b.perFinished.tokens, null);
  assert.equal(result.baselineAll.perFinished.tokens, 82321);
});

test('累计预占同时计入旧六笔及重开首臂，恰好到上限可以保留，多一 Token 拒绝', () => {
  const data = { pairFinalRetry:arm('prefixLegacy'), pairSessionRetry:arm('prefixFinal',true) };
  const [last] = data.pairSessionRetry.calls;
  last.bytes = 180000 - 23471 - 58850 - 3512;
  const { budget } = pairRetryReport(data, protocol);
  assert.equal(budget.spent + budget.held, 180000);
  last.bytes++;
  assert.throws(() => pairRetryReport(data, protocol), /budget exhausted/);
});

test('每场最多 13 笔，不得借用另一场的余量，含原场总数不得超过 32', () => {
  const data = pair();
  const append = arm => {
    delete arm.row;
    arm.calls.push({ ...arm.calls[0], attempt:sha(arm.plan.variant + arm.calls.length) });
  };
  append(data.pairSessionRetry);
  const result = pairRetryReport(data, protocol);
  assert.equal(result.budget.count, 32);
  assert.equal(result.arms.pairSessionRetry.repairRoundPct, null);
  data.pairFinalRetry = arm('prefixFinalRecovery');
  data.pairSessionRetry = arm('prefixLegacy',true);
  append(data.pairSessionRetry);
  assert.throws(() => pairRetryReport(data, protocol), /budget exhausted/);
  const first = arm('prefixLegacy');
  append(first);
  assert.throws(() => pairRetryReport({ pairFinalRetry:first }, protocol), /budget exhausted/);
});

test('旧场出站和拦截编号均不可复用，拒绝提前启动、换协议、改构建和换限额', () => {
  for (const change of [
    a => a.calls[0].attempt = prior.calls[0].attempt,
    (a,b) => b.calls[0].attempt = prior.stop.attempt,
    (a,b) => b.calls[0].attempt = a.calls[0].attempt,
    a => a.plan.started = prior.plan.started,
    a => a.plan.protocol = prior.plan.protocol,
    (a,b) => a.plan.source = b.plan.source = sha('wrong build'),
    a => a.plan.limits.perArm = 16,
    (a,b) => b.plan.limits.cap++,
  ]) {
    const data = pair();
    change(data.pairFinalRetry, data.pairSessionRetry);
    assert.throws(() => pairRetryReport(data, protocol));
  }
});
