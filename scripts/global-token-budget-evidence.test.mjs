import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildGlobalReport } from './global-token-budget-report.mjs';

const read = async name => JSON.parse(await readFile(new URL('../' + name, import.meta.url), 'utf8'));

test('local annotations contain only prompts, body fingerprints and UTF-16 quote locations', async () => {
  const { cases } = await read('backend/src/test/resources/rag-corpus/global-cases.json');
  assert.equal(new Set(cases.map(q => q.id)).size, 60);
  assert.equal(new Set(cases.map(q => q.question)).size, 60);
  const groups = Object.groupBy(cases, q => q.topic);
  assert.deepEqual(Object.values(groups).map(list => list.length), [10, 10, 10, 10, 10, 10]);
  assert.equal(new Set(cases.map(q => q.evidence[0].documentSha256)).size, 60);
  assert.equal(cases.filter(q => q.evidence.length === 2).length, 19);
  for (const q of cases) {
    assert.deepEqual(Object.keys(q).sort(), ['evidence', 'id', 'question', 'topic']);
    for (const e of q.evidence) {
      assert.deepEqual(Object.keys(e).sort(), ['documentSha256', 'end', 'quoteSha256', 'start']);
      assert.match(e.documentSha256, /^[0-9a-f]{64}$/);
      assert.match(e.quoteSha256, /^[0-9a-f]{64}$/);
      assert(e.start >= 0 && e.end > e.start);
    }
  }
});

test('both published indexes, paired windows and intervals reproduce the archived global result', async () => {
  const report = await read('docs/evidence/global-token-budget.json');
  assert.equal(report.corpus.documents, 508);
  assert.equal(report.corpus.sources, 514);
  assert.deepEqual(report.unextractableQuestionIds, { old: [], new: [] });
  assert.equal(report.details.length, 1680);
  const runs = ['old', 'new'].map(variant => {
    const index = report.index.find(row => row.fingerprint.endsWith('budget-' + variant + ':512'));
    assert.equal(index.documents, 508);
    assert.equal(index.chunks, report.evidenceChunks[variant]);
    const rows = report.details.filter(row => row.variant === variant);
    for (const row of rows) {
      assert(row.rankedIds.every(id => Number.isSafeInteger(id) && id >= 1 && id <= index.chunks));
      assert.equal(row.verbatim.length, row.gold.length);
    }
    return { variant, rows, documents: index.documents, chunks: index.chunks, fixtureSha256: report.fixtureSha256 };
  });
  const stats = buildGlobalReport(...runs);
  assert.deepEqual(stats.summary, report.summary);
  assert.deepEqual(stats.settings, report.settings);
  assert.equal(stats.summary.length, 54);
  for (const row of stats.summary) {
    assert.equal(row.goldQuotes, { all: 175, local: 79, anchor: 96 }[row.cohort]);
    for (const metrics of [row.old, row.new]) {
      assert.equal(metrics.quotes + Object.values(metrics.missed).reduce((a, b) => a + b, 0), row.goldQuotes);
    }
  }
});
