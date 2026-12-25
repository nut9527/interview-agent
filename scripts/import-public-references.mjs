// 只发布清单明确列出的公共资料，不扫描个人知识库。默认预演，--write 才写入源码目录。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const project = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const library = join(project, 'backend', 'src', 'main', 'resources', 'reference-library');
const utf8 = new TextDecoder('utf-8', { fatal: true });
const allowed = new Set(['id', 'title', 'topic', 'sourceLabel', 'sourceName', 'file',
  'url', 'summary', 'terms', 'referenceTitle']);

async function checkedPath(parent, path) {
  const full = resolve(parent, path);
  assert(full.startsWith(parent + sep) && await realpath(full) === full, 'Path outside allowed directory or symbolic link');
  return full;
}

function label(value, max, name) {
  assert(typeof value === 'string' && value.trim() && value.length <= max && !/\p{Cc}/u.test(value), 'Invalid ' + name);
  return value.trim();
}

function metadata(row) {
  assert(Object.keys(row).every(key => allowed.has(key)), 'Unknown field in public manifest');
  const id = label(row.id, 80, 'id');
  assert(/^[a-z0-9][a-z0-9-]*$/.test(id) && !/^(con|prn|aux|nul|com\d|lpt\d|global-[0-9a-f]{64})$/.test(id), 'Invalid id');
  const file = label(row.file, 512, 'file');
  assert(!file.includes(':') && !file.split(/[/\\]/).some(p => !p || p === '..' || p === '.'), 'Invalid source path');
  assert(/\.(md|markdown|txt)$/i.test(file), 'Only UTF-8 Markdown/TXT documents are supported');
  const entry = {
    id, title: label(row.title, 160, 'title'), topic: label(row.topic, 64, 'topic'),
    sourceName: label(row.sourceName ?? basename(file), 255, 'sourceName'),
    sourceLabel: label(row.sourceLabel, 255, 'sourceLabel'),
    resource: 'imported/' + id + (extname(file).toLowerCase() === '.txt' ? '.txt' : '.md'),
  };
  assert(/^[^/\\]+\.(md|markdown|txt)$/i.test(entry.sourceName), 'Invalid sourceName');
  if (['url', 'summary', 'terms', 'referenceTitle'].some(key => key in row)) {
    const address = label(row.url, 512, 'url');
    assert(/^https:\/\/[^/\\@\s]+(?:[/?#]|$)/.test(address) && !/[\\\s]/.test(address), 'Expected public HTTPS URL');
    const url = new URL(address);
    assert(!url.username && !url.password && url.href.length <= 512
      && url.hostname.split('.').every(label => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
      && !/%(?![0-9a-f]{2})|[<>"{}|^\x60\[\]]/i.test(url.href), 'Invalid source URL');
    assert(Array.isArray(row.terms) && row.terms.length > 0 && row.terms.length <= 16, 'Invalid terms');
    entry.referenceTitle = label(row.referenceTitle ?? entry.title, 160, 'referenceTitle');
    entry.url = url.href;
    entry.summary = label(row.summary, 600, 'summary');
    entry.terms = row.terms.map(term => label(term, 64, 'term'));
  }
  return entry;
}

function digest(body) {
  return createHash('sha256').update(body.trim().replaceAll('\r\n', '\n')).digest('hex');
}

export async function importPublicReferences(manifest, { write = false, directory = library } = {}) {
  const input = await checkedPath(project, manifest);
  const base = dirname(input);
  assert(base !== project && extname(input) === '.json', 'Place manifest.json in a dedicated project subdirectory');
  const rows = JSON.parse(utf8.decode(await readFile(input)));
  assert(Array.isArray(rows) && rows.length, 'Expected a non-empty manifest array');
  const target = await checkedPath(project, directory);
  const catalog = await checkedPath(target, 'catalog.json');
  const before = await readFile(catalog, 'utf8');
  const existing = JSON.parse(before);
  const ids = new Set(existing.map(e => e.id));
  const urls = new Set(existing.filter(e => e.url).map(e => new URL(e.url).href));
  const bodies = new Set();
  for (const entry of existing) {
    const body = entry.resource ? await readFile(await checkedPath(target, entry.resource), 'utf8') : entry.summary;
    bodies.add(digest(body));
  }

  const additions = [];
  for (const row of rows) {
    const entry = metadata(row);
    assert(!ids.has(entry.id), 'Duplicate id: ' + entry.id);
    assert(!entry.url || !urls.has(entry.url), 'Duplicate source URL: ' + entry.id);
    const path = await checkedPath(base, row.file.trim());
    const info = await stat(path);
    assert(info.isFile() && info.size <= 400000, 'Expected a file up to 400000 bytes');
    const body = utf8.decode(await readFile(path));
    assert(body.trim() && !body.includes('\0'), 'Invalid plain text: ' + entry.id);
    const hash = digest(body);
    assert(!bodies.has(hash), 'Duplicate content: ' + entry.id);
    ids.add(entry.id);
    if (entry.url) urls.add(entry.url);
    bodies.add(hash);
    additions.push({ entry, body });
  }
  const entries = additions.map(item => item.entry);
  if (write) {
    // 独占暂存清单，所有文件写完后原子发布。失败只回收本次新建的文件。
    const pending = catalog + '.next';
    const created = [];
    const create = async (file, content) => {
      const handle = await open(file, 'wx');
      created.push(file);
      try { await handle.writeFile(content); } finally { await handle.close(); }
    };
    try {
      await create(pending, JSON.stringify([...existing, ...entries], null, 2) + '\n');
      assert.equal(await readFile(catalog, 'utf8'), before, 'Catalog changed, retry import');
      await mkdir(join(target, 'imported'), { recursive: true });
      await checkedPath(target, 'imported');
      for (const { entry, body } of additions) await create(join(target, entry.resource), body);
      await rename(pending, catalog);
    } catch (error) {
      for (const file of created.reverse()) await unlink(file);
      throw error;
    }
  }
  return entries;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , manifest, flag] = process.argv;
  if (!manifest || manifest === '--help') {
    console.log('Usage: node scripts/import-public-references.mjs data-import/manifest.json [--write]\n'
      + 'JSON array of {id,title,topic,sourceLabel,file} with optional {url,summary,terms} for MCP. Files are relative to the manifest.');
  } else {
    assert(process.argv.length <= 4 && (!flag || flag === '--write'), 'Unexpected arguments');
    const entries = await importPublicReferences(manifest, { write: flag === '--write' });
    console.log(flag ? '已写入公共资料清单，重新构建后生效' : '仅预演。确认内容可公开，再追加 --write 写入');
    console.table(entries.map(e => ({ id: e.id, title: e.title, resource: e.resource, mcp: Boolean(e.url) })));
  }
}
