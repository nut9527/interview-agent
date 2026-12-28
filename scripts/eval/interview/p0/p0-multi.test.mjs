import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { auditStudy, cardsFor, studyReport } from '../../../p0-multi.mjs';
import { reserve, studyLimits } from './p0-design.mjs';

const read = name => JSON.parse(readFileSync(new URL('../../../../docs/evidence/p0-multi/' + name + '.json', import.meta.url)));
const a = read('runs-A'), b = read('runs-B');
const labelsA = read('reviews-A'), labelsB = read('reviews-B');

test('两项实验分别限额，重放所有请求的用量与缓存回执', () => {
  for (const data of [a,b]) {
    const limit = studyLimits[data.study];
    const used = auditStudy(data);
    assert(used.spent <= limit.cap && used.count <= limit.limit);
    assert.throws(() => reserve({ count: limit.limit, spent: 0 }, 40, 100, limit));
    assert.throws(() => reserve({ count: 0, spent: limit.cap - 651 }, 40, 100, limit));
    for (const mutate of [
      d => d.rows.pop(),
      d => { d.protocol = 'different'; },
      d => { d.rows[0].calls[0].total++; },
      d => { d.rows[0].calls[0].cached++; },
      d => { d.rows[0].attempts++; },
      d => { d.rows[1].answer += '。'; },
      d => { Object.values(d.plans)[0].source = 'a'.repeat(64); },
      d => { Object.values(d.plans)[0].fixture = 'b'.repeat(64); },
    ]) {
      const changed = structuredClone(data);
      mutate(changed);
      assert.throws(() => auditStudy(changed));
    }
  }
});

test('六轮不得跳轮、替换追问、遗漏能力或把中断算作完成', () => {
  for (const change of [
    r => r.rounds.pop(),
    r => { r.rounds[1].question = '替换'; },
    r => { r.rounds[1].answer = '替换'; },
    r => { r.rounds[1].round = 5; },
    r => { r.rounds[1].competency = 'unknown'; },
    r => { r.rounds[0].action = 'FINISH'; },
    r => { r.rounds.at(-1).summary = ''; },
    r => { r.rounds.at(-1).status = 'FAILED'; },
  ]) {
    const copy = structuredClone(a);
    change(copy.rows.find(r => r.status === 'SUCCEEDED'));
    assert.throws(() => auditStudy(copy));
  }
});

test('成对版本、实际指引、修复、归档原题及反例都必须匹配', () => {
  for (const change of [
    rows => { rows[0].history += '。'; },
    rows => { rows[0].relation = 'DISPUTED'; },
    rows => { rows[0].stale = true; },
    rows => { rows.find(r => !r.targetPair).retrieved = 1; },
    rows => { rows.find(r => r.batch === 'memoryNext').guidance[0] = 'NONE'; },
    rows => { rows.find(r => r.batch === 'replayNext').guidance = []; },
    rows => { rows.find(r => !r.repairs).beforeRepair = '多余的问句'; },
  ]) {
    const copy = structuredClone(b);
    change(copy.rows);
    assert.throws(() => auditStudy(copy));
  }
});

test('匿名盲评不含内部目标，缺标、重复、越界或相互矛盾的判定均会被拒绝', () => {
  for (const [data, labels] of [[a,labelsA], [b,labelsB]]) {
    const cards = cardsFor(data);
    assert.deepEqual(cardsFor({ rows: [...data.rows].reverse() }), cards);
    for (const item of cards) {
      assert.deepEqual(Object.keys(item), data === a ? ['card','turns'] : ['card','question','answer','history','next']);
      for (const round of item.turns ?? []) {
        assert.deepEqual(Object.keys(round), ['question','answer','feedback','next', ...(round.summary ? ['summary'] : [])]);
      }
    }
    assert.throws(() => studyReport(data, labels.slice(1)));
    assert.throws(() => studyReport(data, [...labels,labels[0]]));
  }
  assert.throws(() => studyReport(a, labelsA.map(r => ({...r, stale:[1]}))));
  assert.throws(() => studyReport(b, labelsB.map(r => ({...r, repeat:true, effective:true}))));
});

test('B 新题和历史题各自配对，定向回归不替换首次结果', () => {
  const { groups: g, usage } = studyReport(b, labelsB);
  const initial = [g.memoryOld, g.memoryNext, g.replayOld, g.replayNext];
  assert.deepEqual(initial.map(m => [m.planned,m.pairs,m.effective,m.repeat,m.partial,m.unsupported,m.tokens]), [
    [6,4,6,0,1,0,38293], [6,4,4,0,0,0,45315], [8,4,8,0,1,0,48517], [8,4,8,0,0,0,42877],
  ]);
  assert.equal(g.memoryOrder.planned, 4);
  assert.equal(usage.spent - g.memoryOrder.tokens, 175002);
  assert.equal(usage.count - g.memoryOrder.calls, 32);
  const copy = structuredClone(b);
  for (const row of copy.rows.filter(r => r.id === 'corrected')) row.answer += '。';
  assert.throws(() => auditStudy(copy));
});

test('六轮基线保留失败分母，定向补丁复跑独立计分', () => {
  const { groups: g, usage } = studyReport(a, labelsA);
  assert.deepEqual([g.base, g.tuned].map(m => [m.planned,m.finished,m.submitted,m.firstHit,m.calls,m.finalRepairs,m.tokens]),
    [[6,6,36,1,77,2,337544],[6,4,29,5,80,13,385569]]);
  assert.equal(g.tuned.changedValue, 3);
  assert.equal(g.tuned.secondValue, 5);
  assert.deepEqual(g.tuned.failures, [['d1',3,'MODEL_OUTPUT_INVALID'], ['d3',4,'MODEL_ACTION_INVALID']]);
  assert.equal(usage.spent - g.dialogFix.tokens, 723113);
  assert.equal(usage.count - g.dialogFix.calls, 157);
  assert.equal(a.plans.dialogFix.source,b.plans.memoryOrder.source);
  assert.equal(g.dialogFix.planned, 2);
});

test('补丁只用于已知问题回归，终轮必须完结，协议拒绝与重复追问不得复现', () => {
  const { groups: aGroups, usage: aUsage } = studyReport(a, labelsA);
  const { groups: bGroups, usage: bUsage } = studyReport(b, labelsB);
  assert.deepEqual(aUsage, { count: 181, spent: 830201 });
  assert.deepEqual(bUsage, { count: 36, spent: 197618 });
  const fix = aGroups.dialogFix, memory = bGroups.memoryOrder;
  assert.deepEqual([fix.finished,fix.covered,fix.changedValue,fix.rejected,fix.calls], [2,2,2,0,24]);
  assert.deepEqual([memory.effective,memory.repeat,memory.partial,memory.unsupported,memory.transfer], [4,0,0,0,0]);
});
