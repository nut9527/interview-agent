import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildGlobalReport } from './global-token-budget-report.mjs';

const labelFile = 'backend/src/test/resources/rag-corpus/global-cases.json';
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex');

// 两个模型版本使用相同的全量授权范围。各批重开 JVM，严格限制单次运行耗时。
export async function measure({ root, work, test, exec, java, counts, corpus }) {
  const files = [labelFile, test + '/GlobalTokenBudget.java', 'scripts/global-token-budget-report.mjs',
    'scripts/global-token-budget-run.mjs'];
  const fingerprints = async () => Object.fromEntries(await Promise.all(files.map(async path =>
    [path, await hash(join(root, path))])));
  const measurementSha256 = await fingerprints();
  await copyFile(join(root, labelFile), join(work, 'global-cases.json'));
  await copyFile(join(root, test, 'GlobalTokenBudget.java'), join(work, 'GlobalTokenBudget.java'));
  await exec('Compile paired evaluator', 'javac', '-encoding', 'UTF-8', '-proc:none',
    '@/work/backend.args', '-d', '/tmp/measure', '/work/GlobalTokenBudget.java');
  const index = counts.trim().split(/\r?\n/).map(s => {
    const [fingerprint, documents, chunks] = s.split('|');
    assert.equal(Number(documents), corpus.documents);
    return { fingerprint, documents: Number(documents), chunks: Number(chunks) };
  });
  assert.equal(index.length, 2);
  const runs = [], checks = {};
  for (const variant of ['old', 'new']) {
    const entry = index.find(row => row.fingerprint.endsWith('budget-' + variant + ':512'));
    assert(entry, 'Missing pgvector index ' + variant);
    const check = JSON.parse(await java('Validate evidence ' + variant, variant, 'GlobalTokenBudget', variant, 'check'));
    assert.equal(check.questions, 140);
    checks[variant] = check.notExtractable;
    const run = { variant, documents: corpus.documents, fixtureSha256: check.fixtureSha256, chunks: entry.chunks, rows: [] };
    for (const [start, end] of [[0, 40], [40, 80], [80, 110], [110, 140]]) {
      const name = variant + '-' + start + '.json';
      console.log(await java('Rank ' + variant + ' from ' + start, variant, 'GlobalTokenBudget',
        variant, String(start), String(end), '/out/' + name));
      const batch = JSON.parse(await readFile(join(work, 'out', name), 'utf8'));
      for (const key of ['variant', 'documents', 'fixtureSha256', 'chunks']) assert.equal(batch[key], run[key]);
      assert.equal(batch.corpusSha256, corpus.sha256);
      assert.equal(batch.rows.length, (end - start) * 6);
      assert(batch.rows.every(row => row.cohort === (start < 80 ? 'anchor' : 'local')));
      run.rows.push(...batch.rows);
    }
    runs.push(run);
  }
  assert.deepEqual(await fingerprints(), measurementSha256, 'Measurement code changed during evaluation');
  const report = buildGlobalReport(...runs);
  const details = runs.flatMap(({ variant, rows }) => rows.map(r => ({ variant, ...r })));
  return { measurementSha256, index, ...report, unextractableQuestionIds: checks,
    fusionCheckedQuestionsPerVariant: [0, 40, 80, 110], details };
}
