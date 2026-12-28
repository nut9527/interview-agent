// 三批留出题共用的只读核对。题库指纹、历史范围和依据复用规则由各批指定。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const resources = join(root, 'backend/src/main/resources/reference-library');
const history = join(root, 'backend/src/test/resources/rag-corpus');
export const hash = input => createHash('sha256').update(input).digest('hex');
export const load = file => JSON.parse(readFileSync(file, 'utf8'));
export const compact = text => text.normalize('NFKC').toLowerCase().replace(/[\s《》()]/gu, '');
export const key = text => compact(text).replace(/\p{P}/gu, '');

export function historicalCases() {
  const files = [...load(join(history, 'manifest.json')).groups, 'global-cases.json'];
  return files.flatMap(file => load(join(history, file)).cases);
}

// 第二、三批均为 16 组，每组一正两负。题面和缺项的非空判据不同。
export function validateGroups(cases, { prefix, old, validQuestion, validGap, checkSource }) {
  const seen = new Set(old.map(item => key(item.question)));
  const groups = new Map();
  const sources = new Set();
  const categories = new Map();
  assert.equal(cases.length, 48);
  for (const [index, item] of cases.entries()) {
    const { id, question, reason, group, category, expected, anchor, absent } = item;
    assert.equal(id, prefix + String(index + 1).padStart(2, '0'));
    const normalized = key(question);
    assert(validQuestion(question) && question.length <= 300 && reason.trim() && group.trim() && category.trim(), id);
    assert(!seen.has(normalized), id + ' 题面重复');
    seen.add(normalized);
    if (!groups.has(group)) groups.set(group, { yes: 0, no: 0 });
    if (expected.length === 1) {
      groups.get(group).yes++;
      sources.add(expected[0]);
      assert(anchor && !absent, id);
      checkSource(item);
    } else {
      groups.get(group).no++;
      assert(!anchor && expected.length === 0 && validGap(absent) && compact(question).includes(compact(absent)), id);
      categories.set(category, (categories.get(category) ?? 0) + 1);
    }
  }
  assert.equal(sources.size, 16);
  assert.equal(groups.size, 16);
  for (const counts of groups.values()) assert.deepEqual(counts, { yes: 1, no: 2 });
  assert.equal(categories.size, 8);
  for (const n of categories.values()) assert.equal(n, 4);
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

// 缺项只是复核线索，无字面命中不等于语义上无答案。
export function checkCorpus(cases, full, fingerprint, checkAnchor, gapMessage = ' 的缺项需重新复核') {
  const hashes = new Set();
  const gaps = cases.filter(c => c.absent).map(c => [c.id, compact(c.absent)]);
  let total = 0;
  const add = (raw, markdown, fields) => {
    const search = compact([...fields, raw].join('\n'));
    for (const [id, needle] of gaps) assert(!search.includes(needle), id + gapMessage);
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
  for (const item of cases.filter(c => c.anchor)) checkAnchor(texts.get(item.expected[0]), item);
  if (!full) return { builtin: texts.size };
  visitShared(add);
  assert.equal(total, 514);
  assert.equal(hashes.size, 508);
  const corpusSha256 = hash([...hashes].sort().join('\n'));
  assert.equal(corpusSha256, fingerprint);
  return { builtin: texts.size, shared: total - texts.size, uniqueDocuments: hashes.size, corpusSha256 };
}

export function runHoldout(url, dataset, verify, failure = '本地语料核对失败') {
  if (!process.argv[1] || resolve(process.argv[1]) !== fileURLToPath(url)) return;
  const args = process.argv.slice(2);
  assert(args.length === 0 || args.length === 1 && args[0] === '--full', 'Only --full is supported');
  try {
    console.log(JSON.stringify(verify(dataset, args.length === 1)));
  } catch (error) {
    // 只报告断言，避免暴露私有语料的路径和内容。
    console.error(error instanceof assert.AssertionError ? error.message : failure);
    process.exitCode = 1;
  }
}
