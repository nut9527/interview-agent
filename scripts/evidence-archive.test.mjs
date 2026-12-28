import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, checkGrowth, readArchived, serialize, snapshot, update } from './evidence-archive.mjs';
import { decode, encode, MAX_BYTES } from './evidence-codec.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
function fixture(t) {
  const runtime = join(root, '.runtime');
  mkdirSync(runtime, { recursive: true });
  assert.equal(realpathSync(runtime), runtime);
  const cwd = mkdtempSync(join(runtime, 'archive-test-'));
  t.after(() => {
    assert.equal(realpathSync(cwd), cwd);
    assert(cwd.startsWith(runtime + sep + 'archive-test-'));
    rmSync(cwd, { recursive: true });
  });
  const home = join(cwd, 'docs/evidence');
  mkdirSync(home, { recursive: true });
  const index = join(home, 'archive-index.json');
  writeFileSync(index, serialize(snapshot(home)));
  const put = (name, data) => writeFileSync(join(home, name), data);
  return { cwd, home, index, put };
}

test('all replay data matches the registry, including gzip content and existing releases', () => {
  const result = check();
  assert(result.files > 0 && result.bytes <= result.totalLimit);
  const data = JSON.parse(readArchived('p0-fidelity/runs-A.json.gz'));
  assert.equal(data.rows.length, 24);
  assert.equal(data.rows.flatMap(row => row.rounds).length, 144);
});

test('plain snapshots tolerate checkout line endings while raw journals retain byte identity', t => {
  const { home, put } = fixture(t);
  put('example.json','{}\r\n');
  put('wire.jsonl','{}\n');
  assert.throws(() => update(['example.json'], home), /Unlisted/);
  update(['example.json','wire.jsonl'], home);
  put('example.json','{}\n');
  assert.equal(check(home).files, 2);
  put('wire.jsonl','{}\r\n');
  assert.throws(() => check(home), /changed evidence/);
  put('wire.jsonl','{}\n');
  put('unexpected.json','{}');
  assert.throws(() => check(home), /Unregistered/);
});

test('a valid local copy cannot mask a missing, corrupt or oversized official archive', t => {
  const { home, put } = fixture(t);
  const folder = 'p0-fidelity/';
  const name = folder + 'runs-A.json';
  mkdirSync(join(home,folder));
  put(name, '["local"]');
  const { gzip,entry } = encode(Buffer.from('["official"]'));
  put(name + '.gz',gzip);
  update([name + '.gz'], home);
  assert.equal(readArchived(name + '.gz', home).toString(), '["official"]');
  assert.throws(() => readArchived(folder + 'runs-B.json.gz',home), /Unregistered/);
  assert.throws(() => decode(gzip, {...entry,bytes:MAX_BYTES + 1}), /size/);
  assert.throws(() => decode(gzip, {...entry,sha256:'0'.repeat(64)}), /SHA-256/);
  const bad = Buffer.from(gzip);
  bad[5] ^= 1; // 即使只改 gzip 时间戳，原文相同也必须拒绝。
  put(name + '.gz',bad);
  assert.throws(() => readArchived(name + '.gz',home), /SHA-256/);
  assert.throws(() => check(home), /changed evidence/);
  rmSync(join(home,name + '.gz'));
  assert.throws(() => check(home), /Missing evidence/);
  assert.throws(() => readArchived(name + '.gz',home), /ENOENT/);
});

test('curated snapshots round-trip in a clean checkout and never replace existing data', t => {
  const { cwd,home } = fixture(t);
  mkdirSync(join(cwd,'scripts'));
  for (const file of ['evidence-output.mjs','evidence-archive.mjs','evidence-codec.mjs'])
    copyFileSync(join(root,'scripts',file),join(cwd,'scripts',file));
  const run = (...args) => execFileSync(process.execPath,['scripts/evidence-archive.mjs',...args],
    {cwd,stdio:'pipe',timeout:15000});
  const dir = join(cwd,'outputs/evidence');
  mkdirSync(join(dir,'sample'),{recursive:true});
  const input = Buffer.from('{"note":"实测"}\r\n');
  writeFileSync(join(dir,'sample/data.jsonl'),input);
  run('pin','sample/data.jsonl');
  assert.throws(() => run('pin','sample/data.jsonl'));
  assert.throws(() => run('check'));
  run('index','sample/data.jsonl.gz');
  run('check');
  run('restore','sample/data.jsonl.gz');
  assert.deepEqual(readFileSync(join(dir,'restored/sample/data.jsonl')),input);
  assert.throws(() => run('restore','sample/data.jsonl.gz'));
  assert.throws(() => run('pin','../sample/data.jsonl'));
  assert(!existsSync(join(home,'sample/data.jsonl')));
  symlinkSync(dir,join(home,'linked'),process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => check(home),/Link/);
});

test('P0 offline replay reads only the pinned run and requires an explicit local review', t => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(cwd, 'scripts/eval/interview/p0'), { recursive: true });
  for (const script of ['evidence-archive', 'evidence-output', 'evidence-codec', 'p0-fidelity',
    'eval/interview/p0/p0-design', 'p0-multi', 'p0-evidence', 'dev', 'startup-progress', 'mysql-startup']) {
    copyFileSync(join(root, 'scripts', script + '.mjs'), join(cwd, 'scripts', script + '.mjs'));
  }
  const series = 'p0-fidelity';
  const run = (...args) => execFileSync(process.execPath, ['scripts/p0-fidelity.mjs', '--check', 'A', ...args],
    { cwd, stdio: 'pipe', timeout: 15000, encoding: 'utf8' });
  const pinned = join(home, series);
  const local = join(cwd, 'outputs/evidence', series);
  mkdirSync(pinned);
  for (const name of ['protocol.md', 'reviews-A.json', 'runs-A.json.gz'])
    copyFileSync(join(root, 'docs/evidence', series, name), join(pinned, name));
  update([series + '/reviews-A.json', series + '/runs-A.json.gz'], home);
  const original = run();
  assert(!existsSync(local));
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, 'runs-A.json'), readArchived(series + '/runs-A.json.gz', home));
  assert.throws(() => run('--local'), /reviews-A.json/);
  copyFileSync(join(pinned, 'reviews-A.json'), join(local, 'reviews-A.json'));
  assert.equal(run('--local'), original);
  writeFileSync(join(local, 'runs-A.json'), '{}');
  assert.throws(() => run('--local'));
  assert.equal(run(), original);
});

test('change budget covers large raw files, ignored files, compressed files and many small results', () => {
  assert.equal(checkGrowth([['x.json',32768],['x.md',20]]),32788);
  assert.throws(() => checkGrowth([['runs.json',32769]]), /exceeds/);
  assert.throws(() => checkGrowth([['x.json.gz',262145]]), /exceeds/);
  assert.throws(() => checkGrowth([['p0-fidelity/runs-A.json',100]]), /Local/);
  assert.throws(() => checkGrowth(Array.from({length:17},(_,i) => [i+'.json',32768])), /512 KiB/);
});
