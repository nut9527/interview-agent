// 与第一批共用同一语料指纹。只核对题面、依据和资料范围，不读取程序实现或检索结果。
import assert from 'node:assert/strict';
import { checkCorpus, hash, historicalCases, load, runHoldout, validateGroups } from './holdout-common.mjs';
import { dataset as previous, verify as verifyPrevious } from './answerability-holdout.mjs';

export const fingerprint = 'a42a6aaf5b7e70ab40cf09452e3265d94799371f23bccb61546a6c0dd8ec6acc';
export const dataset = load(new URL('./answerability-holdout-v2.json', import.meta.url));

function validateCases(cases) {
  const old = historicalCases();
  assert.equal(old.length, 151);
  const priorSources = new Set(previous.cases.flatMap(q => q.expected));
  validateGroups(cases, {
    prefix: 'AV2-', old: [...old, ...previous.cases],
    validQuestion: question => question.trim(),
    validGap: absent => absent,
    checkSource: ({ id, expected }) => assert(!priorSources.has(expected[0]), id),
  });
}

export function verifyCorpus(cases, full) {
  return checkCorpus(cases, full, previous.corpusSha256, (body, { id, anchor }) => {
    const { start, end, sha256 } = anchor;
    assert(body && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= body.length, id);
    const span = body.slice(start, end);
    assert(span.trim() && body.indexOf(span) === body.lastIndexOf(span), id + ' 的定位应当唯一');
    assert.equal(hash(span), sha256, id + ' 的依据已变化');
  });
}

export function verify(input, full = false) {
  verifyPrevious(previous);
  assert.equal(input.schemaVersion, 'answerability-holdout-v2');
  assert.equal(input.corpusSha256, previous.corpusSha256);
  assert.equal(hash(JSON.stringify(input.cases)), fingerprint, '冻结题库已改变');
  validateCases(input.cases);
  return { fingerprint, groups: 16, negatives: 32, positives: 16, ...verifyCorpus(input.cases, full) };
}

runHoldout(import.meta.url, dataset, verify);
