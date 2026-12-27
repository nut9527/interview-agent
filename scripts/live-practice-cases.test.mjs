import assert from 'node:assert/strict';
import test from 'node:test';
import { samples, scenarios } from './live-practice-cases.mjs';
import { grade, requestFor, samples as previous } from './p1-transfer.mjs';

test('每题首次出现在换题场，原答与复练不能直接给出补齐证据', () => {
  assert.equal(new Set(scenarios.map(s => s.question)).size, 6);
  assert.equal(new Set(scenarios.map(s => s.id)).size, 6);
  assert.deepEqual(scenarios.map(s => s.expected).sort(),
    ['CONFLICT', 'FILLED', 'MISSING', 'REPEATED', 'UNFINISHED', 'UNKNOWN']);
  for (const s of scenarios) {
    const earlier = [s.prior, ...s.followups, ...s.retry];
    assert.equal(new Set(earlier).size, 5);
    assert(![...earlier, ...previous.map(p => p.question)].includes(s.question));
    assert.equal(s.answer === s.prior, s.expected === 'REPEATED');
    assert.equal(s.answer === null, s.expected === 'UNFINISHED');
    if (s.anchor) {
      assert(s.answer.includes(s.anchor));
      assert(![...earlier, s.question].some(text => text.includes(s.anchor)));
    }
  }
});

test('三分类只复核 L/M/N 的首次回答，预标、同题练习和环境信息不参与判定', () => {
  assert.deepEqual(samples.map(s => s.id), ['L', 'M', 'N']);
  for (const sample of samples) {
    const { prior, question, gap, answer, rule } = sample;
    const scenario = scenarios.find(s => s.id === sample.id);
    const input = JSON.parse(requestFor(scenario, 'offline', true).messages[1].content);
    assert.deepEqual(input, { prior, gap, question, rule, answer });
    const result = { linked: true, status: sample.expected, unknown: '', quote: sample.anchor ?? '' };
    assert.equal(grade(sample, result).pass, true);
    for (const quote of [prior, question, scenario.retry[0]])
      assert.equal(grade(sample, { ...result, quote }).pass, false);
    assert.equal(grade(sample, { ...result, linked: false }).pass, false);
  }
});
