import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { guards } from './offline-branch-guard.mjs';
import { cases as original } from './behavior-cases.mjs';
import { cases as prior } from './quality-holdout.mjs';
import { cases as transfer } from './cache-transfer.mjs';
import { cases as fresh } from './scope-fresh.mjs';

test('frozen offline challenge excludes earlier documents, questions and answers', () => {
  assert.equal(createHash('sha256').update(JSON.stringify(guards)).digest('hex'),
    'f0f08a514c2053698982ad68664a133c56c88a37cfa5fd20d3b935afca33d447');
  assert.equal(guards.length, 32);
  assert.equal(new Set(guards.map(x => x.id)).size, guards.length);
  const priorRows = [...original, ...prior, ...transfer, ...fresh];
  for (const field of ['material', 'question', 'answer']) {
    const used = new Set(priorRows.map(r => r[field]));
    assert(guards.every(r => r[field].trim() && !used.has(r[field])));
  }
});

test('each challenge family contains two different chapters and two abstentions', () => {
  const families = Map.groupBy(guards, r => r.material);
  assert.equal(families.size, 8);
  for (const [material, group] of families) {
    const parts = material.split('\n\n');
    assert.equal(parts.length, 2);
    for (const p of parts) assert.match(p, /^# \p{Script=Han}{3,24}\n[^\n]+$/u);
    assert.notEqual(parts[0].split('\n')[0], parts[1].split('\n')[0]);
    assert.deepEqual(group.map(r => r.expected).sort(), [0, 0, 1, 2]);
  }
});

test('the challenge covers short references, question context and multi-branch ambiguity', () => {
  const headings = r => [...r.material.matchAll(/^# (.+)$/gm)].map(m => m[1]);
  const positives = guards.filter(r => r.expected > 0);
  assert(positives.some(r => !r.answer.includes(headings(r)[r.expected - 1]) &&
    r.question.includes(headings(r)[r.expected - 1])));
  assert(positives.some(r => headings(r).every(h => !r.answer.includes(h) && !r.question.includes(h))));
  assert(guards.some(r => r.expected === 0 && headings(r).every(h => r.answer.includes(h))));
});
