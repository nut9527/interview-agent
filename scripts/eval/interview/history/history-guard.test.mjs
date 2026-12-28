import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cases as original } from '../../../behavior-cases.mjs';
import { cases as prior } from '../../../quality-holdout.mjs';
import { cases as transfer } from '../../../cache-transfer.mjs';
import { cases as radio } from '../../../scope-fresh.mjs';
import { guards as previousGuards } from '../../../offline-branch-guard.mjs';
import { guards } from './history-guard.mjs';

const titles = r => [...r.material.matchAll(/^# (.+)$/gm)].map(m => m[1]);

test('new alias challenge is frozen and disjoint from all five prior sets', () => {
  assert.equal(createHash('sha256').update(JSON.stringify(guards)).digest('hex'),
    'c4bbcb4a5abcf31ea10235aa7c8e2d87f1c29ffbe0df38d925b0841b60cfae82');
  assert.equal(guards.length, 32);
  assert(Object.isFrozen(guards) && guards.every(Object.isFrozen));
  const earlier = [...original, ...prior, ...transfer, ...radio, ...previousGuards];
  for (const field of ['id', 'question', 'answer', 'material']) {
    const used = new Set(earlier.map(r => r[field]));
    const values = guards.map(r => r[field]);
    assert.equal(new Set(values).size, field === 'material' ? 8 : 32);
    assert(values.every(v => v.trim().length && !used.has(v)));
  }
  const usedTitles = new Set(earlier.flatMap(titles));
  assert(guards.flatMap(titles).every(title => !usedTitles.has(title)));
});

test('each material has two Chinese peer headings, two positives and two abstentions', () => {
  for (const [material, rows] of Map.groupBy(guards, r => r.material)) {
    const parts = material.split('\n\n');
    assert.equal(parts.length, 2);
    for (const part of parts) assert.match(part, /^# \p{Script=Han}{3,24}\n[^#\n]+$/u);
    assert.equal(new Set(titles(rows[0])).size, 2);
    assert.deepEqual(rows.map(r => r.expected).sort(), [0, 0, 1, 2]);
    for (const row of rows)
      assert.deepEqual(Object.keys(row).sort(), ['answer', 'expected', 'id', 'material', 'question']);
  }
});

test('positive aliases and ambiguous or unrelated answers both occur', () => {
  const positives = guards.filter(r => r.expected > 0);
  const abstain = guards.filter(r => r.expected === 0);
  assert(positives.filter(r => titles(r).every(h => !r.question.includes(h) && !r.answer.includes(h))).length >= 8);
  assert(positives.some(r => r.question.includes(titles(r)[r.expected - 1]) &&
    !r.answer.includes(titles(r)[r.expected - 1])));
  assert(abstain.some(r => titles(r).every(h => r.answer.includes(h))));
  assert(abstain.some(r => titles(r).some(h => r.question.includes(h)) &&
    titles(r).every(h => !r.answer.includes(h))));
  for (const word of ['普通', '批量', '同事', '未接手', '成功'])
    assert(abstain.some(r => r.answer.includes(word)));
});
