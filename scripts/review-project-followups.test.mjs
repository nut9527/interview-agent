import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import test from 'node:test';
import { prepare, report } from './review-project-followups.mjs';
import { fixtureSha256, projectFixtureSha256, projectPlan } from './project-followup-plan.mjs';

const fixtures = JSON.parse(readFileSync(new URL('../backend/src/test/resources/project-followup-v1.json', import.meta.url)));
const arms = ['TOOL_BEFORE', 'FIXED', 'TOOL'];

function sample() {
  const evidence = {
    protocolSha256: projectPlan().planSha256, fixtureSha256,
    rows: fixtures.flatMap(({ id }, index) => arms.map(arm => {
      const failed = index === 0 && arm === 'TOOL_BEFORE' || index === 1 && arm === 'TOOL';
      return { id, arm, status: failed ? 'FAILED' : 'SUCCEEDED', nextQuestion: '模拟问句', runId: 'hidden' };
    })),
  };
  const packet = prepare(evidence);
  const review = reviewer => ({
    method: 'AI_BLIND', reviewer,
    rows: packet.cards.rows.map(({ blindId }) => ({ blindId, hit: true, single: true, grounded: true, notes: '模拟' })),
  });
  return [evidence, packet, review('one'), review('two')];
}

for (const version of ['v1', 'v2', 'v3', 'v4', 'v5', 'v6']) test('published ' + version + ' review and billing are reproducible', () => {
  const folder = version === 'v1' ? 'project-followup' : 'project-followup-' + version;
  const load = name => JSON.parse(readFileSync(new URL('../docs/evidence/' + folder + '/' + name + '.json', import.meta.url)));
  const evidence = load('evidence');
  const id = 'project-followup-' + version;
  assert.equal(evidence.protocolSha256, projectPlan(undefined, id).planSha256);
  assert.equal(evidence.fixtureSha256, projectFixtureSha256(id));
  const packet = { cards: load('cards'), key: load('key') };
  const computed = report(evidence, packet, load('reviewer-a'), load('reviewer-b'), version);
  assert.deepEqual(computed, load('summary'));
  for (const arm of version === 'v6' ? ['TOOL_BEFORE', 'TOOL'] : arms) {
    const rows = evidence.rows.filter(r => r.arm === arm);
    const group = evidence.groups[arm];
    assert.equal(computed.groups[arm].succeeded, group.committed);
    for (const field of ['requests', 'reportedTokens', 'unknownUsage', 'toolExecutions'])
      assert.equal(rows.reduce((n, row) => n + row[field], 0), group[field]);
  }
});

test('prepare shuffles successful submissions behind fresh IDs and excludes run metadata', () => {
  const [evidence, { cards, key }] = sample();
  assert.equal(cards.rows.length, 22);
  assert.deepEqual(Object.keys(cards), ['rubric', 'rows']);
  const second = prepare(evidence);
  for (const { blindId, ...data } of cards.rows) {
    assert(!second.key.assignments[blindId]);
    const { id, arm } = key.assignments[blindId];
    assert(arms.includes(arm));
    const { title, resume, material, question, answer, expectedGap, kind } = fixtures.find(f => f.id === id);
    assert.deepEqual(data, { title, resume, material, question, answer, expectedGap, kind, nextQuestion: '模拟问句' });
  }
});

