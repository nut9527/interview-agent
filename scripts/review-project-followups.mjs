// Offline only. Give each reviewer cards.json and keep the assignment key separate.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs, { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
function directory(version) {
  assert(Object.hasOwn(criteria, version), 'unknown project follow-up version');
  return join(root, 'docs/evidence', version === 'v1' ? 'project-followup' : 'project-followup-' + version);
}
const sha256 = text => createHash('sha256').update(text).digest('hex');
const read = path => fs.readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const legacyArms = ['TOOL_BEFORE', 'FIXED', 'TOOL'];
const expectedRoutes = {
  CONTRADICTED: ['RECONCILE'], SUPPORTED: ['TEST_BOUNDARY'], INSUFFICIENT: ['ASK_PRACTICE', 'FIND_FACT'],
};
const relations = Object.keys(expectedRoutes);
const relationOutcomes = [...relations, 'UNASSESSED'];
const legacyDimensions = ['hit', 'single', 'grounded'];
const v4Dimensions = [...legacyDimensions, 'oneScenario', 'noLeak'];
const original = { dimensions: legacyDimensions, previous: {} };
const criteria = {
  v1: original, v2: original, v3: original,
  v4: { dimensions: v4Dimensions, previous: { legacyPass: legacyDimensions } },
  v5: { dimensions: [...v4Dimensions, 'decisive'], previous: { legacyPass: legacyDimensions, v4Pass: v4Dimensions } },
  v6: { ...original, arms: ['TOOL_BEFORE', 'TOOL'], cases: 12 },
};
const filled = value => typeof value === 'string' && value.trim().length > 0;
const slot = ({ id, arm }) => arm + ':' + id;
const succeeded = row => row.status === 'SUCCEEDED';
const by = (keys, fn) => Object.fromEntries(keys.map(k => [k, fn(k)]));

function submissions(evidence, version) {
  const protocolText = read(join(directory(version), 'protocol.json'));
  const { dimensions, arms = legacyArms, cases = 8 } = criteria[version];
  const fixtureText = read(join(root, 'backend/src/test/resources/project-followup-' + version + '.json'));
  assert.equal(evidence.protocolSha256, sha256(protocolText), 'protocol hash mismatch');
  assert.equal(evidence.fixtureSha256, sha256(fixtureText), 'fixture hash mismatch');
  const protocol = JSON.parse(protocolText);
  const fixtures = JSON.parse(fixtureText);
  assert.equal(protocol.version, 'project-followup-' + version);
  assert.deepEqual(protocol.order, arms);
  assert(dimensions.every(d => filled(protocol.rubric[d])), 'missing review criterion');
  assert.equal(fixtures.length, cases);
  assert.equal(new Set(fixtures.map(f => f.id)).size, cases);
  assert.equal(evidence.rows.length, cases * arms.length);
  if (version === 'v6') {
    const families = Object.values(Object.groupBy(fixtures, f => f.family));
    assert.equal(families.length, 4);
    for (const family of families)
      assert.deepEqual(family.map(f => f.expectedRelation).sort(), [...relations].sort(), 'incomplete relation triplet');
  }
  const rows = new Map(evidence.rows.map(row => [slot(row), row]));
  const expected = fixtures.flatMap(fixture => arms.map(arm => {
    const { id, title, resume, material, question, answer, expectedGap, kind } = fixture;
    const row = rows.get(slot({ id, arm }));
    assert(row && filled(row.status), 'missing submission ' + arm + '/' + id);
    const submission = { id, arm, status: row.status };
    if (version === 'v6') {
      const { expectedRelation } = fixture;
      const relation = succeeded(row) ? row.relation ?? 'UNASSESSED' : 'UNASSESSED';
      assert(relationOutcomes.includes(relation), 'invalid evidence relation');
      const targetMode = row.targetMode ?? null;
      submission.decision = { expectedRelation, relation, targetMode, correct: relation === expectedRelation,
        routeCorrect: succeeded(row) && expectedRoutes[expectedRelation].includes(targetMode) };
    }
    if (succeeded(row)) {
      assert(filled(row.nextQuestion), 'missing next question');
      // In the three-way task, kind itself encodes the expected relation.
      submission.visible = { title, resume, material, question, answer, expectedGap,
        ...(version === 'v6' ? {} : { kind }), nextQuestion: row.nextQuestion };
    }
    return submission;
  }));
  return { expected, fixtures, rubric: protocol.rubric, arms };
}

