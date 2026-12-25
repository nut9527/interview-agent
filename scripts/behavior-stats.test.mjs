// 只用本文件的微型样本检验统计，不读取实际实验数据或保留集。
import assert from 'node:assert/strict';
import test from 'node:test';
import { report } from './behavior-stats.mjs';

function fixture(family, split = 'dev') {
  return ['required', 'sufficient', 'insufficient'].map((toolNeed, n) => ({
    family, split, id: family + '-' + n, expectedRelation: 'CONTRADICTED', toolNeed,
  }));
}
const cases = [...fixture('a'), ...fixture('b'), ...fixture('c', 'heldout')];
const evaluation = { technical: 'DISPUTED', issues: [], observed: 1, unknown: 5 };
const review = { aligned: true, single: true, grounded: true, repeat: false };
const miss = { review: { ...review, aligned: false, repeat: true } };
const failed = { status: 'FAILED', error: 'REJECTED', review: null, evaluation: null };
function row(c, version = 'base', extra = {}) {
  return {
    version, split: c.split, family: c.family, label: c.id, ordinal: 1, round: 1, mode: 'pairs', group: 'first',
    expected: c.expectedRelation, need: c.toolNeed, relationMatch: true, ms: 10, calls: 2, repairs: 0,
    input: 7, output: 3, tokens: 10, unknown: 0, tools: [], status: 'SUCCEEDED', action: 'FOLLOW_UP',
    allowed: ['ADVANCE', 'FOLLOW_UP'], review, evaluation, ...extra,
  };
}

