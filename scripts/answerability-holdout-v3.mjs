// 只校验留出题和资料快照，不接触检索服务、候选名单或测量结果。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataset as first } from './answerability-holdout.mjs';
import { dataset as second, verify as verifySecond, verifyCorpus } from './answerability-holdout-v2.mjs';

const read = url => JSON.parse(readFileSync(url, 'utf8'));
const history = new URL('../backend/src/test/resources/rag-corpus/', import.meta.url);
const compact = value => value.normalize('NFKC').toLowerCase().replace(/[\s《》()]/gu, '');
const key = value => compact(value).replace(/\p{P}/gu, '');
export const dataset = read(new URL('./answerability-holdout-v3.json', import.meta.url));
export const fingerprint = 'c75f6bba26e62fac63a992dadc0069ad5ec8bf2345846301b6c671a410b63d10';

function validateCases(cases) {
  const files = [...read(new URL('manifest.json', history)).groups, 'global-cases.json'];
  const prior = [...first.cases, ...second.cases];
  const old = [...files.flatMap(file => read(new URL(file, history)).cases), ...prior];
  assert.equal(old.length, 235);
  const seen = new Set(old.map(item => key(item.question)));
  const groups = new Map();
  const sources = new Set();
  const categories = new Map();
  assert.equal(cases.length, 48);
  for (const [index, item] of cases.entries()) {
    const { id, question, reason, group, category, expected, anchor, absent } = item;
    assert.equal(id, 'AV3-' + String(index + 1).padStart(2, '0'));
    const normalized = key(question);
    assert(normalized && question.length <= 300 && reason.trim() && group.trim() && category.trim(), id);
    assert(!seen.has(normalized), id + ' 题面重复');
    seen.add(normalized);
    if (!groups.has(group)) groups.set(group, { yes: 0, no: 0 });
    if (expected.length === 1) {
      groups.get(group).yes++;
      sources.add(expected[0]);
      assert(anchor && !absent, id);
      // 允许使用同一来源的其他片段，不能复用前两批已用作依据的文字区间。
      for (const old of prior.filter(c => c.expected[0] === expected[0])) {
        assert(anchor.end <= old.anchor.start || anchor.start >= old.anchor.end, id + ' 依据重叠');
      }
    } else {
      groups.get(group).no++;
      assert(!anchor && expected.length === 0 && compact(absent) && compact(question).includes(compact(absent)), id);
      categories.set(category, (categories.get(category) ?? 0) + 1);
    }
  }
  assert.equal(sources.size, 16);
  assert.equal(groups.size, 16);
  for (const counts of groups.values()) assert.deepEqual(counts, { yes: 1, no: 2 });
  assert.equal(categories.size, 8);
  for (const n of categories.values()) assert.equal(n, 4);
}

export function verify(input, full = false) {
  assert.equal(input.schemaVersion, 'answerability-holdout-v3');
  assert.equal(input.corpusSha256, second.corpusSha256);
  validateCases(input.cases);
  const sha = createHash('sha256').update(JSON.stringify(input.cases)).digest('hex');
  assert.equal(sha, fingerprint, '冻结题库已改变');
  verifySecond(second);
  return { fingerprint, groups: 16, negatives: 32, positives: 16, ...verifyCorpus(input.cases, full) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  assert(args.length === 0 || args.length === 1 && args[0] === '--full', 'Only --full is supported');
  try {
    console.log(JSON.stringify(verify(dataset, args.length === 1)));
  } catch (error) {
    console.error(error instanceof assert.AssertionError ? error.message : '本地语料核对失败');
    process.exitCode = 1;
  }
}
