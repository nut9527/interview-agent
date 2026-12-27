// 只处理 outputs/evidence 下显式列出的文件。打包、校验和还原均无需 Git 和网络。
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encode, decode, MAX_BYTES, sha256 } from './evidence-codec.mjs';
import { checkName, evidenceDirectory, evidenceOutput } from './evidence-output.mjs';

const FORMAT = 'evidence-bundle-v1';
const MIB = 1024 * 1024;
const usage = 'node scripts/evidence-bundle.mjs pack <id> <file> [...] | verify <id> | restore <id>';

function checkFiles(files, sourceRoot) {
  assert(Array.isArray(files) && files.length && files.length <= 512, 'Expected 1 to 512 files');
  const names = new Set();
  const directories = new Map();
  let total = 0, packed = 0;
  for (const entry of files) {
    const { path } = entry;
    assert(typeof path === 'string' && path.length <= 512 && /\.(jsonl?|tsv|csv|md|png)$/i.test(path),
      'Invalid evidence path or file type');
    const parts = path.split('/');
    parts.forEach(checkName);
    assert(parts.length <= 16 && !/^(bundles|restored)$/i.test(parts[0]), 'Invalid evidence path');
    assert(!names.has(path.toLowerCase()), 'Duplicate evidence path');
    names.add(path.toLowerCase());
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      const key = dir.toLowerCase();
      assert(!directories.has(key) || directories.get(key) === dir, 'Conflicting directory names');
      directories.set(key, dir);
    }
  }
  // 在大小写不敏感的文件系统上，原件和压缩件都不能与其他条目的目录冲突。
  assert(!directories.has('manifest.json') && !directories.has('manifest.sha256'), 'Reserved directory');
  for (const file of files) {
    const key = file.path.toLowerCase();
    assert(!directories.has(key) && !directories.has(key + '.gz'), 'Conflicting file and directory');
    if (sourceRoot) file.bytes = regular(sourceRoot, file.path, MAX_BYTES).size;
    else {
      assert(Number.isSafeInteger(file.gzipBytes) && file.gzipBytes > 0 && file.gzipBytes <= MAX_BYTES + MIB,
        'Invalid compressed size');
      packed += file.gzipBytes;
    }
    assert(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= MAX_BYTES, 'Invalid evidence size');
    total += file.bytes;
  }
  assert(total <= 256 * MIB, 'Bundle exceeds 256 MiB');
  assert(packed <= 257 * MIB, 'Compressed bundle exceeds 257 MiB');
}

// 读取缺失项时不创建目录。逐层拒绝链接，含 Windows 目录联接和硬链接文件。
function regular(root, path, limit) {
  const parts = path.split('/');
  const name = parts.pop();
  for (const part of parts) {
    root = join(root, part);
    assert(lstatSync(root).isDirectory(), 'Unsafe evidence directory');
  }
  const file = join(root, name);
  const stat = lstatSync(file);
  assert(stat.isFile() && stat.nlink === 1, 'Unsafe evidence file');
  assert(stat.size <= limit, 'Invalid evidence size');
  return { file, size: stat.size };
}

function write(folder, id, path, content) {
  writeFileSync(evidenceOutput(folder, id, ...path.split('/')), content, { flag: 'wx' });
}

function pack(root, id, paths, sourceCommit) {
  const files = paths.sort().map(path => ({ path }));
  checkFiles(files, root);
  mkdirSync(join(evidenceDirectory('bundles'), id));
  for (const file of files) {
    const source = regular(root, file.path, MAX_BYTES);
    const bytes = readFileSync(source.file);
    assert.equal(bytes.length, file.bytes, 'Evidence changed during packing');
    const { gzip, entry } = encode(bytes);
    Object.assign(file, entry);
    write('bundles', id, file.path + '.gz', gzip);
  }
  const manifest = JSON.stringify({ format: FORMAT, id, packedAt: new Date().toISOString(), sourceCommit, files }, null, 2) + '\n';
  write('bundles', id, 'manifest.json', manifest);
  write('bundles', id, 'manifest.sha256', sha256(manifest) + '\n');
}

function verify(root, id, restore) {
  const read = (path, limit) => readFileSync(regular(root, 'bundles/' + id + '/' + path, limit).file);
  const raw = read('manifest.json', MIB);
  const digest = sha256(raw);
  assert.equal(read('manifest.sha256', 65).toString(), digest + '\n', 'Manifest SHA-256 mismatch');
  const manifest = JSON.parse(raw);
  assert.equal(manifest.format, FORMAT);
  assert.equal(manifest.id, id);
  checkCommit(manifest.sourceCommit);
  checkFiles(manifest.files);
  const expected = new Set(['manifest.json', 'manifest.sha256']);
  for (const { path } of manifest.files) {
    const parts = (path + '.gz').split('/');
    for (let i = 1; i <= parts.length; i++) expected.add(parts.slice(0, i).join('/'));
  }
  function inspect(directory, prefix) {
    for (const child of readdirSync(directory, { withFileTypes: true })) {
      const path = prefix + child.name;
      assert(!child.isSymbolicLink() && expected.delete(path), 'Unexpected bundle entry');
      if (child.isDirectory()) inspect(join(directory, child.name), path + '/');
    }
  }
  inspect(join(root, 'bundles', id), '');
  assert.equal(expected.size, 0, 'Missing bundle entry');
  const originals = new Map();
  for (const file of manifest.files) {
    const bytes = decode(read(file.path + '.gz', file.gzipBytes), file);
    if (restore) originals.set(file.path, bytes);
  }
  if (restore) {
    mkdirSync(join(evidenceDirectory('restored'), id));
    for (const [path, bytes] of originals) write('restored', id, path, bytes);
  }
  return { id, manifestSha256: digest, files: manifest.files.length };
}

function checkCommit(value) {
  assert(value === undefined || typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value),
    'Invalid EVIDENCE_SOURCE_COMMIT');
}

export function run([action, id, ...paths], sourceCommit) {
  assert(['pack', 'verify', 'restore'].includes(action) && id && (action === 'pack') === !!paths.length, usage);
  checkName(id);
  const root = evidenceDirectory();
  if (action === 'pack') {
    checkCommit(sourceCommit);
    pack(root, id, paths, sourceCommit);
  }
  return verify(root, id, action === 'restore');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(run(process.argv.slice(2), process.env.EVIDENCE_SOURCE_COMMIT)));
}
