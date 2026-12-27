import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkName } from './evidence-output.mjs';

function project(t, ...scripts) {
  const repo = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  const runtime = join(repo, '.runtime');
  mkdirSync(runtime, { recursive: true });
  assert.equal(realpathSync(runtime), runtime);
  const root = mkdtempSync(join(runtime, 'evidence-output-'));
  t.after(() => {
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true });
  });
  mkdirSync(join(root, 'scripts'));
  for (const script of ['evidence-output.mjs', ...scripts])
    copyFileSync(new URL(script, import.meta.url), join(root, 'scripts', script));
  return root;
}

test('评测路径只接受独立目录名和文件名', () => {
  for (const value of ['检索-2026', 'results.jsonl', 'phase3', 'data.v1.json.gz']) checkName(value);
  for (const value of ['', null, '.', '..', '/a', 'a/b', 'a\\b', 'C:logs', 'result.json:stream',
    'con.txt', 'COM1', 'nul', 'a.', 'a ']) assert.throws(() => checkName(value));
});

test('创建评测目录时逐层拒绝目录联接和硬链接', async t => {
  const root = project(t);
  const { evidenceDirectory, evidenceOutput } = await import(pathToFileURL(join(root, 'scripts/evidence-output.mjs')));
  const base = join(root, 'outputs', 'evidence');
  const target = evidenceDirectory('one');
  assert.equal(target, join(base, 'one'));
  assert.equal(evidenceOutput('one', 'case.json'), join(target, 'case.json'));
  symlinkSync(target, join(base, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => evidenceDirectory('linked', 'nested'), /Unsafe evidence directory/);
  assert(!existsSync(join(target, 'nested')));
  const file = join(target, 'case.json');
  writeFileSync(file, '{}');
  linkSync(file, join(base, 'alias.json'));
  assert.throws(() => evidenceOutput('alias.json'), /Unsafe evidence file/);
});

test('新检索记录可以按文件名复算，默认与本地同名文件隔离', t => {
  const root = project(t, 'live-search-report.mjs');
  const archive = join(root, 'docs', 'evidence');
  const local = join(root, 'outputs', 'evidence');
  mkdirSync(archive, { recursive: true });
  mkdirSync(local, { recursive: true });
  const name = 'live-search-' + randomUUID() + '.json';
  const frozen = new URL('../docs/evidence/live-search.json', import.meta.url);
  copyFileSync(frozen, join(archive, 'live-search.json'));
  copyFileSync(frozen, join(local, name));
  writeFileSync(join(local, 'live-search.json'), '{}');
  const run = (...args) => execFileSync(process.execPath, ['scripts/live-search-report.mjs', ...args],
    { cwd: root, timeout: 20000, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(run()), JSON.parse(run(name)));
});

test('召回分析的新结果保留原始诊断的路径和字节摘要，不写入归档目录', t => {
  const root = project(t, 'audit-reference-recall-gaps.mjs');
  const scope = { stages: { rrfTop30: [{ chunkId: '1' }] }, candidateUnion: ['1'],
    diagnostics: { exactQuote: { rrfTop30: { absentFromPool: [] } } } };
  const summary = { exactQuote: { all: { candidatePools: { rrfTop30: { recall: 1 } } } } };
  const input = JSON.stringify({ diagnostics: { chunks: { 1: { documentId: 'd', heading: 'h' } },
    details: [{ id: 'x', gold: [{ source: 's', chunkIds: ['1'] }], scopes: { selected: scope, all: scope } }],
    summary: { selected: summary, all: summary } } }) + '\r\n';
  writeFileSync(join(root, 'input.json'), input);
  const { output } = JSON.parse(execFileSync(process.execPath,
    ['scripts/audit-reference-recall-gaps.mjs', '--diagnostics', 'input.json'],
    { cwd: root, timeout: 20000, encoding: 'utf8' }));
  const result = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(output, join(root, 'outputs', 'evidence', 'reference-recall-gaps-' + result.runId + '.json'));
  assert.deepEqual(result.input, { path: 'input.json', sha256: createHash('sha256').update(input).digest('hex') });
  assert(!existsSync(join(root, 'docs')));
});
