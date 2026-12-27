import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { samples, grade, fingerprint, revised, report, requestFor, reserve } from './p1-transfer.mjs';

const runs = JSON.parse(readFileSync(new URL('../docs/evidence/p1-transfer.json', import.meta.url)));
test('三种能力和三类预标交叉，隐藏预标，二次仅改变缺失引文的约束', () => {
  assert.equal(samples.length, 9);
  assert.equal(new Set(samples.map(s => s.skill)).size, 3);
  assert.equal(new Set(samples.map(s => [s.skill, s.expected].join('/'))).size, 9);
  assert.deepEqual(runs.map(r => r.fingerprint), [fingerprint, revised]);
  for (const [pass, run] of runs.entries()) {
    assert.equal(run.model, 'deepseek-flash');
    for (const [i, row] of run.rows.entries()) {
      const req = requestFor(samples[i], run.model, pass === 1);
      assert.deepEqual(Object.keys(JSON.parse(req.messages[1].content)), ['prior', 'gap', 'question', 'rule', 'answer']);
      assert.equal(createHash('sha256').update(JSON.stringify(req)).digest('hex'), row.requestSha256);
      assert.equal(reserve(req, i, i * run.allowance), run.allowance);
    }
  }
});

test('逐项复算，不剔除旧版格式失败，不将复核成功视作学习达标', () => {
  const [base, next] = runs.map(report);
  assert.deepEqual([base.planned, base.correct, next.correct], [9, 6, 9]);
  assert.deepEqual(base.checks.filter(r => !r.pass).map(r => r.id), ['G', 'H', 'I']);
  for (const run of [base, next]) {
    assert.equal(run.independentlyFilled, 3);
    assert(run.checks.every(r => r.expected === r.observed));
    assert.equal(run.linked, 9);
  }
  assert.equal(base.input + next.input, 4773);
  assert.equal(base.output + next.output, 932);
  assert.equal(base.tokens + next.tokens, 5705);
  const req = requestFor(samples[0], runs[0].model);
  assert.throws(() => reserve(req, 0, 45501));
  assert.throws(() => reserve({ ...req, max_tokens: 16000 }, 0, 0));
  assert.throws(() => reserve(req, 9, 0));
  const corrupted = structuredClone(runs[0]);
  corrupted.rows[0].usage.kind = 'UNKNOWN';
  assert.throws(() => report(corrupted));
});

test('旧答、题干、编造或部分引文不能独立支撑补齐', () => {
  for (const quote of [samples[0].prior, samples[0].question, '笼统复述', '更新时要求']) {
    assert.equal(grade(samples[0], { status: 'FILLED', linked: true, unknown: '', quote }).pass, false);
  }
  assert.equal(grade(samples[0], null).pass, false);
});