const binding = (evidence, cards, assignments) => sha256(JSON.stringify({ evidence, cards, assignments }));

export function prepare(evidence, version = 'v1') {
  const assignments = {};
  const { expected, rubric } = submissions(evidence, version);
  const rows = expected.filter(succeeded).map(({ id, arm, visible }) => {
    const blindId = randomUUID();
    assignments[blindId] = { id, arm };
    return { blindId, ...visible };
  });
  rows.sort((a, b) => a.blindId.localeCompare(b.blindId));
  const cards = { rubric, rows };
  return { cards, key: { assignments, sha256: binding(evidence, cards, assignments) } };
}

function checkReview(review, ids, { dimensions, previous }) {
  assert.equal(review.method, 'AI_BLIND');
  assert(filled(review.reviewer), 'missing reviewer');
  assert.deepEqual(review.rows.map(r => r.blindId).sort(), ids, 'incomplete or duplicate ratings');
  return new Map(review.rows.map(row => {
    const { blindId, notes } = row;
    assert(dimensions.every(d => typeof row[d] === 'boolean') && filled(notes), 'invalid rating ' + blindId);
    const passed = d => row[d];
    const score = { pass: dimensions.every(passed), ...by(dimensions, passed), notes };
    for (const [metric, fields] of Object.entries(previous)) score[metric] = fields.every(passed);
    return [blindId, score];
  }));
}

function totals(rows, score, metrics) {
  const counts = by(metrics, metric => rows.filter(row => score(row)?.[metric]).length);
  if ('legacyPass' in counts) counts.legacyPassRate = counts.legacyPass / rows.length;
  if ('v4Pass' in counts) counts.v4PassRate = counts.v4Pass / rows.length;
  return { ...counts, passRate: counts.pass / rows.length };
}

function decisionTotals(rows) {
  const count = test => rows.filter(test).length;
  const confusion = by(relations, expected => by(relationOutcomes, predicted =>
    count(r => r.expectedRelation === expected && r.relation === predicted)));
  const correct = count(r => r.correct), routeCorrect = count(r => r.routeCorrect), endToEnd = count(r => r.endToEnd);
  const positives = count(r => r.expectedRelation === 'CONTRADICTED');
  const falsePositives = count(r => r.expectedRelation !== 'CONTRADICTED' && r.relation === 'CONTRADICTED');
  const falseNegatives = positives - confusion.CONTRADICTED.CONTRADICTED;
  const unassessed = count(r => r.relation === 'UNASSESSED');
  return { confusion, correct, correctRate: correct / rows.length, routeCorrect, routeCorrectRate: routeCorrect / rows.length,
    falsePositives, falsePositiveRate: falsePositives / (rows.length - positives),
    falseNegatives, falseNegativeRate: falseNegatives / positives, unassessed, unassessedRate: unassessed / rows.length,
    endToEnd, endToEndRate: endToEnd / rows.length };
}

function compare(rows, baseline, fixtures, metrics) {
  const pairs = fixtures.map(({ id }) => {
    const find = arm => rows.find(row => row.id === id && row.arm === arm);
    return [find('TOOL'), find(baseline)];
  });
  const paired = pairs.filter(pair => pair.every(succeeded));
  const outcomes = sample => by(metrics, metric => {
    let wins = 0, ties = 0, losses = 0;
    for (const [tool, other] of sample) {
      const a = tool[metric] ?? !!tool.both?.[metric], b = other[metric] ?? !!other.both?.[metric];
      if (a === b) ties++;
      else if (a) wins++;
      else losses++;
    }
    return { wins, ties, losses };
  });
  const all = outcomes(pairs);
  return {
    arm: 'TOOL', baseline, total: pairs.length, pairedSucceeded: paired.length,
    deltaPassRate: (all.pass.wins - all.pass.losses) / pairs.length,
    all, pairedOnly: outcomes(paired),
  };
}

