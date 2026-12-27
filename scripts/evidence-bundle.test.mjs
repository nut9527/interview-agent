import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MAX_BYTES, sha256 } from './evidence-codec.mjs';

// 独立项目只带三个脚本，既没有 .git，也没有本机旧证据。
async function fixture(t) {
  const project = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  const parent = join(project, '.runtime');
  mkdirSync(parent, { recursive: true });
  assert.equal(realpathSync(parent), parent);
  const dir = mkdtempSync(join(parent, 'bundle-test-'));
  t.after(() => {
    assert.equal(realpathSync(dir), dir);
    assert(dir.startsWith(parent + sep + 'bundle-test-'));
    rmSync(dir, { recursive: true });
  });
  const scripts = join(dir, 'scripts');
  mkdirSync(scripts);
  for (const name of ['evidence-codec.mjs','evidence-output.mjs','evidence-bundle.mjs'])
    copyFileSync(join(project, 'scripts', name), join(scripts, name));
  const cli = join(scripts, 'evidence-bundle.mjs');
  const { run } = await import(pathToFileURL(cli));
  const root = join(dir, 'outputs', 'evidence');
  mkdirSync(join(root, '样本'), { recursive: true });
  writeFileSync(join(root, '样本', 'a.jsonl'), '{"结果":"通过"}\r\n');
  writeFileSync(join(root, 'b.png'), Buffer.from([0,255,10,13]));
  const pack = () => run(['pack', 'demo', '样本/a.jsonl', 'b.png']);
  return { cli, run, root, pack, bundle: join(root, 'bundles', 'demo'), out: join(root, 'restored', 'demo') };
}

test('offline bundle round trips selected bytes only and refuses to replace either directory', async t => {
  const { cli, run, root, bundle, out } = await fixture(t);
  writeFileSync(join(root, 'other.csv'), 'omit');
  const commit = 'a'.repeat(40);
  const result = JSON.parse(execFileSync(process.execPath,
    [cli, 'pack', 'demo', '样本/a.jsonl', 'b.png'], { env: { ...process.env, EVIDENCE_SOURCE_COMMIT:commit } }));
  const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json')));
  assert.equal(manifest.sourceCommit, commit);
  assert.equal(new Date(manifest.packedAt).toISOString(), manifest.packedAt);
  assert.deepEqual(manifest.files.map(f => f.path), ['b.png', '样本/a.jsonl']);
  assert.throws(() => run(['pack','demo','b.png']), /EEXIST/);
  writeFileSync(join(root, 'b.png'), 'changed after packing');
  assert.deepEqual(run(['verify','demo']), result);
  assert.deepEqual(run(['restore','demo']), result);
  assert.deepEqual(readFileSync(join(out,'b.png')), Buffer.from([0,255,10,13]));
  assert.equal(readFileSync(join(out,'样本','a.jsonl'),'utf8'), '{"结果":"通过"}\r\n');
  assert.throws(() => run(['restore','demo']), /EEXIST/);
});

test('reject invalid paths, aliases, linked files, oversized or unlisted inputs', async t => {
  const { run, root, bundle } = await fixture(t);
  for (const path of ['../b.png','C:/b.png','/b.png','x\\b.png','x//b.png','.env','a.exe',
    'x/../b.png','NUL.json','bundles/x/data.csv','restored/x/data.md'])
    assert.throws(() => run(['pack','demo',path]), /Invalid evidence/);
  assert.throws(() => run(['verify','../demo']));
  assert.throws(() => run(['pack','demo','b.png','B.png']), /Duplicate/);
  assert.throws(() => run(['pack','demo','b.png','b.png.gz/data.json']), /Conflicting/);
  assert.throws(() => run(['pack','demo','b.png'],'HEAD'), /SOURCE_COMMIT/);
  assert.throws(() => run(['pack','demo',...Array(513).fill('a.csv')]), /512/);
  symlinkSync(join(root,'样本'), join(root,'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => run(['pack','demo','linked/a.jsonl']), /Unsafe/);
  linkSync(join(root,'b.png'), join(root,'alias.png'));
  assert.throws(() => run(['pack','demo','alias.png']), /Unsafe/);
  writeFileSync(join(root,'large.tsv'), '');
  truncateSync(join(root,'large.tsv'), MAX_BYTES + 1);
  assert.throws(() => run(['pack','demo','large.tsv']), /size/);
  assert(!existsSync(bundle));
});

test('corrupt data, missing and unexpected files block restoration before the first write', async t => {
  const { run, pack, bundle, out } = await fixture(t);
  pack();
  const file = join(bundle,'样本','a.jsonl.gz');
  const bytes = readFileSync(file);
  writeFileSync(file, Buffer.alloc(bytes.length));
  assert.throws(() => run(['restore','demo']), /SHA-256/);
  assert(!existsSync(out));
  rmSync(file);
  assert.throws(() => run(['verify','demo']), /Missing/);
  writeFileSync(file, bytes);
  writeFileSync(join(bundle,'extra.txt'),'extra');
  assert.throws(() => run(['verify','demo']), /Unexpected/);
});

test('check the manifest digest, path boundaries and expanded sizes even when the index is rewritten', async t => {
  const { run, pack, bundle, out } = await fixture(t);
  pack();
  const file = join(bundle,'manifest.json');
  const manifest = JSON.parse(readFileSync(file));
  writeFileSync(file, '{}');
  assert.throws(() => run(['verify','demo']), /Manifest SHA-256/);
  for (const edit of [{path:'../escape.json'},{bytes:MAX_BYTES + 1},{sha256:'0'.repeat(64)}]) {
    const modified = structuredClone(manifest);
    Object.assign(modified.files[0], edit);
    const content = JSON.stringify(modified);
    writeFileSync(file, content);
    writeFileSync(join(bundle,'manifest.sha256'), sha256(content) + '\n');
    assert.throws(() => run(['restore','demo']), /Invalid evidence|SHA-256/);
    assert(!existsSync(out));
  }
});

test('aggregate limits and output links cannot be bypassed by a nested bundle', async t => {
  const { root, run, pack, bundle, out } = await fixture(t);
  pack();
  symlinkSync(join(root,'样本'), join(root,'restored'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => run(['restore','demo']), /Unsafe/);
  assert(!existsSync(out));
  const file = join(bundle,'manifest.json');
  const manifest = JSON.parse(readFileSync(file));
  for (const key of ['bytes','gzipBytes']) {
    const files = Array.from({ length: 5 }, (_, n) => ({
      ...manifest.files[0], path:n + '.json', [key]:MAX_BYTES,
    }));
    const content = JSON.stringify({ ...manifest, files });
    writeFileSync(file, content);
    writeFileSync(join(bundle,'manifest.sha256'), sha256(content) + '\n');
    assert.throws(() => run(['verify','demo']), /exceeds/);
  }
});