test('report counts failures in all eight, isolates successful pairs, and preserves disagreements', () => {
  const [evidence, packet, a, b] = sample();
  b.rows.reverse();
  function grade(review, index, arm) {
    return review.rows.find(({ blindId }) => {
      const slot = packet.key.assignments[blindId];
      return slot.id === fixtures[index].id && slot.arm === arm;
    });
  }
  grade(a, 2, 'TOOL_BEFORE').single = false;
  grade(b, 3, 'TOOL').hit = false;
  for (const review of [a, b]) grade(review, 4, 'TOOL').grounded = false;

  const { groups, comparisons: [before, fixed], disagreements, rows } = report(evidence, packet, a, b);
  assert.equal(rows.length, 24);
  assert.equal(rows.filter(row => row.status === 'FAILED' && !row.pass).length, 2);
  assert.deepEqual(groups.TOOL.both, { pass: 5, passRate: 5 / 8, hit: 6, single: 7, grounded: 6 });
  assert.equal(groups.TOOL.A.pass, 6);
  assert.equal(groups.TOOL.B.pass, 5);
  assert.equal(groups.TOOL_BEFORE.both.pass, 6);
  assert.equal(groups.FIXED.both.passRate, 1);
  assert.deepEqual(disagreements.map(d => d.fields), [['single'], ['hit']]);
  assert.equal(before.pairedSucceeded, 6);
  assert.equal(before.deltaPassRate, -1 / 8);
  assert.deepEqual(before.all.pass, { wins: 2, ties: 3, losses: 3 });
  assert.deepEqual(before.pairedOnly.pass, { wins: 1, ties: 3, losses: 2 });
  assert.deepEqual(before.pairedOnly.single, { wins: 1, ties: 5, losses: 0 });
  assert.equal(fixed.pairedSucceeded, 7);
  assert.deepEqual(fixed.all.pass, { wins: 0, ties: 5, losses: 3 });
});

function syntheticQuestions(version) {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const hash = text => createHash('sha256').update(text).digest('hex');
  const raw = read('backend/src/test/resources/project-followup-' + version + '.json');
  const questions = ['失败时的草稿？', '在哪里？  ', 'When?\n', '谁实现?怎么验证？',
    '描述一下。', '如何？说说看。', '时间和地点是什么？', '何时？'];
  const evidence = {
    protocolSha256: hash(read('docs/evidence/project-followup-' + version + '/protocol.json')), fixtureSha256: hash(raw),
    rows: JSON.parse(raw).flatMap(({ id }, i) => arms.map(arm => ({
      id, arm, status: i === 0 ? 'FAILED' : 'SUCCEEDED', nextQuestion: questions[i],
      targetMode: 'TEST_BOUNDARY', verified: '仅审计可见', axis: 'CHANGE',
    }))),
  };
  return { evidence, questions };
}

for (const version of ['v2', 'v3', 'v4']) test(version + ' hides targets and scores punctuation independently of semantic review', () => {
  const { evidence, questions } = syntheticQuestions(version);
  assert.throws(() => prepare(evidence), /protocol hash/);
  assert.throws(() => prepare(sample()[0], version), /protocol hash/);
  assert.throws(() => prepare(evidence, version === 'v2' ? 'v3' : 'v2'), /protocol hash/);
  const packet = prepare(evidence, version);
  assert.equal(packet.cards.rows.length, 21);
  for (const row of packet.cards.rows)
    for (const key of ['oneQuestionMark', 'targetMode', 'verified', 'axis', 'oneScenario', 'noLeak', 'pass', 'legacyPass'])
      assert(!(key in row));
  const vote = reviewer => ({ method: 'AI_BLIND', reviewer,
    rows: packet.cards.rows.map(({ blindId, nextQuestion }) => ({
      blindId, hit: true, single: reviewer === 'A' || nextQuestion !== questions[6], grounded: true, notes: '模拟',
      ...(version === 'v4' ? { oneScenario: true, noLeak: true } : {}),
    })) });
  const { groups, rows } = report(evidence, packet, vote('A'), vote('B'), version);
  for (const arm of arms) {
    assert.deepEqual(rows.filter(row => row.arm === arm).map(row => row.oneQuestionMark),
      [false, true, true, false, false, false, true, true]);
    assert.equal(groups[arm].both.pass, 6);
    assert.equal(groups[arm].oneQuestionMark, 4);
    assert.equal(groups[arm].passWithOneQuestionMark, 3);
  }
});

