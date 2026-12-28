import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loadCorpus } from './rag-corpus.mjs';
import { buildReport, paired, visibleCount } from './rag-token-budget-report.mjs';

test('only complete quotes in visible chunks count, including the exact cut point', () => {
  const row = { gold: [{ rank: 0, end: 0 }, { rank: 1, end: 999 }, { rank: 2, end: 12 }, { rank: 3, end: 1 }] };
  assert.equal(visibleCount(row, { kept: 0, lastChars: 0 }), 0);
  assert.equal(visibleCount(row, { kept: 2, lastChars: 11 }), 1);
  assert.equal(visibleCount(row, { kept: 2, lastChars: 12 }), 2);
});

test('paired counts exclude no-answer questions and reject mismatched labels', () => {
  const hit = { rank: 1, end: 20 };
  const make = (i, lastChars) => ({ id: String(i), gold: i === 3 ? [] : [hit], windows: [{ kept: 1, lastChars }] });
  const a = [make(0, 20), make(1, 10), make(2, 20), make(3, 20)];
  const b = [make(0, 10), make(1, 20), make(2, 20), make(3, 1)];
  assert.deepEqual(paired(a, b, 0), { wins: 1, ties: 1, losses: 1 });
  assert.throws(() => paired(a, b.reverse(), 0));
});

const evidence = async name => JSON.parse(await readFile(new URL('../../../docs/evidence/' + name + '.json', import.meta.url), 'utf8'));

test('archived per-question scores reproduce both summaries within the token caps', async () => {
  const report = await evidence('rag-token-budget');
  const [oldRun, newRun] = ['old', 'new'].map(variant => ({
    variant, fixtureSha256: report.fixtureSha256, evidenceChunks: report.evidenceChunks[variant],
    rows: report.details.filter(r => r.variant === variant),
  }));
  const result = buildReport(oldRun, newRun);
  assert.deepEqual(result.summary, report.summary);
  assert.deepEqual(result.retrieval, report.retrieval);
  assert.equal(result.summary.length, 18);
  assert.equal(result.summary.filter(r => r.depth === 30).length, 9);
  for (const group of result.summary) {
    assert.equal(group.wins + group.ties + group.losses, 80);
    for (const score of [group.old, group.new]) {
      const { outsideRanking, beyondWindow, cutInLastBlock } = score.missed;
      assert.equal(score.quotes + outsideRanking + beyondWindow + cutInLastBlock, 96);
    }
  }
  oldRun.rows[0].windows[0].tokens = 1001;
  assert.throws(() => buildReport(oldRun, newRun));
});

test('independent replay matches gold text in the actual visible prefixes', async () => {
  const report = await evidence('rag-token-budget');
  const { diagnostics } = await evidence('reference-retrieval-diagnostics');
  const baseline = JSON.parse(await readFile(new URL('./rag-token-budget-baseline.json', import.meta.url), 'utf8'));
  assert.equal(diagnostics.fixtureSha256, report.fixtureSha256);
  assert.equal(baseline.fixtureSha256, report.fixtureSha256);

  // 两版共用标注。旧版只需从固定语料还原含引文的 60 个块。
  const { documents } = await loadCorpus();
  const oldChunks = Object.fromEntries(Object.entries(baseline.ranges).map(([id, [start, end]]) => {
    const documentId = id.split(':')[0];
    const { content } = documents.find(doc => doc.id === documentId);
    return [id, { documentId, content: content.slice(start, end) }];
  }));
  const oldGold = new Map();
  for (const { id, gold } of diagnostics.details) {
    oldGold.set(id, gold.map(({ source, quote }) => {
      const documentId = source.split(':')[0];
      const chunkIds = Object.keys(oldChunks).filter(key =>
        oldChunks[key].documentId === documentId && oldChunks[key].content.includes(quote));
      assert.equal(chunkIds.length, 1, id);
      return { quote, chunkIds };
    }));
  }
  const oldRankings = [];
  for (const row of report.details) {
    const reference = diagnostics.details.find(r => r.id === row.id);
    const legacy = row.variant === 'old';
    const chunks = legacy ? oldChunks : diagnostics.chunks;
    const gold = legacy ? oldGold.get(row.id) : reference.gold;
    assert.equal(gold.length, row.gold.length);
    if (row.depth === 30) {
      const ids = row.rankedIds.slice(0, row.route === 'hybrid' ? 6 : 30);
      if (legacy) oldRankings.push([row.id, row.route, ids]);
      else {
        const stage = { bm25f: 'lexicalTop30', bge: 'vectorTop30', hybrid: 'finalTop6' }[row.route];
        assert.deepEqual(ids, reference.scopes.selected.stages[stage].map(hit => hit.chunkId));
      }
    }
    for (const window of row.windows) {
      const visible = row.rankedIds.slice(0, window.kept);
      const hits = gold.filter(g => visible.some((id, i) => {
        if (!g.chunkIds.includes(id)) return false;
        const text = chunks[id].content;
        return (i + 1 === window.kept ? text.slice(0, window.lastChars) : text).includes(g.quote);
      }));
      assert.equal(visibleCount(row, window), hits.length, [row.id, row.route, row.variant, window.budget].join('/'));
    }
  }
  // 旧版指纹取自原始分块对照，按题号、路线和有序候选 ID 核对全部 273 组排名。
  assert.equal(createHash('sha256').update(JSON.stringify(oldRankings)).digest('hex'), baseline.rankingsSha256);
});
