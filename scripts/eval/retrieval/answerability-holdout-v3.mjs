// 只校验留出题和资料快照，不接触检索服务、候选名单或测量结果。
import assert from 'node:assert/strict';
import { compact, hash, historicalCases, key, load, runHoldout, validateGroups } from './holdout-common.mjs';
import { dataset as first } from './answerability-holdout.mjs';
import { dataset as second, verify as verifySecond, verifyCorpus } from './answerability-holdout-v2.mjs';

export const dataset = load(new URL('./answerability-holdout-v3.json', import.meta.url));
export const fingerprint = 'c75f6bba26e62fac63a992dadc0069ad5ec8bf2345846301b6c671a410b63d10';

function validateCases(cases) {
  const prior = [...first.cases, ...second.cases];
  const old = [...historicalCases(), ...prior];
  assert.equal(old.length, 235);
  validateGroups(cases, {
    prefix: 'AV3-', old,
    validQuestion: key,
    validGap: compact,
    checkSource({ id, expected, anchor }) {
      // 允许使用同一来源的其他片段，不能复用前两批已用作依据的文字区间。
      for (const old of prior.filter(c => c.expected[0] === expected[0])) {
        assert(anchor.end <= old.anchor.start || anchor.start >= old.anchor.end, id + ' 依据重叠');
      }
    },
  });
}

export function verify(input, full = false) {
  assert.equal(input.schemaVersion, 'answerability-holdout-v3');
  assert.equal(input.corpusSha256, second.corpusSha256);
  validateCases(input.cases);
  const sha = hash(JSON.stringify(input.cases));
  assert.equal(sha, fingerprint, '冻结题库已改变');
  verifySecond(second);
  return { fingerprint, groups: 16, negatives: 32, positives: 16, ...verifyCorpus(input.cases, full) };
}

runHoldout(import.meta.url, dataset, verify);
