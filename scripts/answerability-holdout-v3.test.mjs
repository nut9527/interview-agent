import assert from 'node:assert/strict';
import test from 'node:test';
import { dataset as second } from './answerability-holdout-v2.mjs';
import { dataset, fingerprint, verify } from './answerability-holdout-v3.mjs';

test('第三批核对 235 道历史题、16 组对照及 16 段连续依据', () => {
  assert.deepEqual(verify(dataset), { fingerprint, groups: 16, negatives: 32, positives: 16, builtin: 35 });
});

test('识别仅改标点或大小写的历史题，以及相同来源中仅部分重叠的旧依据', () => {
  const old = second.cases.find(x => x.anchor && dataset.cases.some(y => y.expected[0] === x.expected[0]));
  const repeated = structuredClone(dataset);
  repeated.cases.find(x => x.anchor).question = '（' + old.question.toUpperCase() + '）！';
  assert.throws(() => verify(repeated), /题面重复/);
  const reused = structuredClone(dataset);
  const anchor = reused.cases.find(x => x.expected[0] === old.expected[0]).anchor;
  anchor.start = old.anchor.end - 1;
  anchor.end = old.anchor.end + 1;
  assert.throws(() => verify(reused), /依据重叠/);
});

test('不能沿用冻结指纹替换预标、依据、题序、快照或判读理由', () => {
  for (const change of [
    x => { x.cases.reverse(); },
    x => { x.corpusSha256 = '0'.repeat(64); },
    x => { x.cases.find(c => c.anchor).expected = []; },
    x => { x.cases.find(c => c.anchor).anchor.sha256 = '0'.repeat(64); },
    x => { x.cases.find(c => c.absent).reason += '。'; },
  ]) {
    const copy = structuredClone(dataset);
    change(copy);
    assert.throws(() => verify(copy), assert.AssertionError);
  }
});

test('只保留合成题与定位字段，不附带文档、链接和本机路径', () => {
  for (const item of dataset.cases) {
    const marker = item.expected.length ? 'anchor' : 'absent';
    assert.deepEqual(Object.keys(item).sort(), ['id', 'group', 'category', 'question', 'expected', 'reason', marker].sort());
    if (item.anchor) {
      assert.deepEqual(Object.keys(item.anchor).sort(), ['end', 'sha256', 'start']);
      assert.match(item.anchor.sha256, /^[0-9a-f]{64}$/);
    }
    assert.doesNotMatch(JSON.stringify(item), /(?:[a-z]:[\\/]|file:|https?:|(?:^|[\\/])date[\\/])/i);
  }
});
