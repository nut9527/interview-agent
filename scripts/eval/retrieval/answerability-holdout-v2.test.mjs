import assert from 'node:assert/strict';
import test from 'node:test';
import { dataset, fingerprint, verify } from './answerability-holdout-v2.mjs';

test('校验第二批独立题、分组及全部正例来源的连续依据', () => {
  assert.deepEqual(verify(dataset), { fingerprint, groups: 16, negatives: 32, positives: 16, builtin: 35 });
});

test('拒绝沿用原指纹修改题序、问题、材料、预标或依据', () => {
  for (const change of [
    x => { x.cases.reverse(); },
    x => { x.cases[1].question += '？'; },
    x => { x.corpusSha256 = '0'.repeat(64); },
    x => { x.cases.find(c => c.anchor).expected = []; },
    x => { x.cases.find(c => c.anchor).anchor.start++; },
    x => { x.cases.find(c => c.absent).reason += '。'; },
  ]) {
    const copy = structuredClone(dataset);
    change(copy);
    assert.throws(() => verify(copy), assert.AssertionError);
  }
});

test('仅保留合成题面、预标与定位，不嵌入原句或路径', () => {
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
