import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readArchived } from '../../../evidence-archive.mjs';
import { sha } from './p0-design.mjs';
import { archived } from '../../../p0-prefix-study.mjs';
import { cardsFor } from '../../../p0-fidelity.mjs';
import { reviewV3, v3Report } from './p0-v3-study.mjs';

// 仅用历史 e01 在内存中构造完成、校验拒绝和中断路径，数据不作为 V3 实测结果。
const source = archived(false,'recovery').data;
const protocol = sha('v3 offline');
function arm(batch, second = false) {
  const { calls, ...row } = structuredClone(source.rows.find(r => r.batch === batch));
  const variant = second ? 'SESSION_PREFIX_V3' : 'FINAL_PREFIX';
  const plan = { ...source.plans.prefixFinal, variant, protocol, limits:{ cap:190000, limit:32, perArm:16 },
    started:source.plans[second ? 'prefixFinalRecovery' : 'prefixFinal'].started };
  for (const r of row.rounds) for (const e of r.ledger) e.layout = variant;
  for (const c of calls) if (c.unknown) c.unknown = 'UNKNOWN';
  return { plan, row, calls };
}
const pair = () => ({ v3Final:arm('prefixFinalRecovery'), v3Session:arm('prefixLegacy',true) });
const report = data => v3Report(data, protocol);

test('真实对照只提交一场，失败取证保留两笔与拒绝分类，双评不给空白场计分', () => {
  const data = JSON.parse(readArchived('p0-prefix/v3.json.gz'));
  const reviews = JSON.parse(readFileSync(new URL('../../../../docs/evidence/p0-prefix/reviews-v3.json',import.meta.url)));
  const result = v3Report(data);
  const { v3Final:a, v3Session:b } = result.arms;
  assert.deepEqual(result.sessions, { planned:2, started:2, finished:1, completionPct:50 });
  assert.deepEqual(result.budget, { count:15, spent:62778, held:0, unknown:0 });
  assert.deepEqual(result.remaining, { requests:17, tokens:127222 });
  assert.deepEqual(result.perFinished, { tokens:62778, uncached:22204 });
  assert.deepEqual([a.wholeHitRatePct,b.wholeHitRatePct], [65.5707,null]);
  assert.deepEqual([a.repairRoundPct,b.repairRoundPct], [16.6667,100]);
  assert.deepEqual([a.firstAction.uncached,b.firstAction.uncached], [1333,3251]);
  assert.deepEqual([a.repairCost.tokens,b.repairCost.tokens], [3021,2185]);
  assert.equal(a.rejectionsByCall[0].detail,'FACT_SHAPE');
  assert.deepEqual(b.rejectionsByCall.map(e => [e.call,e.reason,e.fieldPath,e.repaired]),
    [[1,'INVALID_VALUE','$',false],[2,'INVALID_VALUE','$',true]]);
  assert.equal(b.error,'MODEL_ACTION_INVALID');
  assert.deepEqual(b.perFinished, { tokens:null, uncached:null });
  const [initial,repair] = data.v3Session.calls;
  assert.deepEqual(initial.trace.parts.slice(0,-1),repair.trace.parts.slice(0,-3));
  assert.equal(repair.trace.parts.at(-2).bytes,1818);
  const { agreement,results } = reviewV3(data,reviews);
  assert.deepEqual(Object.keys(results),['v3Final']);
  assert.equal(agreement.summary,0);
  const s = results.v3Final.scores;
  assert.deepEqual([s.firstHit,s.stale,s.feedback,s.next,s.summary,s.faithful,s.allClean],[1,0,1,1,1,0,0]);
});

test('评审只看已提交的匿名内容，反馈、问句与总结风险按并集合并，首问方向取交集', () => {
  const data = pair();
  const labels = Object.values(data).map(({row}) => {
    const [item] = cardsFor({ rows:[row] });
    assert(!JSON.stringify(item).includes(row.batch));
    return { card:item.card, feedback:[], next:[], repeat:[], stale:[], summary:false,
      useful:true, goal:'DEDUP_AFTER', note:'模拟标签' };
  });
  const other = structuredClone(labels);
  other[0].next.push(3);
  other[0].goal = 'OTHER';
  other[1].feedback.push(4);
  other[1].summary = true;
  const { agreement, results } = reviewV3(data, [labels,other]);
  assert.equal(agreement.cards, 2);
  const first = results.v3Final.scores, second = results.v3Session.scores;
  assert.deepEqual([first.firstHit, first.faithful, first.allClean, first.next], [0,1,0,1]);
  assert.deepEqual([second.feedback, second.summary, second.faithful], [1,1,0]);
  assert.throws(() => reviewV3(data, [labels,other.slice(1)]));
  assert.deepEqual(reviewV3({ v3Final:arm('prefixFinal') }, [[],[]]).results, {});
});

