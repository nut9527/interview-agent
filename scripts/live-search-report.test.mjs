import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { report, summarize } from './live-search-report.mjs';

test('separate late rankings, delivered references, negative replies and source filtering', () => {
  const row = { ms: 20, route: 'hybrid', sources: 2, at30: 2, delivered: 1, dropped: 1,
    returned: 3, quotes: 3, verbatim: 1 };
  const negative = { ...row, sources: 0, at30: 0, delivered: 0, dropped: 0, quotes: 0, verbatim: 0 };
  const failure = { error: 'TOOL_MCP_FAILED', ms: 2501, delivered: 0, dropped: 0, returned: 0, verbatim: 0 };
  const rows = [{...row,id:1}, {...row,id:2,...failure},
    {...negative,id:3,route:'bm25f'}, {...negative,id:4,...failure}];
  const group = { rows, slots: 2, afterWaveWaiting: [2,0], busy: 1, deadline: 0 };
  const s = summarize(group);
  assert.deepEqual([s.p95,s.failures,s.at30,s.delivered,s.dropped,s.undeliveredOnError], [2501,2,4,1,1,2]);
  assert.deepEqual([s.falseReturns,s.negatives,s.peakWaitingAfterWave,s.lastWaiting], [1,1,2,0]);
  assert.throws(() => summarize({...group, deadline: 1}));
  assert.throws(() => summarize({...group, rows: rows.map(r => ({...r,dropped: 1}))}));
});

test('archived MCP groups share the question sequence and account for all gold sources', () => {
  const data = JSON.parse(readFileSync(new URL('../docs/evidence/live-search.json', import.meta.url), 'utf8'));
  const { sources, warm, ...profiles } = report(data);
  assert.equal(warm.lock500[0].n + warm.lock500[1].n, 12);
  assert.deepEqual([sources.at30, sources.delivered, sources.dropped, sources.falseReturns], [155,119,36,11]);
  assert.deepEqual([sources.coverage.local.full, sources.coverage.original.full], [48,57]);
  assert.deepEqual(profiles.default.filter(g => g.phase === 'locked').map(g => g.lastWaiting), [16,32,48]);
  assert(profiles.lock500.every(g => g.peakWaitingAfterWave === 0));
  assert.equal(sources.at30, sources.delivered + sources.dropped + sources.undeliveredOnError);
  for (const groups of Object.values(profiles)) {
    assert.equal(groups.length, 9);
    assert.equal(new Set(groups.map(g => g.gold)).size, 1);
    assert(groups.filter(g => g.phase === 'locked').every(g => g.fallback === g.n));
    assert(groups.filter(g => g.phase === 'recovery').every(g => g.lastWaiting === 0));
  }
  data.samples.default.find(g => g.phase === 'normal').rows.reverse();
  assert.throws(() => report(data), /Question sequence/);
});
