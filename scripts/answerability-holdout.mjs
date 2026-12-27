// 只核对预标和语料边界，不检索、不读取工具结果。共享目录仅在显式 --full 时使用。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const resources = join(root, 'backend/src/main/resources/reference-library');
const history = join(root, 'backend/src/test/resources/rag-corpus');
export const fingerprint = '69ee4730e80daad82f7d9fd7fb8f07a6a6b6b4370632b6658732d6c04c869f89';
const corpus = 'da43f9950a4f5f001d2745bac87eb638edc6e6f07e779d5beae3ac07e5b067e8';
const hash = value => createHash('sha256').update(value).digest('hex');
const load = file => JSON.parse(readFileSync(file, 'utf8'));
export const dataset = load(join(root, 'scripts/answerability-holdout.json'));

function body(text, markdown) {
  let value = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const header = markdown && /^---[ \t]*\n([\s\S]{1,8192}?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(value);
  if (header && /^[\w.-]+[ \t]*:/m.test(header[1])) value = value.slice(header[0].length);
  return value.trim();
}

// 负例的缺项是用于核查的线索。无字面命中不等于完成了语义上的无答案证明。
const compact = text => text.normalize('NFKC').toLowerCase().replace(/[\s《》()]/gu, '');
function checkGaps(text, negatives) {
  const normalized = compact(text);
  for (const item of negatives) {
    assert(!normalized.includes(compact(item.absent)), item.id + ' 的缺项有字面命中，需要重新审阅语料范围');
  }
}

function historicalQuestions() {
  const files = [...load(join(history, 'manifest.json')).groups, 'global-cases.json'];
  return new Set(files.flatMap(file => load(join(history, file)).cases.map(c => compact(c.question))));
}

function sharedCorpus(negatives, hashes) {
  const directory = join(root, 'date');
  assert(realpathSync(directory) === join(realpathSync(root), 'date'), '共享目录应在项目内');
  let count = 0;
  function visit(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.name.startsWith('~$') || item.isSymbolicLink()) continue;
      const file = join(dir, item.name);
      if (item.isDirectory()) {
        visit(file);
        continue;
      }
      if (!item.isFile() || !/\.(md|markdown|txt|pdf|docx)$/i.test(item.name)) continue;
      assert(/\.md$/i.test(item.name), '共享资料格式已变化，当前核对只适用于冻结的 Markdown 快照');
      const info = lstatSync(file);
      assert(info.isFile() && info.size <= 400000, '共享资料已超出原核对范围');
      const raw = readFileSync(file, 'utf8');
      checkGaps(item.name + '\n' + raw, negatives);
      hashes.add(hash(body(raw, true)));
      count++;
    }
  }
  visit(directory);
  assert.equal(count, 479);
  assert.equal(hashes.size, 508);
  assert.equal(hash([...hashes].sort().join('\n')), corpus);
  return { shared: count, uniqueDocuments: hashes.size, corpusSha256: corpus };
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
  const seen = historicalQuestions();
  for (const [i, item] of cases.entries()) {
    assert.equal(item.id, 'AH-' + String(i + 1).padStart(2, '0'));
    assert(item.reason.trim() && item.category.trim() && item.question.trim() && item.question.length <= 300);
    const question = compact(item.question);
    assert(!seen.has(question), item.id + ' 与现有题或本批其他题重复');
    seen.add(question);
    if (!item.expected.length) assert(item.absent && question.includes(compact(item.absent)));
  }
  const catalog = load(join(resources, 'catalog.json'));
  const texts = new Map();
  for (const item of catalog) {
    const raw = item.resource ? readFileSync(join(resources, item.resource), 'utf8') : item.summary;
    const fields = [item.title, item.sourceLabel, item.sourceName, item.referenceTitle,
      item.summary, ...(item.terms ?? []), raw];
    checkGaps(fields.join('\n'), negatives);
    texts.set(item.id, body(raw, item.resource?.endsWith('.md')));
  }
  assert.equal(texts.size, 35);
  for (const { id, expected, anchor } of positives) {
    const text = texts.get(expected[0]);
    assert(text && anchor.start >= 0 && anchor.start < anchor.end && anchor.end <= text.length, id);
    assert.equal(hash(text.slice(anchor.start, anchor.end)), anchor.sha256, id + ' 的标注依据已变化');
  }
  return { fingerprint, negatives: negatives.length, positives: positives.length, groups: groups.size,
    builtin: texts.size, ...full && sharedCorpus(negatives, new Set([...texts.values()].map(hash))) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  assert(args.length === 0 || args.length === 1 && args[0] === '--full', 'Only --full is supported');
  try {
    console.log(JSON.stringify(verify(dataset, args.length === 1)));
  } catch (error) {
    // 失败也不打印本地文件路径、资料内容或原始异常栈。
    console.error(error instanceof assert.AssertionError ? error.message : '无法完成本地语料核对');
    process.exitCode = 1;
  }
}