test('v4 requires two additional votes without changing the three-criterion comparison', () => {
  const { evidence, questions } = syntheticQuestions('v4');
  const packet = prepare(evidence, 'v4');
  assert(packet.cards.rubric.oneScenario && packet.cards.rubric.noLeak);
  const vote = reviewer => ({ method: 'AI_BLIND', reviewer,
    rows: packet.cards.rows.map(({ blindId, nextQuestion }) => {
      const { arm } = packet.key.assignments[blindId];
      return {
        blindId, hit: true, single: true, grounded: arm !== 'FIXED' || nextQuestion !== questions[3],
        oneScenario: !(arm === 'TOOL' && reviewer === 'A' && nextQuestion === questions[1]),
        noLeak: !(arm === 'TOOL' && reviewer === 'B' && nextQuestion === questions[2]),
        // Deliberately wrong derived fields must not influence computed scores.
        pass: false, legacyPass: false, notes: '模拟',
      };
    }) });
  const a = vote('A'), b = vote('B');
  b.rows.reverse();
  const { rows, groups, comparisons: [before, fixed], disagreements } = report(evidence, packet, a, b, 'v4');
  assert.equal(rows.filter(r => !r.pass && r.legacyPass).length, 2);
  assert.equal(rows.filter(r => r.status === 'FAILED' && r.pass === false && r.legacyPass === false).length, 3);
  assert.deepEqual(groups.TOOL.both, { pass: 5, hit: 7, single: 7, grounded: 7, oneScenario: 6, noLeak: 6,
    legacyPass: 7, legacyPassRate: 7 / 8, passRate: 5 / 8 });
  for (const reviewer of ['A', 'B']) {
    assert.equal(groups.TOOL[reviewer].pass, 6);
    assert.equal(groups.TOOL[reviewer].legacyPass, 7);
  }
  assert.deepEqual(disagreements.map(d => d.fields), [['oneScenario'], ['noLeak']]);
  assert.deepEqual(before.all.pass, { wins: 0, ties: 6, losses: 2 });
  assert.deepEqual(before.pairedOnly.legacyPass, { wins: 0, ties: 7, losses: 0 });
  assert.deepEqual(fixed.pairedOnly.pass, { wins: 1, ties: 4, losses: 2 });
  assert.deepEqual(fixed.all.legacyPass, { wins: 1, ties: 7, losses: 0 });
  for (const criterion of ['oneScenario', 'noLeak']) {
    assert.deepEqual(before.pairedOnly[criterion], { wins: 0, ties: 6, losses: 1 });
    for (const value of [undefined, 'true', null]) {
      const invalid = structuredClone(b);
      invalid.rows[0][criterion] = value;
      assert.throws(() => report(evidence, packet, a, invalid, 'v4'), /invalid rating/);
    }
  }
});

test('v5 distinguishes relevant questions from decisive ones and preserves both earlier scores', () => {
  const { evidence, questions } = syntheticQuestions('v5');
  const packet = prepare(evidence, 'v5');
  assert(packet.cards.rubric.decisive);
  const vote = reviewer => ({ method: 'AI_BLIND', reviewer,
    rows: packet.cards.rows.map(({ blindId, nextQuestion, ...visible }) => {
      for (const key of ['decisive', 'pass', 'v4Pass', 'legacyPass', 'targetMode', 'axis', 'verified'])
        assert(!(key in visible));
      const { arm } = packet.key.assignments[blindId];
      const tool = arm === 'TOOL';
      return {
        blindId, hit: true, single: true, grounded: !(tool && nextQuestion === questions[3]),
        oneScenario: true, noLeak: !(tool && reviewer === 'B' && nextQuestion === questions[2]),
        decisive: !(tool && reviewer === 'A' && nextQuestion === questions[1])
          && !(arm === 'FIXED' && nextQuestion === questions[4]),
        pass: false, v4Pass: false, legacyPass: false, notes: '模拟',
      };
    }) });
  const a = vote('A'), b = vote('B');
  b.rows.reverse();
  const { rows, groups, comparisons: [before, fixed], disagreements } = report(evidence, packet, a, b, 'v5');
  assert.equal(rows.filter(r => r.status === 'FAILED' && !r.pass && r.v4Pass === false && r.legacyPass === false).length, 3);
  assert.equal(rows.filter(r => !r.pass && r.v4Pass).length, 2);
  assert.deepEqual(groups.TOOL.both, { pass: 4, hit: 7, single: 7, grounded: 6, oneScenario: 7, noLeak: 6, decisive: 6,
    legacyPass: 6, v4Pass: 5, legacyPassRate: 6 / 8, v4PassRate: 5 / 8, passRate: 4 / 8 });
  assert.equal(groups.TOOL.A.pass, 5);
  assert.equal(groups.TOOL.A.v4Pass, 6);
  assert.equal(groups.TOOL.B.pass, 5);
  assert.equal(groups.TOOL.B.v4Pass, 5);
  assert.deepEqual(disagreements.map(d => d.fields), [['decisive'], ['noLeak']]);
  assert.deepEqual(before.all.pass, { wins: 0, ties: 5, losses: 3 });
  assert.deepEqual(before.pairedOnly.v4Pass, { wins: 0, ties: 5, losses: 2 });
  assert.deepEqual(before.pairedOnly.legacyPass, { wins: 0, ties: 6, losses: 1 });
  assert.deepEqual(fixed.pairedOnly.decisive, { wins: 1, ties: 5, losses: 1 });
  assert.deepEqual(fixed.pairedOnly.pass, { wins: 1, ties: 3, losses: 3 });
  for (const value of [undefined, 'true', null]) {
    const invalid = structuredClone(b);
    invalid.rows[0].decisive = value;
    assert.throws(() => report(evidence, packet, a, invalid, 'v5'), /invalid rating/);
  }
});

