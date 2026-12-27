// 复算只读取脱敏题号、计数及单次计时，不需要原始资料或 Docker。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const sum = (rows, key) => rows.reduce((n, row) => n + row[key], 0);

export function summarize({ phase, slots, rows, busy, deadline, afterWaveWaiting }) {
  assert.equal(afterWaveWaiting.length, Math.ceil(rows.length / slots));
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length);
  const times = rows.map(r => r.ms).sort((a, b) => a - b);
  for (const r of rows) {
    assert(Number.isFinite(r.ms) && r.ms >= 0 && ['bm25f', 'hybrid'].includes(r.route));
    assert([r.at30,r.sources,r.delivered,r.dropped,r.quotes,r.verbatim,r.returned]
      .every(n => Number.isSafeInteger(n) && n >= 0));
    assert(r.at30 <= r.sources && r.delivered <= r.at30 && r.verbatim <= r.quotes);
    assert(r.delivered <= r.returned && r.returned <= 3);
    if (r.error) assert.equal(r.returned + r.dropped, 0);
    else assert.equal(r.at30, r.dropped + r.delivered);
  }
  const negative = rows.filter(r => !r.error && !r.sources);
  const fallback = rows.filter(r => r.route === 'bm25f').length;
  assert(busy + deadline <= fallback);
  return {
    phase, slots, n: rows.length, p95: times[Math.ceil(times.length * .95) - 1],
    over2500: rows.filter(r => r.ms >= 2500).length, failures: rows.filter(r => r.error).length,
    fallback, busy, deadline, other: fallback - busy - deadline,
    peakWaitingAfterWave: Math.max(...afterWaveWaiting), lastWaiting: afterWaveWaiting.at(-1),
    gold: sum(rows, 'sources'), at30: sum(rows, 'at30'), delivered: sum(rows, 'delivered'),
    dropped: sum(rows, 'dropped'), undeliveredOnError: sum(rows.filter(r => r.error), 'at30'),
    falseReturns: negative.filter(r => r.returned).length, negatives: negative.length,
    quotes: sum(rows, 'quotes'), verbatim: sum(rows, 'verbatim'),
  };
}

export function report({ samples }) {
  const profiles = {};
  let sequence;
  for (const name of ['default', 'lock500']) {
    const groups = samples[name].filter(g => g.phase !== 'warm' && g.phase !== 'sources');
    for (const phase of ['normal','locked','recovery']) {
      const waves = groups.filter(g => g.phase === phase);
      assert.deepEqual(waves.map(g => g.slots).sort(), [1,4,8]);
      for (const { rows } of waves) {
        const ids = rows.map(x => x.id);
        assert.equal(ids.length, 16);
        sequence ??= ids;
        assert.deepEqual(ids, sequence, 'Question sequence changed');
      }
    }
    profiles[name] = groups.map(summarize);
  }
  const pool = samples.default.find(g => g.phase === 'sources');
  const all = summarize(pool);
  assert.equal(all.n, 151);
  assert.equal(all.quotes, 175);
  const losses = pool.rows.filter(r => r.dropped > 0).map(r => r.id);
  const misses = pool.rows.filter(r => r.sources > r.at30).map(r => r.id);
  const complete = rows => rows.filter(r => r.sources && r.sources === r.delivered).length;
  const positives = pool.rows.filter(r => r.sources);
  const byCorpus = Object.groupBy(positives, r => /^(la|lb)-/.test(r.id) ? 'local' : 'original');
  assert.equal(byCorpus.local.length, 60);
  assert.equal(byCorpus.original.length, 80);
  const coverage = Object.fromEntries(Object.entries(byCorpus).map(([name, rows]) => [name, {
    n: rows.length, gold: sum(rows, 'sources'), at30: sum(rows, 'at30'), delivered: sum(rows, 'delivered'),
    full: complete(rows), quotes: sum(rows, 'quotes'), verbatim: sum(rows, 'verbatim'),
  }]));
  const warm = Object.fromEntries(Object.entries(samples).map(([key, groups]) =>
    [key, groups.filter(g => g.phase === 'warm').map(summarize)]));
  return { ...profiles, sources: { ...all, full: complete(positives), misses, losses, coverage }, warm };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2] ?? 'live-search.json';
  assert(/^live-search(?:-[a-f0-9-]{36})?\.json$/.test(file));
  const local = new URL('../outputs/evidence/' + file, import.meta.url);
  const input = file !== 'live-search.json' && existsSync(local) ? local : new URL('../docs/evidence/' + file, import.meta.url);
  console.log(JSON.stringify(report(JSON.parse(readFileSync(input, 'utf8'))), null, 2));
}
