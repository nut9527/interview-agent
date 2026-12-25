import assert from 'node:assert/strict';

const budgets = [1000, 2000, 4000];
const depths = [30, 100];
const routes = ['bm25f', 'bge', 'hybrid'];
const mean = values => Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(6));

// rank 为 0 表示整条候选列表都没有完整引文。末块只计可见前缀内的完整引文。
export function visibleCount(row, window) {
  return row.gold.filter(({ rank, end }) => rank > 0 &&
    (rank < window.kept || (rank === window.kept && end <= window.lastChars))).length;
}

function summarize(rows, index) {
  const positives = rows.filter(r => r.gold.length);
  const windows = positives.map(r => r.windows[index]);
  const hits = positives.map((r, i) => visibleCount(r, windows[i]));
  const fraction = hits.map((count, i) => count / positives[i].gold.length);
  const valid = positives.map(r => r.split === 'validation');
  const missed = { outsideRanking: 0, beyondWindow: 0, cutInLastBlock: 0 };
  for (const [i, row] of positives.entries()) {
    const w = windows[i];
    for (const { rank, end } of row.gold) {
      if (!rank) missed.outsideRanking++;
      else if (rank > w.kept) missed.beyondWindow++;
      else if (rank === w.kept && end > w.lastChars) missed.cutInLastBlock++;
    }
  }
  return {
    recall: mean(fraction),
    developmentRecall: mean(fraction.filter((_, i) => !valid[i])),
    validationRecall: mean(fraction.filter((_, i) => valid[i])),
    allEvidence: fraction.filter(f => f === 1).length,
    anyEvidence: hits.filter(n => n > 0).length,
    quotes: hits.reduce((a, b) => a + b, 0),
    missed,
    meanTokens: mean(windows.map(w => w.tokens)),
    meanBlocks: mean(windows.map(w => w.kept)),
    exhausted: windows.filter(w => w.exhausted).length,
    truncated: windows.filter(w => w.truncated).length,
    insufficientNonempty: rows.filter(r => !r.gold.length && r.windows[index].kept > 0).length,
  };
}

export function paired(oldRows, newRows, index) {
  const result = { wins: 0, ties: 0, losses: 0 };
  assert.equal(oldRows.length, newRows.length);
  for (const [i, a] of oldRows.entries()) {
    const b = newRows[i];
    assert.deepEqual([a.id, a.split, a.kind, a.gold.length], [b.id, b.split, b.kind, b.gold.length]);
    if (!a.gold.length) continue;
    const delta = visibleCount(b, b.windows[index]) - visibleCount(a, a.windows[index]);
    result[delta > 0 ? 'wins' : delta < 0 ? 'losses' : 'ties']++;
  }
  return result;
}

function checkRow(row) {
  assert.equal(row.kind === 'insufficient', row.gold.length === 0);
  assert.ok(row.rankedIds.length <= row.depth && new Set(row.rankedIds).size === row.rankedIds.length);
  for (const { rank, end } of row.gold) {
    assert.ok((rank === 0 && end === 0) || (rank > 0 && rank <= row.rankedIds.length && end > 0));
  }
  assert.deepEqual(row.windows.map(w => w.budget), budgets);
  let previous = 0;
  for (const w of row.windows) {
    assert.ok(w.tokens >= 0 && w.tokens <= w.budget && w.kept >= 0 && w.kept <= row.rankedIds.length);
    assert.equal(w.kept > 0, w.lastChars > 0);
    assert.equal(w.exhausted, !w.truncated && w.kept === row.rankedIds.length);
    const count = visibleCount(row, w);
    assert.ok(count >= previous, 'Evidence lost at larger budget: ' + row.id);
    previous = count;
  }
}

export function buildReport(oldRun, newRun) {
  assert.deepEqual([oldRun.variant, newRun.variant], ['old', 'new']);
  assert.match(oldRun.fixtureSha256, /^[0-9a-f]{64}$/);
  assert.equal(oldRun.fixtureSha256, newRun.fixtureSha256);
  const summary = [], retrieval = [], details = [];
  const runs = [oldRun, newRun];
  const total = 91, positives = 80, validationPositives = 34, quotes = 96;
  for (const run of runs) {
    assert.equal(run.rows.length, depths.length * routes.length * total);
    for (const row of run.rows) {
      checkRow(row);
      details.push({ variant: run.variant, ...row });
    }
  }
  const cases = [];
  for (const depth of depths) {
    for (const route of routes) {
      const groups = runs.map(run => {
        const rows = run.rows.filter(r => r.depth === depth && r.route === route);
        assert.equal(rows.length, total);
        assert.equal(new Set(rows.map(r => r.id)).size, total);
        const labels = rows.map(r => [r.id, r.kind, r.split, r.gold.length]);
        if (!cases.length) cases.push(...labels);
        assert.deepEqual(labels, cases);
        const answered = rows.filter(r => r.gold.length);
        assert.equal(answered.length, positives);
        assert.equal(answered.filter(r => r.split === 'validation').length, validationPositives);
        assert.equal(answered.flatMap(r => r.gold).length, quotes);
        const times = rows.map(r => r.micros).sort((a, b) => a - b);
        const quantile = p => times[Math.ceil(times.length * p) - 1];
        const top6Recall = mean(answered.map(r => r.gold.filter(g => g.rank > 0 && g.rank <= 6).length / r.gold.length));
        const top6MeanTokens = mean(answered.map(r => r.top6Tokens));
        retrieval.push({ variant: run.variant, depth, route, top6Recall, top6MeanTokens,
          p50Micros: quantile(.50), p95Micros: quantile(.95) });
        return rows;
      });
      for (const [i, budget] of budgets.entries()) {
        const [old, current] = groups.map(rows => summarize(rows, i));
        summary.push({ depth, route, budget, old, new: current, ...paired(groups[0], groups[1], i) });
      }
    }
  }
  return {
    fixtureSha256: oldRun.fixtureSha256,
    settings: { budgets, depths, routes, total, positives, validationPositives, quotes, scope: 'selected',
      separator: '\n\n', vectorMinScore: 0.55, rrfK: 60, perHeadingFirstPass: 2 },
    evidenceChunks: { old: oldRun.evidenceChunks, new: newRun.evidenceChunks },
    summary, retrieval, details,
  };
}