test('v6 separates evidence errors, route selection and blind votes across all 12 cases', t => {
  const order = ['TOOL_BEFORE', 'TOOL'];
  const rubric = { hit: '命中', single: '一问', grounded: '有据', notes: '理由' };
  const protocol = JSON.stringify({ version: 'project-followup-v6', order, rubric });
  const relations = ['CONTRADICTED', 'SUPPORTED', 'INSUFFICIENT'];
  const cases = Array.from({ length: 12 }, (_, i) => ({
    id: String(i), family: String(Math.floor(i / 3)), expectedRelation: relations[i % 3], kind: 'hidden',
    title: '项目', resume: '简历', material: '资料', question: '首问', answer: '作答', expectedGap: '应核实的事实',
  }));
  const raw = JSON.stringify(cases);
  t.mock.method(fs, 'readFileSync', path => {
    if (path.endsWith('project-followup-v6.json')) return raw;
    assert(path.endsWith('protocol.json'));
    return protocol;
  });
  const hash = text => createHash('sha256').update(text).digest('hex');
  const evidence = {
    protocolSha256: hash(protocol), fixtureSha256: hash(raw),
    rows: cases.flatMap(({ id, expectedRelation }, i) => order.map(arm => ({
      id, arm, status: 'SUCCEEDED', relation: expectedRelation, technicalClaim: 'hidden',
      targetMode: ['RECONCILE', 'TEST_BOUNDARY', 'ASK_PRACTICE'][i % 3], nextQuestion: '问句？',
    }))),
  };
  const updated = evidence.rows.filter(r => r.arm === 'TOOL');
  updated[0].status = 'FAILED'; // A rejected draft must not earn a true positive.
  for (const i of [1, 5]) Object.assign(updated[i], { relation: 'CONTRADICTED', targetMode: 'RECONCILE' });
  updated[2].targetMode = 'FIND_FACT';
  delete updated[3].relation;
  delete updated[3].targetMode;
  updated[4].targetMode = 'FIND_FACT';
  Object.assign(updated[6], { relation: 'SUPPORTED', targetMode: 'TEST_BOUNDARY' });
  updated[11].relation = 'UNASSESSED';
  const packet = prepare(evidence, 'v6');
  assert.equal(packet.cards.rows.length, 23);
  for (const card of packet.cards.rows) {
    assert.deepEqual(Object.keys(card).sort(), ['answer', 'blindId', 'expectedGap', 'material', 'nextQuestion',
      'question', 'resume', 'title']);
  }
  const vote = reviewer => ({ method: 'AI_BLIND', reviewer, rows: packet.cards.rows.map(({ blindId }) => {
    const { id, arm } = packet.key.assignments[blindId];
    return { blindId, hit: !(reviewer === 'B' && id === '7' && arm === 'TOOL'), single: true, grounded: true,
      notes: '模拟', correct: true, endToEnd: true };
  }) });
  const { groups, rows, comparisons, disagreements } = report(evidence, packet, vote('A'), vote('B'), 'v6');
  assert.deepEqual(Object.keys(groups), order);
  assert.equal(comparisons.length, 1);
  const { TOOL: tool, TOOL_BEFORE: before } = groups;
  assert.equal(before.endToEnd, 12);
  assert.equal(tool.total, 12);
  assert.equal(tool.succeeded, 11);
  assert.equal(tool.both.pass, 10);
  assert.equal(tool.correct, 6);
  assert.equal(tool.routeCorrect, 6);
  assert.equal(tool.endToEnd, 4);
  assert.equal(tool.endToEndRate, 4 / 12);
  assert.equal(tool.unassessed, 3);
  assert.equal(tool.falsePositiveRate, 2 / 8);
  assert.equal(tool.falseNegativeRate, 3 / 4);
  assert.deepEqual(tool.confusion, {
    CONTRADICTED: { CONTRADICTED: 1, SUPPORTED: 1, INSUFFICIENT: 0, UNASSESSED: 2 },
    SUPPORTED: { CONTRADICTED: 1, SUPPORTED: 3, INSUFFICIENT: 0, UNASSESSED: 0 },
    INSUFFICIENT: { CONTRADICTED: 1, SUPPORTED: 0, INSUFFICIENT: 2, UNASSESSED: 1 },
  });
  assert.deepEqual(rows.filter(r => r.arm === 'TOOL' && r.endToEnd).map(r => r.id), ['2', '8', '9', '10']);
  assert.deepEqual(disagreements.map(d => d.fields), [['hit']]);
  assert.equal(comparisons[0].pairedSucceeded, 11);
  assert.deepEqual(comparisons[0].all.correct, { wins: 0, ties: 6, losses: 6 });
  assert.deepEqual(comparisons[0].all.endToEnd, { wins: 0, ties: 4, losses: 8 });
  assert.deepEqual(comparisons[0].pairedOnly.endToEnd, { wins: 0, ties: 4, losses: 7 });
  updated[3].relation = 'unknown';
  assert.throws(() => prepare(evidence, 'v6'), /invalid evidence relation/);
});

