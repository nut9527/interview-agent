// 仓库只接纳复算所需的基线。日常运行和本地包不依赖 Git，也不参加此清单。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { decode, encode, MAX_BYTES, sha256 } from './evidence-codec.mjs';
import { checkName, evidenceOutput } from './evidence-output.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const home = join(root, 'docs', 'evidence');
const indexName = 'archive-index.json';
const KiB = 1024;
const totalLimit = 27 * 1024 * KiB;
const changeLimit = 512 * KiB;

// 两类已存在的本地工作文件不参与发布、归档或复算。CI 还会检查强制跟踪的文件。
export function localOnly(name) {
  return /^resume-retest-[^/]{8}\//i.test(name) || /^p0-fidelity\/runs-[^/]+\.json$/i.test(name);
}

function segments(name) {
  const parts = name.split('/');
  parts.forEach(checkName);
  return parts;
}

function location(base, name, create = false) {
  const parts = segments(name);
  const file = parts.pop();
  let dir = base;
  assert.equal(realpathSync(dir), dir, 'Unsafe archive root');
  for (const part of parts) {
    dir = join(dir, part);
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
    assert(lstatSync(dir).isDirectory() && realpathSync(dir) === dir, 'Unsafe archive directory');
  }
  return join(dir, file);
}

function read(base, name, limit = MAX_BYTES) {
  const file = location(base, name);
  const stat = lstatSync(file);
  assert(stat.isFile() && stat.nlink === 1 && stat.size <= limit, 'Unsafe or oversized evidence: ' + name);
  return readFileSync(file);
}

function validate(name, bytes) {
  if (/\.jsonl?$/.test(name)) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (name.endsWith('.json')) JSON.parse(text);
    else for (const line of text.trimEnd().split('\n')) JSON.parse(line);
  }
}

function describe(base, name) {
  let data = read(base, name);
  let packed;
  if (name.endsWith('.gz')) {
    packed = { gzipBytes: data.length, gzipSha256: sha256(data) };
    data = gunzipSync(data, { maxOutputLength: MAX_BYTES });
  } else if (/\.(jsonl?|csv|tsv)$/.test(name)) {
    // 普通文本与 Git 的 LF 版本比对。发布登记的 -text 账本及所有二进制保持原始字节。
    if (!/^[^/]+\.jsonl$|^closeout-[^/]+\.(?:jsonl\.audit|plan)\.json$/.test(name))
      data = Buffer.from(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data).replaceAll('\r\n','\n'));
  }
  validate(name.replace(/\.gz$/, ''), data);
  return { path: name, bytes: data.length, sha256: sha256(data), ...packed };
}

function inventory(base, prefix = '') {
  const result = [];
  for (const dirent of readdirSync(join(base, prefix), { withFileTypes: true })) {
    const name = prefix + dirent.name;
    if (localOnly(name + (dirent.isDirectory() ? '/' : ''))) continue;
    assert(!dirent.isSymbolicLink(), 'Link in evidence directory: ' + name);
    if (dirent.isDirectory()) result.push(...inventory(base, name + '/'));
    else {
      assert(dirent.isFile(), 'Unexpected evidence entry: ' + name);
      result.push(name);
    }
  }
  return result;
}

export function snapshot(base = home) {
  const names = inventory(base).sort();
  assert.equal(new Set(names.map(name => name.toLowerCase())).size, names.length, 'Case collision');
  const data = names.filter(n => n !== indexName && !n.endsWith('.md'));
  const files = data.map(name => {
    if (name.endsWith('.gz')) assert(!names.includes(name.slice(0,-3)), 'Duplicate evidence: ' + name);
    try { return describe(base, name); }
    catch (error) { throw new Error(name + ': ' + error.message, { cause: error }); }
  });
  return { version: 1, files };
}

// 一份证据一行，避免重新生成时把无关文件带入差异。
export function serialize({ files }) {
  return '{\n  "version": 1,\n  "files": [\n' + files.map(e => '    ' + JSON.stringify(e)).join(',\n') + '\n  ]\n}\n';
}

function manifest(base) {
  const data = JSON.parse(read(base, indexName, 256 * KiB));
  assert(data.version === 1 && Array.isArray(data.files), 'Unsupported evidence index');
  return data;
}

export function readArchived(name, base = home) {
  assert(name.endsWith('.gz'), 'Specify a compressed baseline');
  const item = manifest(base).files.find(entry => entry.path === name);
  assert(item, 'Unregistered baseline: ' + name);
  return decode(read(base, name), item);
}

