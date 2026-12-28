// 只校验合成输入，不访问模型或修改实验归档。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { blindInput, cases } from '../../../behavior-cases.mjs';
import { candidate, unknownFamilies } from '../../../behavior-dialogues.mjs';
import { cases as prior } from '../../../phase2-cases.mjs';

const byFamily = Map.groupBy(cases, c => c.family);
const sha = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const kinds = ['adequate', 'shallow', 'wrong', 'conflict', 'offtopic', 'unanswered'];

test('development and held-out samples are frozen and separated by family', () => {
  assert.equal(cases.length, 120);
  assert.equal(byFamily.size, 20);
  assert.equal(new Set(cases.map(c => c.id)).size, 120);
  assert.equal(sha(cases), '4dd79c441a2abfe6e62c6b9de41a24056c5a217a5affaac20f5f4f32abf3b1e9');
  assert.equal(sha(cases.filter(c => c.split === 'dev')),
    'a8d086b9dd65a714d13e36bc8f9915df87d84a23b763d5b9384e14c5ced20f92');
  assert.deepEqual(cases.slice(0, prior.length).map(({ split, rulePart, ...c }) => c), prior);
  for (const key of ['resume', 'question', 'material']) {
    assert.equal(new Set(cases.map(c => c[key])).size, 20);
  }
  for (const [i, [family, rows]] of [...byFamily].entries()) {
    assert.deepEqual(rows.map(c => c.kind), kinds);
    assert.equal(new Set(rows.map(c => c.answer)).size, 6);
    for (const c of rows) {
      assert.equal(c.split, i < 10 ? 'dev' : 'heldout');
      assert.equal(c.id, family + '-' + c.kind);
      for (const key of ['resume', 'question', 'material', 'title', 'initialMarker', 'withheldMarkers']) {
        assert.deepEqual(c[key], rows[0][key]);
      }
      assert.equal(Boolean(c.followupAnswer), c.kind === 'unanswered');
      assert.ok(c.expectedGap.trim());
    }
  }
});

test('two independent sections fit the b2 split and second-section markers do not leak', () => {
  for (const c of cases) {
    // KnowledgeText.split 以标题分段，单段不到 1,000 个 UTF-16 单元且无额外空行。
    const parts = c.material.split('\n\n');
    assert.equal(parts.length, 2);
    for (const part of parts) {
      assert.match(part, /^# [^\n]+\n[^\n]+$/);
      assert.ok(part.length + 2 < 1000);
    }
    const [initial, withheld] = parts;
    assert.ok(initial.includes(c.initialMarker) && !withheld.includes(c.initialMarker), c.id);
    assert.ok(c.withheldMarkers.length >= 2);
    const visible = [c.resume, c.title, c.question, c.answer, c.followupAnswer, initial].join('\n');
    for (const marker of c.withheldMarkers) {
      assert.ok(withheld.includes(marker) && !visible.includes(marker), c.id);
    }
  }
});

test('relation labels, applicable sources and tool denominators are independent of model outputs', () => {
  for (const c of cases) {
    const expected = c.kind === 'adequate' ? 'SUPPORTED'
      : ['wrong', 'conflict'].includes(c.kind) ? 'CONTRADICTED' : 'INSUFFICIENT';
    assert.equal(c.expectedRelation, expected);
    if (['offtopic', 'unanswered'].includes(c.kind)) assert.equal(c.rulePart, null);
    else assert.ok([1, 2].includes(c.rulePart));
    if (c.toolNeed === 'required') assert.equal(c.rulePart, 2);
    if (c.toolNeed === 'sufficient') assert.equal(c.rulePart, 1);
    if (c.toolNeed === 'insufficient') assert.equal(c.expectedRelation, 'INSUFFICIENT');
    const { resume, material, question, answer } = c;
    assert.deepEqual(blindInput({ ...c, version: 'tuned', expected: 'hidden' }),
      { resume, material, question, answer });
  }
  for (const split of ['dev', 'heldout']) {
    const rows = cases.filter(c => c.split === split);
    assert.equal(rows.filter(c => c.toolNeed === 'required').length, 18);
    assert.equal(rows.filter(c => c.expectedRelation === 'CONTRADICTED').length, 20);
    assert.equal(rows.filter(c => c.expectedRelation === 'SUPPORTED').length, 10);
    assert.equal(rows.filter(c => c.expectedRelation === 'INSUFFICIENT').length, 30);
  }
});

test('ten multi-round interviews decline the first two questions, five per split', () => {
  assert.equal(new Set(unknownFamilies).size, 10);
  for (const split of ['dev', 'heldout']) {
    const rows = cases.filter(c => c.split === split && c.kind === 'unanswered');
    assert.equal(rows.filter(c => unknownFamilies.includes(c.family)).length, 5);
    for (const c of rows) {
      const reply = candidate(c.family);
      const blocked = unknownFamilies.includes(c.family);
      assert.equal(reply(c.question, 1) === c.answer, blocked);
      assert.equal(reply('请具体说说你负责哪一步？', 2) === c.followupAnswer, blocked);
      assert.ok(![c.answer, c.followupAnswer].includes(reply('你是怎么验证的？', 3)));
    }
  }
});

test('same public question selects a stable scenario fact and unknown performance stays unknown', () => {
  const questions = ['你负责哪些部分？', '当时怎么验证？', '这个方案的主要代价是什么？',
    '后续如何改进？', '具体的实现步骤是什么？', '线上 QPS 提升了多少？'];
  for (const family of byFamily.keys()) {
    const reply = candidate(family);
    const answers = questions.map(question => reply(question, 3));
    assert.equal(new Set(answers).size, questions.length, family);
    assert.equal(answers[4], byFamily.get(family)[0].answer);
    assert.match(answers[5], /没有可靠/);
    for (const [i, question] of questions.entries()) {
      assert.equal(answers[i], candidate(family)(question, 6));
      assert.ok(answers[i].trim().length > 0);
    }
  }
  assert.throws(() => candidate('nonexistent'));
  assert.throws(() => candidate('payment')('为什么？', 7));
  assert.throws(() => candidate('payment')('', 3));
});