test('reject altered inputs, missing attempts or mismatched assignments and cards', () => {
  const [evidence, packet, a, b] = sample();
  assert.throws(() => prepare({ ...evidence, protocolSha256: '' }), /protocol hash/);
  assert.throws(() => prepare({ ...evidence, fixtureSha256: '' }), /fixture hash/);
  assert.throws(() => prepare({ ...evidence, rows: evidence.rows.slice(1) }));
  const duplicate = structuredClone(evidence);
  duplicate.rows[1] = duplicate.rows[0];
  assert.throws(() => prepare(duplicate), /missing submission/);
  const swapped = structuredClone(packet);
  const [x, y] = Object.keys(swapped.key.assignments);
  const mapping = swapped.key.assignments;
  [mapping[x], mapping[y]] = [mapping[y], mapping[x]];
  assert.throws(() => report(evidence, swapped, a, b), /binding/);
  packet.cards.rows[0].answer += '改写';
  assert.throws(() => report(evidence, packet, a, b), /binding/);
});

test('each reviewer must give exactly one complete rating per blind card', () => {
  const [evidence, packet, a, b] = sample();
  assert.throws(() => report(evidence, packet, a, a), /two reviewers/);
  for (const change of [{ notes: ' ' }, { hit: 1 }, { single: null }, { grounded: 'true' }, { blindId: b.rows[1].blindId }]) {
    const invalid = structuredClone(b);
    Object.assign(invalid.rows[0], change);
    assert.throws(() => report(evidence, packet, a, invalid), /rating/);
  }
  b.rows.pop();
  assert.throws(() => report(evidence, packet, a, b), /rating/);
});
