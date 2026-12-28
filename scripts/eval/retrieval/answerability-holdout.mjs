// 只核对预标和语料边界，不检索、不读取工具结果。共享目录仅在显式 --full 时使用。
import assert from 'node:assert/strict';
import { checkCorpus, compact, hash, historicalCases, load, runHoldout } from './holdout-common.mjs';

export const fingerprint = '69ee4730e80daad82f7d9fd7fb8f07a6a6b6b4370632b6658732d6c04c869f89';
const corpus = 'da43f9950a4f5f001d2745bac87eb638edc6e6f07e779d5beae3ac07e5b067e8';
export const dataset = load(new URL('./answerability-holdout.json', import.meta.url));

function checkAnchor(text, { id, anchor }) {
  assert(text && anchor.start >= 0 && anchor.start < anchor.end && anchor.end <= text.length, id);
  assert.equal(hash(text.slice(anchor.start, anchor.end)), anchor.sha256, id + ' 的标注依据已变化');
}

export function verify(input, full = false) {
  assert.equal(input.schemaVersion, 'answerability-holdout-v1');
  assert.equal(input.corpusSha256, corpus);
  assert.equal(hash(JSON.stringify(input.cases)), fingerprint, '冻结题库已改变');
  const cases = input.cases;
  const negatives = cases.filter(c => c.expected.length === 0);
  const positives = cases.filter(c => c.expected.length === 1);
  assert.equal(cases.length, 36);
  assert.equal(negatives.length, 24);
  assert.equal(positives.length, 12);
  assert.equal(new Set(positives.map(c => c.expected[0])).size, 12);
  const groups = new Set(cases.map(c => c.group));
  assert.equal(groups.size, 12);
  for (const group of groups) {
    assert.equal(positives.filter(c => c.group === group).length, 1);
    assert.equal(negatives.filter(c => c.group === group).length, 2);
  }
  const seen = new Set(historicalCases().map(c => compact(c.question)));
  for (const [i, item] of cases.entries()) {
    assert.equal(item.id, 'AH-' + String(i + 1).padStart(2, '0'));
    assert(item.reason.trim() && item.category.trim() && item.question.trim() && item.question.length <= 300);
    const question = compact(item.question);
    assert(!seen.has(question), item.id + ' 与现有题或本批其他题重复');
    seen.add(question);
    if (!item.expected.length) assert(item.absent && question.includes(compact(item.absent)));
  }
  return { fingerprint, negatives: negatives.length, positives: positives.length, groups: groups.size,
    ...checkCorpus(cases, full, corpus, checkAnchor, ' 的缺项有字面命中，需要重新审阅语料范围') };
}

runHoldout(import.meta.url, dataset, verify, '无法完成本地语料核对');
