import assert from 'node:assert/strict';
import { paired, visibleCount } from './eval/retrieval/rag-token-budget-report.mjs';

const budgets = [1000, 2000, 4000];
const depths = [30, 100];
const routes = ['bm25f', 'bge', 'hybrid'];
const sizes = { anchor: 80, local: 60 };
const total = sizes.anchor + sizes.local;
const seed = 508, replicates = 10000;
const round = value => Number(value.toFixed(6));
const sum = values => values.reduce((a, b) => a + b, 0);
const mean = values => sum(values) / values.length;

function checkRow(row) {
  const { rankedIds, gold, windows } = row;
  assert.ok(Object.hasOwn(sizes, row.cohort) && depths.includes(row.depth) && routes.includes(row.route));
  assert.ok(typeof row.id === 'string' && row.id.trim() && typeof row.topic === 'string' && row.topic.trim());
  assert.ok(row.kind !== 'insufficient' && Array.isArray(gold) && gold.length > 0);
  assert.ok(Array.isArray(rankedIds) && rankedIds.length <= row.depth);
  assert.ok(rankedIds.every(id => Number.isSafeInteger(id) ||
    (typeof id === 'string' && id.length > 0 && !/[\\/]/.test(id))));
  assert.equal(new Set(rankedIds.map(String)).size, rankedIds.length, 'Duplicate chunk in ranking');
  for (const { rank, end } of gold) {
    assert.ok(Number.isSafeInteger(rank) && Number.isSafeInteger(end));
    assert.ok((rank === 0 && end === 0) || (rank > 0 && rank <= rankedIds.length && end > 0));
  }
  assert.deepEqual(windows.map(w => w.budget), budgets);
  let previous = 0, kept = 0;
  for (const w of windows) {
    assert.ok([w.tokens, w.kept, w.lastChars].every(n => Number.isSafeInteger(n) && n >= 0));
    assert.ok(w.tokens <= w.budget && w.kept <= rankedIds.length && w.kept >= kept);
    assert.equal(w.kept > 0, w.lastChars > 0);
    assert.equal(w.tokens > 0, w.kept > 0);
    assert.equal(typeof w.truncated, 'boolean');
    assert.equal(w.exhausted, !w.truncated && w.kept === rankedIds.length);
    const count = visibleCount(row, w);
    assert.ok(count >= previous, 'Evidence lost at larger budget: ' + row.id);
    previous = count;
    kept = w.kept;
  }
}

function summarize(rows, index) {
  const windows = rows.map(r => r.windows[index]);
  const hits = rows.map((r, i) => visibleCount(r, windows[i]));
  const scores = hits.map((n, i) => n / rows[i].gold.length);
  const missed = { outsideRanking: 0, beyondWindow: 0, cutInLastBlock: 0 };
  for (const [i, row] of rows.entries()) {
    const w = windows[i];
    for (const { rank, end } of row.gold) {
      if (!rank) missed.outsideRanking++;
      else if (rank > w.kept) missed.beyondWindow++;
      else if (rank === w.kept && end > w.lastChars) missed.cutInLastBlock++;
    }
  }
  return { scores, metrics: {
    recall: round(mean(scores)),
    allEvidence: scores.filter(n => n === 1).length,
    anyEvidence: hits.filter(n => n > 0).length,
    quotes: sum(hits), missed,
    meanTokens: round(mean(windows.map(w => w.tokens))),
    meanBlocks: round(mean(windows.map(w => w.kept))),
    exhausted: windows.filter(w => w.exhausted).length,
    truncated: windows.filter(w => w.truncated).length,
  } };
}

// 同一问题的两个版本一起重采样。总体每次固定抽取 80 道原题和 60 道新增题。
function pairedInterval(rows, deltas) {
  const strata = Object.keys(sizes).map(name =>
    deltas.filter((_, i) => rows[i].cohort === name)).filter(values => values.length);
  let state = seed;
  const samples = new Float64Array(replicates);
  for (let b = 0; b < replicates; b++) {
    let value = 0;
    for (const stratum of strata) {
      for (let n = 0; n < stratum.length; n++) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        value += stratum[Math.floor((state >>> 0) / 4294967296 * stratum.length)];
      }
    }
    samples[b] = value / deltas.length;
  }
  samples.sort();
  return [0.025, 0.975].map(p => round(samples[Math.ceil(p * replicates) - 1]));
}

export function buildGlobalReport(oldRun, newRun) {
  assert.deepEqual([oldRun.variant, newRun.variant], ['old', 'new']);
  assert.match(oldRun.fixtureSha256, /^[0-9a-f]{64}$/);
  assert.equal(oldRun.fixtureSha256, newRun.fixtureSha256);
  const runs = [oldRun, newRun];
  for (const run of runs) {
    assert.equal(run.documents, 508);
    assert.ok(Number.isSafeInteger(run.chunks) && run.chunks >= run.documents);
    assert.equal(run.rows.length, depths.length * routes.length * total);
    run.rows.forEach(checkRow);
  }
  const summary = [];
  let labels;
  for (const depth of depths) {
    for (const route of routes) {
      const groups = runs.map(run => {
        const rows = run.rows.filter(r => r.depth === depth && r.route === route)
          .sort((a, b) => a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
        assert.equal(rows.length, total);
        assert.equal(new Set(rows.map(r => r.id)).size, total, 'Duplicate question');
        const keys = rows.map(r => [r.id, r.cohort, r.topic, r.kind, r.split, r.gold.length]);
        labels ??= keys;
        assert.deepEqual(keys, labels, 'Question labels differ between retrieval runs');
        return rows;
      });
      for (const cohort of ['all', ...Object.keys(sizes)]) {
        const [a, b] = groups.map(rows => rows.filter(r => cohort === 'all' || r.cohort === cohort));
        assert.equal(a.length, cohort === 'all' ? total : sizes[cohort]);
        for (const [i, budget] of budgets.entries()) {
          const before = summarize(a, i), after = summarize(b, i);
          const deltas = after.scores.map((v, j) => v - before.scores[j]);
          summary.push({ cohort, depth, route, budget, questions: a.length,
            goldQuotes: sum(a.map(r => r.gold.length)),
            old: before.metrics, new: after.metrics, delta: round(mean(deltas)),
            ...paired(a, b, i), ci95: pairedInterval(a, deltas) });
        }
      }
    }
  }
  return {
    fixtureSha256: oldRun.fixtureSha256,
    settings: { budgets, depths, routes, total, sizes, scope: 'global', documents: oldRun.documents,
      bootstrap: { seed, replicates, generator: 'xorshift32', method: 'paired stratified percentile', strata: 'cohort' } },
    evidenceChunks: { old: oldRun.chunks, new: newRun.chunks },
    summary,
  };
}