test('两臂独立从零累计，输入加权，修复用量进入本场与整批摊销', () => {
  const r = report(pair()), { v3Final:a, v3Session:b } = r.arms;
  assert.deepEqual(r.budget, { count:25, spent:113613, held:0, unknown:0 });
  assert.deepEqual(r.remaining, { requests:7, tokens:76387 });
  assert.deepEqual(r.sessions, { planned:2, started:2, finished:2, completionPct:100 });
  assert.deepEqual([a.evidence.competencies,a.evidence.feedback,a.evidence.questions,a.evidence.summary], [5,6,5,true]);
  assert(a.evidence.firstTargetMatches);
  assert.deepEqual(a.evidence.facts.map(f => f.value), ['AFTER','AFTER']);
  assert.deepEqual([a.wholeHitRatePct,b.wholeHitRatePct,r.observed.hitRatePct], [62.881,55.8166,59.2239]);
  assert.equal(a.bands['1'].tokens + a.bands['2-6'].tokens, a.observed.tokens);
  assert.equal(a.bands['4-6'].uncached, 10761);
  assert.deepEqual([a.repairRoundPct,b.repairRoundPct,r.repairRoundPct], [0,16.6667,8.3333]);
  assert.deepEqual([b.repairCost.requests,b.repairCost.tokens,b.repairCost.uncached], [1,3018,1025]);
  assert.deepEqual(a.perFinished, { tokens:54763, uncached:19192 });
  assert.deepEqual(b.perFinished, { tokens:58850, uncached:24520 });
  assert.deepEqual(r.perFinished, { tokens:56807, uncached:21856 });
});

test('首场记录单列，未启动候选有原因，未知回执冻结预占并阻止跨臂续跑', () => {
  const pending = report({ v3Final:pair().v3Final });
  assert.equal(pending.arms.v3Session.notStartedReason, 'NOT_RECORDED');
  assert.equal(pending.sessions.completionPct, 50);
  const v3Final = arm('prefixFinal');
  const r = report({ v3Final });
  assert.deepEqual(r.sessions, { planned:2, started:1, finished:0, completionPct:0 });
  assert.deepEqual(r.budget, { count:1, spent:0, held:15286, unknown:1 });
  assert.equal(r.remaining.tokens, 190000 - 15286);
  assert.equal(r.arms.v3Session.notStartedReason, 'BASELINE_INCOMPLETE');
  assert.equal(r.arms.v3Final.wholeHitRatePct, null);
  assert.deepEqual(r.perFinished, { tokens:null, uncached:null });
  assert.throws(() => report({ ...pair(), v3Final }), /incomplete first arm/);
});

test('候选停发保留双修复和未完成轮，整场命中留空，整批摊销包括候选开销', () => {
  const data = pair(), failed = JSON.parse(readArchived('p0-prefix/pair-retry.json.gz')).pairFinalRetry;
  for (const r of failed.row.rounds) for (const e of r.ledger) e.layout = data.v3Session.plan.variant;
  data.v3Session = { ...failed, plan:data.v3Session.plan, stop:{ ...failed.stop, reason:'TLS_PREFLIGHT' } };
  const r = report(data), b = r.arms.v3Session;
  assert.deepEqual(r.sessions, { planned:2, started:2, finished:1, completionPct:50 });
  assert.deepEqual([r.matchedRounds,b.sentRounds,b.repairRounds,b.repairCost.requests,b.rejections], [5,6,1,2,3]);
  assert.equal(b.repairCost.tokens, 9502);
  assert.equal(b.wholeHitRatePct, null);
  assert(b.observed.hitRatePct > 0);
  assert.deepEqual(b.perFinished, { tokens:null, uncached:null });
  assert.equal(r.perFinished.tokens, 54763 + 58648);
  assert.equal(r.arms.v3Final.perFinished.tokens, 54763);
});

test('用量未知不能假设为零，预占恰好达到总上限时可保留，多一 Token 拒绝', () => {
  const data = { v3Final:pair().v3Final, v3Session:arm('prefixFinal',true) };
  const [c] = data.v3Session.calls;
  c.bytes = 190000 - 54763 - 3512;
  const r = report(data);
  assert.equal(r.remaining.tokens, 0);
  assert.deepEqual(r.perFinished, { tokens:null, uncached:null });
  assert.equal(r.arms.v3Final.perFinished.tokens, 54763);
  c.bytes++;
  assert.throws(() => report(data), /budget exhausted/);
});

test('拒绝错序、布局或协议篡改、重复尝试与跨场借用请求数', () => {
  assert.throws(() => report({ v3Session:pair().v3Session }));
  for (const edit of [
    b => b.plan.limits.cap++,
    b => b.plan.limits.perArm++,
    b => b.plan.limits.limit++,
    b => b.plan.protocol = sha('wrong'),
    b => b.plan.variant = 'SESSION_PREFIX',
    b => b.plan.source = sha('different source'),
    (b,a) => b.calls[0].attempt = a.calls[0].attempt,
    (b,a) => b.plan.started = a.plan.started,
    b => b.calls[0].uncached++,
  ]) {
    const data = pair();
    edit(data.v3Session, data.v3Final);
    assert.throws(() => report(data));
  }
  const data = pair(), b = data.v3Session;
  delete b.row;
  while (b.calls.length < 16) b.calls.push({ ...b.calls[0], attempt:sha(String(b.calls.length)) });
  assert.equal(report(data).repairRoundPct, null);
  b.calls.push({ ...b.calls[0], attempt:sha('17') });
  assert.throws(() => report(data), /budget exhausted/);
});
