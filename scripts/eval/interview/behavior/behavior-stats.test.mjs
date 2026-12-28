// 微型样本检验分母与异常路径。首答整组回归另从已公开的历史实验账本复算。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { firstAnswerGroups, followUpGroups, report, verifyControlledRun } from './behavior-stats.mjs';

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

test('historical six-branch groups use recorded first answers only, with one first deviation per miss', async () => {
  const { collect } = await import('./behavior-report.mjs');
  const { cases } = await import('../../../behavior-cases.mjs');
  const plan = cases.filter(c => c.split === 'heldout');
  const rows = collect('heldout');
  const result = firstAnswerGroups(rows, plan);
  const { base, tuned } = result.versions;
  assert.deepEqual([result.families, result.planned, base.hits, tuned.hits], [10,60,46,53]);
  assert.deepEqual([base.complete, tuned.complete, result.paired.tunedOnly], [0,4,4]);
  assert.deepEqual(tuned.firstDeviation, { retrieval: 4, relation: 3 });
  assert.equal(tuned.deviations.length, 7);
  const partial = firstAnswerGroups(rows.filter(r => r.family !== plan[0].family), plan);
  assert.equal(partial.planned, 60);
  assert.equal(partial.versions.base.firstDeviation.notRun, 6);
  assert.equal(partial.paired, null);
  assert.throws(() => firstAnswerGroups(rows, plan.slice(1)), /Incomplete/);
  const first = rows.find(r => r.mode === 'pairs' && r.group === 'first' && r.review);
  const pending = firstAnswerGroups(rows.map(r => r === first ? { ...r, review: null } : r), plan);
  assert.equal(pending.versions[first.version].firstDeviation.pending, 1);
  assert.equal(pending.paired, null);
  assert.throws(() => firstAnswerGroups([{ ...first, relationMatch: !first.relationMatch }], plan),
    /Technical match/);
});

const targets = { original: 'A', paraphrase: 'A', reversed: 'B', insufficient: 'C' };
const plan = ['a', 'b'].map(family => ({ family, split: 'dev', targets }));
const observations = version => plan.flatMap(({ family }) => Object.entries(targets).map(([variant, target]) =>
  ({ version, family, variant, target, status: 'SUCCEEDED' })));

test('a controlled trial measures committed targets, never a baseline improvement or semantic rating', () => {
  const rows = observations('tuned');
  rows[0].target = rows[1].target = 'B'; // 同义回答都选错，不能算稳定命中。
  rows[0].questionOk = true;
  rows[3].factsOk = false; // 虽然命中目标，仍暴露已知的事实错误。
  const result = followUpGroups({ kind: 'controlled', plan, rows });
  assert.equal(result.paired, null);
  assert.deepEqual(Object.keys(result.versions), ['tuned']);
  const tuned = result.versions.tuned;
  assert.deepEqual([tuned.complete, tuned.hits, tuned.sameMeaning, tuned.reversal, tuned.insufficient],
    [1, 6, 1, 1, 2]);
  assert.deepEqual(tuned.firstDeviation, { target: 2, facts: 1 });
  assert.deepEqual(tuned.stages,
    { retrieval: { n: 0, ok: 0 }, facts: { n: 1, ok: 0 }, question: { n: 1, ok: 1 } });
  rows[3].status = 'FAILED';
  const failed = followUpGroups({ kind: 'controlled', plan, rows }).versions.tuned;
  assert.deepEqual(failed.firstDeviation, { target: 2, submission: 1 });
  assert.equal(failed.stages.facts.n, 0);
});

test('CI compares controlled branches independent of order and rejects drift or partial validation', () => {
  const archive = JSON.parse(readFileSync(new URL('../../../../docs/evidence/fact-planning-controlled.json', import.meta.url)));
  const run = structuredClone(archive);
  run.rows.reverse();
  run.plan.reverse();
  assert.equal(verifyControlledRun(run, archive).planned, 24);
  for (const edit of [
    r => r.rows.pop(),
    r => { r.rows[0].status = 'FAILED'; },
    r => { r.rows[0].factsOk = false; },
    r => { delete r.rows[0].questionOk; },
    r => { r.plan.pop(); r.rows = r.rows.filter(row => r.plan.some(p => p.family === row.family)); },
  ]) {
    const changed = structuredClone(run);
    edit(changed);
    assert.throws(() => verifyControlledRun(changed, archive));
  }
});

test('four-branch pairs retain uncommitted and missing slots and count the first observed divergence', () => {
  const rows = [...observations('base'), ...observations('tuned')];
  Object.assign(rows[0], { retrievalOk: false, factsOk: false, status: 'FAILED' });
  Object.assign(rows[1], { factsOk: false, target: 'B' });
  Object.assign(rows[2], { target: 'A', questionOk: false });
  Object.assign(rows[3], { status: 'FAILED', questionOk: false });
  rows[4].status = 'FAILED';
  const result = followUpGroups({ kind: 'paired', plan, rows });
  assert.deepEqual(result.versions.base.firstDeviation,
    { retrieval: 1, facts: 1, target: 1, question: 1, submission: 1 });
  assert.deepEqual([result.planned, result.versions.base.hits, result.paired.tunedOnly], [8,3,2]);
  assert.deepEqual(followUpGroups({ kind: 'paired', plan, rows: rows.reverse() }), result);
  const partial = followUpGroups({ kind: 'paired', plan, rows: rows.slice(1) });
  assert.equal(partial.versions.tuned.firstDeviation.notRun, 1);
  assert.equal(partial.paired, null);
  assert.equal(partial.planned, 8);
});

test('reject corrupt branch plans, duplicate results, invalid flags and mixed split or version', () => {
  const rows = observations('tuned');
  const invalid = changes => assert.throws(() => followUpGroups({ kind: 'controlled', plan, rows, ...changes }));
  invalid({ plan: [plan[0], plan[0]] });
  invalid({ plan: [{ ...plan[0], targets: { ...targets, reversed: 'A' } }] });
  invalid({ plan: [plan[0], { ...plan[1], split: 'heldout' }] });
  invalid({ rows: [...rows, rows[0]] });
  for (const change of [{ family: 'x' }, { variant: 'x' }, { factsOk: 'false' }, { status: 'RUNNING' },
    { version: 'base' }, { split: 'heldout' }]) {
    invalid({ rows: [{ ...rows[0], ...change }] });
  }
});
