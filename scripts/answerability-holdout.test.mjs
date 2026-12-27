import test from 'node:test';
import assert from 'node:assert/strict';
import { dataset, fingerprint, verify } from './answerability-holdout.mjs';

test('核对冻结题序、历史题去重、十二组正负对照和可答来源的逐字锚点', () => {
  assert.deepEqual(verify(dataset), { fingerprint, negatives: 24, positives: 12, groups: 12, builtin: 35 });
});

test('改动题面、预标、说明、题序或正文摘要均不得沿用原测量基线', () => {
  for (const mutate of [
    x => { x.cases[0].question += '？'; },
    x => { x.cases[0].expected = ['java-map']; },
    x => { x.cases[0].reason = '未知'; },
    x => { x.cases.reverse(); },
    x => { x.cases.find(c => c.anchor).anchor.end--; },
    x => { x.corpusSha256 = 'a'.repeat(64); },
  ]) {
    const copy = structuredClone(dataset);
    mutate(copy);
    assert.throws(() => verify(copy), assert.AssertionError);
  }
});

test('预标不内嵌资料原文或路径，缺项与正例依据分列', () => {
  for (const item of dataset.cases) {
    const marker = item.expected.length ? 'anchor' : 'absent';
    assert.deepEqual(Object.keys(item).sort(), ['id', 'group', 'category', 'question', 'expected', 'reason', marker].sort());
    if (item.anchor) assert.deepEqual(Object.keys(item.anchor).sort(), ['end', 'sha256', 'start']);
    assert.doesNotMatch(JSON.stringify(item), /(?:[a-z]:[\\/]|file:|https?:|(?:^|[\\/])date[\\/])/i);
  }
});
