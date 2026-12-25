import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGlobalReport } from './global-token-budget-report.mjs';

function fixture(variant) {
  const rows = [];
  for (const depth of [30, 100]) {
    for (const route of ['bm25f', 'bge', 'hybrid']) {
      for (let i = 0; i < 140; i++) {
        const anchor = i < 80;
        const reachesSecond = anchor === (variant === 'new');
        const gold = [{ rank: 2, end: 20 }];
        if (anchor) gold.push({ rank: 1, end: 20 });
        rows.push({
          id: 'q' + i, cohort: anchor ? 'anchor' : 'local', split: 'validation', kind: 'positive',
          topic: 'java', depth, route, rankedIds: [0, 1, 2], gold,
          windows: [1000, 2000, 4000].map(budget => ({
            budget, tokens: budget, kept: reachesSecond || budget > 1000 ? 2 : 1, lastChars: 20,
            truncated: true, exhausted: false,
          })),
        });
      }
    }
  }
  return { variant, documents: 508, chunks: 12139, fixtureSha256: 'a'.repeat(64), rows };
}

test('joins by question ID, reports macro recall and preserves cohort weights in each paired resample', () => {
  const a = fixture('old'), b = fixture('new');
  b.rows.reverse();
  const { summary } = buildGlobalReport(a, b);
  assert.equal(summary.length, 54);
  const [all, anchor, local] = ['all', 'anchor', 'local'].map(name =>
    summary.find(row => row.cohort === name && row.budget === 1000));
  assert.equal(all.old.recall, 0.714286);
  assert.equal(all.new.recall, 0.571429);
  assert.equal(all.old.quotes, 140);
  assert.equal(all.new.quotes, 160);
  assert.deepEqual([all.wins, all.ties, all.losses], [80, 0, 60]);
  assert.deepEqual([anchor.delta, local.delta, all.delta], [0.5, -1, -0.142857]);
  assert.deepEqual(all.ci95, [all.delta, all.delta]);
  for (const row of summary) {
    assert.equal(row.wins + row.ties + row.losses, row.questions);
    if (row.budget > 1000) assert.deepEqual(row.ci95, [0, 0]);
  }
});

test('accounts for missing candidates, budget exclusion and partial quotes independently', () => {
  const a = fixture('old'), b = fixture('new');
  for (const row of b.rows) {
    if (row.id === 'q0') row.gold[0] = { rank: 0, end: 0 };
    if (row.id === 'q1') row.gold[0] = { rank: 2, end: 21 };
  }
  const report = buildGlobalReport(a, b);
  const sample = report.summary[0];
  assert.deepEqual(sample.new.missed, { outsideRanking: 1, beyondWindow: 60, cutInLastBlock: 1 });
  assert.equal(sample.new.quotes + 62, sample.goldQuotes);
  assert.ok(sample.ci95[0] < sample.delta && sample.ci95[1] > sample.delta);
  assert.deepEqual(buildGlobalReport(a, b).summary, report.summary);
});

test('rejects inconsistent corpus, incomplete factorial design, duplicate labels and invalid windows', () => {
  const original = fixture('old');
  for (const edit of [
    run => { run.fixtureSha256 = 'b'.repeat(64); },
    run => { run.documents = 507; },
    run => { run.rows.pop(); },
    run => { run.rows[0].id = run.rows[1].id; },
    run => { run.rows[0].topic = 'changed'; },
    run => { run.rows[0].gold = []; },
    run => { run.rows[0].gold[0].rank = 4; },
    run => { run.rows[0].rankedIds[0] = '/path/to/article'; },
    run => { run.rows[0].rankedIds[0] = 1; },
    run => { run.rows[0].windows[0].tokens = 1001; },
    run => { run.rows[0].windows[1].lastChars = 19; },
  ]) {
    const modified = fixture('new');
    edit(modified);
    assert.throws(() => buildGlobalReport(original, modified), assert.AssertionError);
  }
});
