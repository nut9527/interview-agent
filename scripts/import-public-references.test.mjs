import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { importPublicReferences } from './import-public-references.mjs';

const project = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const row = { id: 'test-article', title: '公共资料', topic: 'test', file: '资料.md', sourceLabel: '示例',
  url: 'https://example.org/demo', terms: ['测试'], summary: '公开示例摘要' };
const note = { id: 'test-note', title: '独立笔记', topic: 'demo', file: 'note.txt', sourceLabel: '示例' };

async function fixture(t) {
  const runtime = join(project, '.runtime');
  await mkdir(runtime, { recursive: true });
  assert.equal(await realpath(runtime), runtime);
  const folder = await mkdtemp(join(runtime, 'public-import-test-'));
  t.after(async () => {
    assert(folder.startsWith(runtime + sep + 'public-import-test-') && await realpath(folder) === folder);
    await rm(folder, { recursive: true });
  });
  const directory = join(folder, 'target'), input = join(folder, 'input');
  await mkdir(directory);
  await mkdir(input);
  const catalog = join(directory, 'catalog.json');
  await writeFile(catalog, '[]');
  const file = join(input, 'manifest.json');
  await writeFile(join(input, row.file), '# 标题\n这是公开内容。');
  await writeFile(join(input, note.file), '这条资料仅供应用内预览。');
  const run = async (rows, write = true) => {
    await writeFile(file, JSON.stringify(rows));
    return importPublicReferences(file, { directory, write });
  };
  return { directory, input, catalog, run };
}

test('only explicitly published documents enter the shared catalog, with one record per source', async t => {
  const { directory, input, catalog, run } = await fixture(t);
  const preview = await run([row, note], false);
  assert.equal(await readFile(catalog, 'utf8'), '[]');
  assert.deepEqual(await importPublicReferences(join(input, 'manifest.json')), preview);
  assert.deepEqual(await run([row, note]), preview);
  const entries = JSON.parse(await readFile(catalog, 'utf8'));
  assert.deepEqual(entries, preview);
  assert.equal(entries[0].referenceTitle, row.title);
  assert.equal(entries[1].url, undefined);
  assert.equal(await readFile(join(directory, entries[0].resource), 'utf8'), '# 标题\n这是公开内容。');
  await assert.rejects(run([row]), /Duplicate id/);
  await assert.rejects(run([{ ...row, id: 'new' }]), /Duplicate source URL/);
  await assert.rejects(run([{ ...note, id: 'new' }]), /Duplicate content/);
  assert.deepEqual(JSON.parse(await readFile(catalog, 'utf8')), preview);
});

test('a malformed batch never publishes an earlier record or reads outside the import directory', async t => {
  const { catalog, input, run } = await fixture(t);
  for (const changed of [
    { file: '../target/catalog.md' }, { file: '/notes.md' }, { id: '../../outside' },
    { sourceName: 'C:\\fake.md' }, { file: 'a.pdf' }, { url: 'file:///a' },
    { url: 'https://me@localhost' }, { url: 'https://example.org/page%xyz' },
    { terms: [] }, { resource: 'overwrite.md' }, { title: ' ' },
  ]) await assert.rejects(run([note, { ...row, ...changed }]));
  await writeFile(join(input, row.file), Buffer.from([0xff]));
  await assert.rejects(run([note, row]), /encoded data/);
  assert.equal(await readFile(catalog, 'utf8'), '[]');
});

test('write conflicts roll back only the new files and preserve an existing resource', async t => {
  const { directory, catalog, run } = await fixture(t);
  const imported = join(directory, 'imported');
  await mkdir(imported);
  const conflict = join(imported, 'test-note.txt');
  await writeFile(conflict, '保留原始文件');
  await assert.rejects(run([row, note]), { code: 'EEXIST' });
  assert.equal(await readFile(conflict, 'utf8'), '保留原始文件');
  assert.equal(await readFile(catalog, 'utf8'), '[]');
  await assert.rejects(readFile(join(imported, 'test-article.md')), { code: 'ENOENT' });
  await assert.rejects(readFile(catalog + '.next'), { code: 'ENOENT' });
});