test('failed, unreviewed, wrong relation and evidence issues have distinct denominators', () => {
  const data = cases.map(c => row(c));
  Object.assign(data[0], failed, { ms: 400, repairs: 1 });
  Object.assign(data[1], { evaluation: { ...evaluation, issues: ['OUT_OF_SCOPE'] } });
  Object.assign(data[2], { relationMatch: false, evaluation: { ...evaluation, technical: 'INSUFFICIENT' } });
  Object.assign(data[3], miss);
  Object.assign(data[4], { review: null });
  const result = report(data, cases);
  const { first: x } = result.all.versions.base;
  assert.deepEqual([x.n,x.committed,x.reviewed,x.questionPass,x.questionAndTechnical,x.allPass], [9,8,7,6,5,4]);
  assert.equal(x.technicalMatch, 7);
  assert.equal(x.repeat, 1);
  assert.equal(x.pending, 1);
  assert.equal(x.allPassRate, null);
  assert.equal(x.issues.OUT_OF_SCOPE, 1);
  assert.deepEqual([x.tokens,x.repairs,x.p95Ms],[90,1,400]);
  assert.equal(result.dev.expected.n, 6);
  assert.equal(result.heldout.versions.base.first.allPass, 3);
  assert.equal(result.all.paired.unmatchedBase, 9);
  assert.equal(result.all.paired.allPass.ci95, null);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('model retrieval needs real execution, result, delivery and withheld text, only sufficient is unnecessary', () => {
  const tool = { actor:'model', execution:'EXECUTED', tool:'search_knowledge', status:'FOUND',
    delivered:true, hiddenVisible:true };
  const data = cases.map(c => row(c,'base',{tools:[tool]}));
  data[3].tools = [{ ...tool, actor:'prefetch' }, { ...tool, delivered:false }];
  data[6].tools = [{ ...tool, status:'EMPTY' }, { ...tool, hiddenVisible:false }];
  data[4].tools = [{ ...tool, execution:'REUSED' }];
  data[7].tools = [];
  const { first: x } = report(data, cases).all.versions.base;
  assert.deepEqual([x.required,x.fetched,x.fetchedRate], [3,1,.3333]);
  assert.deepEqual([x.sufficient,x.unnecessary,x.unnecessaryRate], [3,1,.3333]);
  assert.equal(x.zero, 1);
  assert.equal(x.tokensPerPass, 10);
});

test('pair labels, keep failed submissions, isolate jointly committed comparisons and shuffle by family', () => {
  const data = cases.flatMap((c, i) => [row(c, 'base', i < 3 ? failed : {}),
    row(c, 'tuned', i >= 3 && i < 6 ? miss : {})]);
  const stats = report(data, cases);
  const p = stats.all.paired;
  assert.deepEqual([p.allPass.n,p.allPass.both,p.allPass.tunedOnly,p.allPass.baseOnly,p.allPass.neither],
    [9,3,3,3,0]);
  assert.equal(p.committed.deltaPp, 33.3333);
  assert.deepEqual([p.common.n,p.common.questionPass.base,p.common.allPass.tuned],[6,6,3]);
  // 两个开发情境分差各为 +100、-100。固定留出层的第三个情境，整体区间缩为 ±2/3。
  assert.deepEqual(stats.dev.paired.allPass.ci95, [-100,100]);
  assert.deepEqual(p.allPass.ci95, [-66.6667,66.6667]);
  assert.deepEqual(p, report([...data].reverse(), cases).all.paired);
  assert.equal(stats.heldout.paired.allPass.ci95, null);
  data.pop();
  data.at(-3).review = null;
  const partial = report(data, cases).all.paired;
  assert.equal(partial.n, 8);
  assert.equal(partial.unmatchedBase, 1);
  assert.equal(partial.allPass.n, 7);
});

test('repeat trials and second answers never inflate first-answer or matched denominators', () => {
  const first = row(cases[0]);
  const second = { ...first, round: 2, label:first.label+'-second', group:'second', action:'ADVANCE' };
  const sample = { ...first, mode: 'repeat', ordinal: 2 };
  const data = [first, second, sample, { ...sample, ordinal: 3, ...failed }];
  const x = report(data, cases).all.versions.base;
  assert.equal(x.first.n, 1);
  assert.equal(x.second.n, 1);
  assert.equal(x.second.advance.optional, 1);
  assert.equal(x.repeat.extra.n, 2);
  assert.equal(x.repeat.combined.n, 3);
  assert.equal(x.repeat.completeTriples, 1);
  assert.equal(x.repeat.allPassHistogram[2], 1);
  assert.equal(x.repeat.allSubmitted, 0);
  assert.equal(x.total.tokens, 40);
  assert.equal(report(data.slice(1), cases).all.versions.base.repeat.completeTriples, 0);
});

test('dialogue completion requires a successful opening and six submitted turns including FINISH', () => {
  const seed = c => row(c, 'base', { mode:'dialogues',group:'seed',label:c.family+'-seed',round:0,review:null });
  const turn = (c, round, extra) => row(c, 'base', {
    mode:'dialogues', group:'multi', round, label:c.family+'-main-'+round, ...extra,
  });
  const a = cases[0], b = cases[3], c = cases[6];
  const data = [seed(a), turn(a,1), turn(a,2,{action:'ADVANCE'}), turn(a,3,miss),
    turn(a,4,{action:'ADVANCE',allowed:['ADVANCE']}), turn(a,5,{action:'ADVANCE',allowed:undefined}),
    turn(a,6,{action:'FINISH',allowed:['FINISH'],review:null}),
    seed(b), turn(b,1), turn(b,2,failed), { ...seed(c), ...failed }, { ...seed(c), ...failed }];
  const result = report(data, cases, { unknownFamilies: new Set(['a']) }).all.versions.base;
  const d = result.dialogues;
  assert.deepEqual([d.families,d.started,d.completed,d.turns.n,d.turns.reviewed,d.turns.pending],[3,2,1,8,6,0]);
  assert.deepEqual(d.turns.advance, { optional:1, forced:1, unknown:1, hasChoice:4, missingAllowed:1 });
  assert.equal(d.turns.repeat, 1);
  assert.equal(d.unknown.round2.advance.optional, 1);
  assert.equal(d.round2.n, 2);
  assert.equal(d.total.n, 12);
  assert.equal(result.seeds.n, 4);
  assert.equal(result.first.n, 0);
  assert.equal(result.first.allPassRate, null);
});

test('reject duplicate or tampered labels, split, ratings, evaluation and prelabels', () => {
  const input = row(cases[0]);
  assert.throws(() => report([input, input], cases), /Duplicate/);
  for (const bad of [{ need:'sufficient' }, { relationMatch:false }, { label:'no-such-row' },
    { split:'heldout' }, { review:{ ...review, repeat:true } }, { evaluation:null }]) {
    assert.throws(() => report([{...input,...bad}], cases));
  }
});
