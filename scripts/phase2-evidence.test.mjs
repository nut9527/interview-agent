// 离线核对登记数据，不读取真实密钥，不重新发起模型请求。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cases } from './phase2-cases.mjs';
import { summarize } from './phase2-results.mjs';

const load = name => JSON.parse(readFileSync(new URL('../docs/evidence/phase2/' + name + '.json',import.meta.url)));
const {batches, configs, total, summary, fixtureSha256} = load('manifest');
const sets = Object.keys(summary);

test('every answer variant is represented once in each comparison, including uncommitted attempts', () => {
  assert.equal(createHash('sha256').update(JSON.stringify(cases)).digest('hex'), fixtureSha256);
  for (const name of sets) {
    const all = load(name);
    const rows = all.filter(r => r.group === 'first');
    assert.deepEqual(rows.map(r=>r.label).sort(),cases.map(c=>c.id).sort());
    assert.deepEqual(summarize(rows),summary[name]);
    assert.equal(all.filter(r=>r.group === 'prefetch').length,1);
    for (const row of rows) {
      assert.equal(row.need,cases.find(c=>c.id === row.label).toolNeed);
      assert.equal(row.route,'TOOL');
      assert(row.review.note);
      if (row.status === 'SUCCEEDED') {
        assert.equal(row.evaluation.observed + row.evaluation.unknown, 6);
        assert(row.next);
      } else {
        assert(!row.next && !row.evaluation && row.error);
      }
    }
  }
});

test('provider tokens, calls and batch ceilings reconcile independently of outcome', () => {
  const all = [...sets, 'setup', 'pilot', 'extended', 'retest'].flatMap(load);
  for (const b of batches) {
    const config = configs[b.version];
    assert.equal(config.loopPolicy,'A1');
    const rows = all.filter(r=>r.batch === b.batch);
    assert(rows.length && b.calls <= b.limit);
    for (const key of ['tokens','calls','output','input']) assert.equal(rows.reduce((n,r)=>n+r[key],0),b[key]);
    assert.equal(b.tokens,b.input+b.output);
    for (const row of rows) {
      assert.equal(row.unknown,0);
      assert(row.tools.every(t=>['prefetch','model'].includes(t.actor)));
    }
  }
  for (const key of ['tokens','calls','output','input']) assert.equal(all.reduce((n,r)=>n+r[key],0),total[key]);
  assert.equal(total.unknown,0);
});

test('the second answer and the prefetch control cannot inflate the paired scores', () => {
  const expected = cases.filter(c => c.kind === 'unanswered').map(c => c.id + '-second').sort();
  for (const name of sets) {
    const all = load(name);
    const second = all.filter(r => r.group === 'second');
    assert.deepEqual(second.map(r => r.label).sort(), expected);
    for (const row of second) {
      assert.equal(all.find(r => r.label === row.label.slice(0, -7)).status, 'SUCCEEDED');
      assert.equal(row.expected, undefined);
    }
    const control = all.find(r => r.group === 'prefetch');
    assert.equal(control.label, 'payment-wrong-prefetch');
    assert(control.tools.some(t => t.actor === 'prefetch' && t.hiddenVisible));
    assert(all.find(r => r.label === 'payment-wrong').tools.some(t => t.actor === 'model' && t.delivered));
  }
});

test('a finished trial needs both openings and the complete 6+3 sequence in the same batch', () => {
  const trials = new Map();
  for (const row of ['pilot','extended','retest'].flatMap(load)) {
    const id = row.label.match(/^m([1-5])-(main|retry)-\d$/)[1];
    const key = row.batch + '/' + id;
    if (!trials.has(key)) trials.set(key, []);
    trials.get(key).push(row);
  }
  const finished = new Set();
  for (const [key, rows] of trials) {
    const sequence = ['main-0','main-1','main-2','main-3','main-4','main-5','main-6',
      'retry-0','retry-1','retry-2','retry-3'];
    assert.deepEqual(rows.map(r => r.label.slice(3)), sequence.slice(0, rows.length));
    assert(rows.slice(0, -1).every(r => r.status === 'SUCCEEDED'));
    if (rows.at(-1).status === 'FAILED') {
      assert(rows.at(-1).error && !rows.at(-1).evaluation);
      continue;
    }
    assert.equal(rows.length, sequence.length);
    for (const i of [6, 10]) assert.equal(rows[i].action, 'FINISH');
    finished.add(key);
  }
  assert.equal(trials.size, 8);
  assert.equal(finished.size, 5);
  assert.deepEqual(finished, new Set(batches.flatMap(b => b.completed.map(c => b.batch + '/' + c.scenario))));
});