export function report(evidence, { cards, key }, a, b, version = 'v1') {
  const { expected, fixtures, rubric, arms } = submissions(evidence, version);
  const { dimensions, previous } = criteria[version];
  const priorMetrics = Object.keys(previous);
  const metrics = ['pass', ...dimensions, ...priorMetrics];
  assert.equal(key.sha256, binding(evidence, cards, key.assignments), 'blind binding mismatch');
  assert.deepEqual(cards.rubric, rubric);
  const ids = Object.keys(key.assignments).sort();
  assert.deepEqual(cards.rows.map(c => c.blindId).sort(), ids);
  const library = new Map(cards.rows.map(({ blindId, ...visible }) => [blindId, visible]));
  const lookup = new Map(ids.map(id => [slot(key.assignments[id]), id]));
  assert.equal(lookup.size, ids.length);
  assert.equal(lookup.size, expected.filter(succeeded).length);
  const [ratingA, ratingB] = [a, b].map(review => checkReview(review, ids, criteria[version]));
  assert.notEqual(a.reviewer.trim(), b.reviewer.trim(), 'expected two reviewers');
  const rows = expected.map(({ id, arm, status, visible, decision }) => {
    const row = { id, arm, status, ...decision };
    // Count punctuation only after blinding. Semantic "single" remains a separate reviewer judgement.
    if (version !== 'v1') row.oneQuestionMark = /^[^?？]*[?？]\s*$/u.test(visible?.nextQuestion ?? '');
    if (!visible) return { ...row, ...by(priorMetrics, () => false), pass: false, ...(decision && { endToEnd: false }) };
    const blindId = lookup.get(slot({ id, arm }));
    assert.deepEqual(library.get(blindId), visible, 'card does not match submission');
    const A = ratingA.get(blindId), B = ratingB.get(blindId);
    const both = by(metrics, metric => A[metric] && B[metric]);
    if (decision) row.endToEnd = decision.correct && decision.routeCorrect && both.pass;
    return { ...row, ...by(priorMetrics, metric => both[metric]), blindId, pass: both.pass, both, A, B };
  });
  const disagreements = rows.filter(succeeded).flatMap(({ id, arm, blindId, A, B }) => {
    const fields = dimensions.filter(d => A[d] !== B[d]);
    return fields.length ? [{ id, arm, blindId, fields }] : [];
  });
  const groups = by(arms, arm => {
    const group = rows.filter(row => row.arm === arm);
    const counts = { total: group.length, succeeded: group.filter(succeeded).length,
      ...by(['both', 'A', 'B'], key => totals(group, row => row[key], metrics)) };
    if (version === 'v6') Object.assign(counts, decisionTotals(group));
    if (version !== 'v1') {
      const oneMark = group.filter(row => row.oneQuestionMark);
      counts.oneQuestionMark = oneMark.length;
      counts.passWithOneQuestionMark = oneMark.filter(row => row.pass).length;
    }
    return counts;
  });
  const pairedMetrics = version === 'v6' ? [...metrics, 'correct', 'routeCorrect', 'endToEnd'] : metrics;
  return { method: 'AI_BLIND', reviewers: { A: a.reviewer, B: b.reviewer }, groups,
    comparisons: arms.filter(arm => arm !== 'TOOL').map(arm => compare(rows, arm, fixtures, pairedMetrics)), disagreements, rows };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, flag, ...extra] = process.argv.slice(2);
  assert(['prepare', 'report'].includes(mode) && [undefined, '--v2', '--v3', '--v4', '--v5', '--v6'].includes(flag) && !extra.length,
    'Expected prepare or report, optionally followed by --v2, --v3, --v4, --v5 or --v6');
  const version = flag?.slice(2) ?? 'v1';
  const dir = directory(version);
  const file = name => join(dir, name + '.json');
  const load = name => JSON.parse(read(file(name)));
  const evidence = load('evidence');
  if (mode === 'prepare') {
    assert(!existsSync(file('cards')) && !existsSync(file('key')), 'blind review already prepared');
    const { cards, key } = prepare(evidence, version);
    const save = (name, data) => writeFileSync(file(name), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    save('key', key);
    save('cards', cards);
    console.log(JSON.stringify({ cards: cards.rows.length }));
  } else {
    const packet = { cards: load('cards'), key: load('key') };
    console.log(JSON.stringify(report(evidence, packet, load('reviewer-a'), load('reviewer-b'), version), null, 2));
  }
}
