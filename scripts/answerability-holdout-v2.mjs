// 与第一批共用同一语料指纹。只核对题面、依据和资料范围，不读取程序实现或检索结果。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataset as previous, verify as verifyPrevious } from './answerability-holdout.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const resources = join(root, 'backend/src/main/resources/reference-library');
const history = join(root, 'backend/src/test/resources/rag-corpus');
const hash = input => createHash('sha256').update(input).digest('hex');
const load = file => JSON.parse(readFileSync(file, 'utf8'));
const compact = text => text.normalize('NFKC').toLowerCase().replace(/[\s《》()]/gu, '');
const key = text => compact(text).replace(/\p{P}/gu, '');
export const fingerprint = 'a42a6aaf5b7e70ab40cf09452e3265d94799371f23bccb61546a6c0dd8ec6acc';
export const dataset = load(join(root, 'scripts/answerability-holdout-v2.json'));

function validateCases(cases) {
  const historyFiles = [...load(join(history, 'manifest.json')).groups, 'global-cases.json'];
  const old = historyFiles.flatMap(file => load(join(history, file)).cases);
  assert.equal(old.length, 151);
  const seen = new Set([...old, ...previous.cases].map(q => key(q.question)));
  const priorSources = new Set(previous.cases.flatMap(q => q.expected));
  const sources = new Set();
  const groups = new Map();
  const families = new Map();
  assert.equal(cases.length, 48);
  for (const [i, item] of cases.entries()) {
    const { id, question, reason, category, group, expected, anchor, absent } = item;
    assert.equal(id, 'AV2-' + String(i + 1).padStart(2, '0'));
    assert(question.trim() && question.length <= 300 && reason.trim() && category.trim() && group.trim(), id);
    assert(!seen.has(key(question)), id + ' 题面重复');
    seen.add(key(question));
    if (!groups.has(group)) groups.set(group, { yes: 0, no: 0 });
    if (expected.length === 1) {
      groups.get(group).yes++;
      assert(anchor && !absent && !priorSources.has(expected[0]), id);
      sources.add(expected[0]);
    } else {
      groups.get(group).no++;
      assert(!anchor && expected.length === 0 && absent && compact(question).includes(compact(absent)), id);
      families.set(category, (families.get(category) ?? 0) + 1);
    }
  }
  assert.equal(sources.size, 16);
  assert.equal(groups.size, 16);
  for (const counts of groups.values()) assert.deepEqual(counts, { yes: 1, no: 2 });
  assert.equal(families.size, 8);
  for (const count of families.values()) assert.equal(count, 4);
}

// 只接受本批冻结的 Markdown 目录。新格式、缺件或新增文件都需单独复核。
function visitShared(add) {
  const directory = join(root, 'date');
  assert(realpathSync(directory) === join(realpathSync(root), 'date'), '共享目录必须位于项目内');
  function visit(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.name.startsWith('~$') || item.isSymbolicLink()) continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) visit(path);
      if (!item.isFile() || !/\.(md|markdown|txt|pdf|docx)$/i.test(item.name)) continue;
      const info = lstatSync(path);
      assert(/\.md$/i.test(item.name) && info.isFile() && info.size <= 400000, '共享资料格式或大小已变化');
      add(readFileSync(path, 'utf8'), true, [item.name]);
    }
  }
  visit(directory);
}

export function verifyCorpus(cases, full) {
  const hashes = new Set();
  const gaps = cases.filter(c => c.absent).map(c => [c.id, compact(c.absent)]);
  let total = 0;
  const add = (raw, markdown, fields) => {
    const search = compact([...fields, raw].join('\n'));
    for (const [id, needle] of gaps) assert(!search.includes(needle), id + ' 的缺项需重新复核');
    let body = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const header = markdown && /^---[ \t]*\n([\s\S]{1,8192}?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(body);
    if (header && /^[\w.-]+[ \t]*:/m.test(header[1])) body = body.slice(header[0].length);
    body = body.trim();
    hashes.add(hash(body));
    total++;
    return body;
  };
  const texts = new Map();
  for (const item of load(join(resources, 'catalog.json'))) {
    const raw = item.resource ? readFileSync(join(resources, item.resource), 'utf8') : item.summary;
    texts.set(item.id, add(raw, item.resource?.endsWith('.md'), [item.title, item.sourceLabel, item.sourceName,
      item.referenceTitle, item.summary, ...(item.terms ?? [])]));
  }
  assert.equal(texts.size, 35);
  for (const { id, expected, anchor } of cases.filter(c => c.anchor)) {
    const body = texts.get(expected[0]);
    const { start, end, sha256 } = anchor;
    assert(body && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= body.length, id);
    const span = body.slice(start, end);
    assert(span.trim() && body.indexOf(span) === body.lastIndexOf(span), id + ' 的定位应当唯一');
    assert.equal(hash(span), sha256, id + ' 的依据已变化');
  }
  if (!full) return { builtin: texts.size };
  visitShared(add);
  assert.equal(total, 514);
  assert.equal(hashes.size, 508);
  const corpusSha256 = hash([...hashes].sort().join('\n'));
  assert.equal(corpusSha256, previous.corpusSha256);
  return { builtin: texts.size, shared: total - texts.size, uniqueDocuments: hashes.size, corpusSha256 };
}

export function verify(input, full = false) {
  verifyPrevious(previous);
  assert.equal(input.schemaVersion, 'answerability-holdout-v2');
  assert.equal(input.corpusSha256, previous.corpusSha256);
  assert.equal(hash(JSON.stringify(input.cases)), fingerprint, '冻结题库已改变');
  validateCases(input.cases);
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