export function checkGrowth(changes) {
  let bytes = 0;
  for (const [name, size] of changes) {
    assert(!localOnly(name), 'Local output tracked in Git: ' + name);
    const limit = name === indexName || name.endsWith('.gz') ? 256 * KiB
      : name.endsWith('.md') ? 96 * KiB : 32 * KiB;
    assert(size <= limit, name + ' exceeds ' + limit + ' bytes. Keep full runs in outputs/evidence and pin a small replay fixture.');
    bytes += size;
  }
  assert(bytes <= changeLimit, 'Evidence changes exceed 512 KiB: ' + bytes);
  return bytes;
}

function changesSince(ref) {
  assert(/^[a-z0-9][a-z0-9._/-]*$/i.test(ref), 'Invalid comparison ref');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const base = git('merge-base', ref, 'HEAD').trim();
  const prefix = 'docs/evidence/';
  // 首次推送和手动重跑可能以 HEAD 自身为基准，不能只看 diff。
  for (const path of git('ls-files', '-z', '--', prefix, 'outputs/', '.runtime/').split('\0').filter(Boolean)) {
    assert(path.startsWith(prefix) && !localOnly(path.slice(prefix.length)), 'Local output tracked in Git: ' + path);
  }
  const files = [
    git('diff', '--name-only', '--no-renames', '--diff-filter=ACMRT', '-z', base, '--', prefix),
    git('ls-files', '--others', '--exclude-standard', '-z', '--', prefix),
  ].flatMap(list => list.split('\0').filter(Boolean));
  return files.map(path => [path.slice(prefix.length), lstatSync(join(root,path)).size]);
}

export function check(base = home) {
  const actual = snapshot(base);
  const expected = manifest(base);
  const byPath = new Map(expected.files.map(entry => [entry.path, entry]));
  for (const entry of actual.files) {
    assert.deepEqual(entry, byPath.get(entry.path), 'Unregistered or changed evidence: ' + entry.path);
    byPath.delete(entry.path);
  }
  assert.equal(byPath.size, 0, 'Missing evidence: ' + [...byPath.keys()].join(', '));
  assert.deepEqual(expected, actual, 'Noncanonical, duplicate or missing index entries');
  const bytes = inventory(base).reduce((size, name) => size + lstatSync(join(base,name)).size, 0);
  assert(bytes <= totalLimit, 'Evidence exceeds 27 MiB. Keep full runs outside Git.');
  return { files: actual.files.length, bytes, totalLimit };
}

// 仅把指定的单个复算输入加入仓库，绝不递归复制一次运行目录或覆盖历史快照。
function pin(name) {
  assert(/\.(jsonl?|csv|tsv)$/.test(name) && !localOnly(name) && name !== indexName, 'Invalid baseline path');
  const source = evidenceOutput(...segments(name));
  assert(lstatSync(source).size <= MAX_BYTES, 'Invalid evidence size');
  const bytes = readFileSync(source);
  validate(name, bytes);
  const { gzip, entry } = encode(bytes);
  checkGrowth([[name + '.gz', gzip.length]]);
  assert.deepEqual(decode(gzip, entry), bytes);
  const plain = location(home, name, true);
  assert(!lstatSync(plain, { throwIfNoEntry: false }), 'A plain baseline already exists');
  writeFileSync(plain + '.gz', gzip, { flag: 'wx' });
  console.log('Pinned', name + '.gz', entry);
}

export function update(names, base = home) {
  assert(names.length, 'List the data files to register relative to docs/evidence');
  const old = manifest(base);
  const current = snapshot(base);
  const selected = new Set(names);
  const unchanged = data => data.files.filter(entry => !selected.has(entry.path));
  assert.deepEqual(unchanged(current), unchanged(old), 'Unlisted evidence changes; review the file list');
  const paths = new Set([...old.files, ...current.files].map(e => e.path));
  for (const name of names) assert(paths.has(name), 'Unknown file: ' + name);
  const changes = current.files.filter(e => selected.has(e.path)).map(e => [e.path, e.gzipBytes ?? e.bytes]);
  const text = serialize(current);
  checkGrowth([...changes, [indexName, Buffer.byteLength(text)]]);
  writeFileSync(join(base,indexName), text);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'check' && (!args.length || (args.length === 2 && args[0] === '--base'))) {
    console.log({ ...check(), changedBytes: args.length ? checkGrowth(changesSince(args[1])) : undefined });
  } else if (mode === 'pin' && args.length === 1) {
    pin(args[0]);
  } else if (mode === 'index') {
    update(args);
    console.log(check());
  } else if (mode === 'restore' && args.length === 1) {
    const bytes = readArchived(args[0]);
    const target = evidenceOutput('restored', ...segments(args[0].slice(0,-3)));
    writeFileSync(target, bytes, { flag: 'wx' });
    console.log(target);
  } else throw new Error('Usage: evidence-archive.mjs check [--base <ref>] | pin <local-file> | index <files...> | restore <file.gz>');
}
