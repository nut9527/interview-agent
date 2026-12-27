// 只读复算 claim-study。账本按同步追加顺序记录预留和回执，同毫秒也按原行序处理。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const read = name => readFileSync(new URL('../docs/evidence/claim-study/' + name, import.meta.url), 'utf8');
const sum = (xs, k) => xs.reduce((n, x) => n + x[k], 0);
const count = n => Number.isSafeInteger(n) && n >= 0;

export function timeline(events, { model, parallelism }) {
  const seen = new Set(), active = new Map(), rows = [];
  let last = -Infinity;
  for (const e of events) {
    const at = Date.parse(e.at);
    assert(Number.isFinite(at) && new Date(at).toISOString() === e.at && at >= last, 'Invalid ledger time');
    last = at;
    if (e.kind === 'reserved') {
      assert(e.id && !seen.has(e.id) && /^[a-f0-9]{64}$/.test(e.fingerprint), 'Invalid reservation');
      assert(e.model === model && active.size < parallelism, 'Unexpected model or concurrency');
      seen.add(e.id);
      const { id, task, batch, key, family, round, version, fingerprint } = e;
      const row = { id, task, batch, key, family, round, version, fingerprint, start: at, load: active.size + 1 };
      row.versionLoad = 1 + [...active.values()].filter(r => r.version === version).length;
      active.set(id, row);
      rows.push(row);
    } else {
      const r = active.get(e.id);
      assert(r && e.kind === 'reported' && e.batch === r.batch && e.providerModel === model
        && e.http === 200 && e.finish === 'stop', 'Missing or invalid receipt');
      assert([e.input, e.output, e.cached, e.ms].every(count) && e.cached <= e.input
        && e.input + e.output === e.tokens, 'Missing or invalid usage');
      Object.assign(r, { end: at, ms: e.ms, input: e.input, hit: e.cached, output: e.output });
      active.delete(e.id);
    }
  }
  assert.equal(active.size, 0, 'Unsettled requests');
  return rows;
}

function percentiles(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const rank = p => values[Math.ceil(values.length * p) - 1];
  return { p50: rank(.50), p95: rank(.95) };
}

export function stats(rows) {
  const input = sum(rows, 'input'), hit = sum(rows, 'hit');
  const hits = Object.groupBy(rows, r => r.hit);
  return { n: rows.length, input, hit, hitPct: input ? +(100 * hit / input).toFixed(2) : null,
    hitsPerCall: Object.fromEntries(Object.entries(hits).map(([k, list]) => [k, list.length])),
    output: sum(rows, 'output'), outputTokens: percentiles(rows.map(x => x.output)),
    latencyMs: percentiles(rows.map(x => x.ms)) };
}

// 同一组内按实际预留顺序取相邻两次，不能把第 2/3 轮编号当成发出顺序。
export function adjacent(rows, key) {
  const previous = new Map(), pairs = [];
  for (const row of rows) {
    const prior = previous.get(row[key]);
    if (prior) pairs.push({ row, startMs: row.start - prior.start, afterReceiptMs: row.start - prior.end });
    previous.set(row[key], row);
  }
  return pairs;
}

function gaps(pairs) {
  return { n: pairs.length, overlap: pairs.filter(p => p.afterReceiptMs < 0).length,
    startMs: percentiles(pairs.map(p => p.startMs)), afterReceiptMs: percentiles(pairs.map(p => p.afterReceiptMs)) };
}

function versionReport(reviews, heldPairs, version, { parallelism, repeatFamily }) {
  const rows = reviews.filter(x => x.version === version);
  const first = rows.filter(x => x.round === 1);
  assert.equal(new Set(first.map(x => x.fingerprint)).size, first.length);
  assert.equal(new Set(first.map(x => x.key)).size, first.length);
  const f09 = rows.filter(x => x.family === repeatFamily);
  const grouped = Object.values(Object.groupBy(f09, x => x.fingerprint));
  assert.equal(grouped.length, 6);
  for (const group of grouped) {
    assert.equal(new Set(group.map(r => r.key)).size, 1);
    assert.equal(group[0].round, 1);
    assert.deepEqual(group.map(r => r.round).sort(), [1, 2, 3]);
  }
  assert(rows.every(r => r.round === 1 || r.family === repeatFamily));
  const full = heldPairs.filter(pair => pair.every(r => r.load === parallelism));
  return {
    primary: stats(first),
    sameFamily: gaps(adjacent(first, 'family')),
    atCapacity: first.filter(r => r.load === parallelism).length,
    sameVersionAtCapacity: first.filter(r => r.versionLoad === parallelism).length,
    held: stats(heldPairs.flat().filter(r => r.version === version)),
    heldBothAtCapacity: [0, 1].map(i => stats(full.map(pair => pair[i]).filter(r => r.version === version))),
    repeats: [0, 1, 2].map(i => {
      const current = grouped.map(group => group[i]);
      const edges = i ? grouped.flatMap(group => adjacent(group.slice(i - 1, i + 1), 'fingerprint')) : [];
      return { ...stats(current), gaps: i ? gaps(edges) : null };
    }),
    round3Before2: grouped.filter(group => group[1].round === 3).length,
  };
}

function ledger() {
  const design = JSON.parse(read('design.json'));
  const { summary, claims } = JSON.parse(read('results.json'));
  const raw = read('calls.jsonl').replaceAll('\r\n', '\n');
  assert.equal(createHash('sha256').update(raw).digest('hex'), summary.ledgerSha256, 'Ledger changed');
  const all = timeline(raw.trim().split('\n').map(JSON.parse), design);
  const reviews = all.filter(x => x.task === 'review');
  return { design, summary, claims, all, reviews };
}

export function history() {
  const { design, summary, all, reviews } = ledger();
  const held = reviews.filter(x => ['test-1', 'test-2'].includes(x.batch));
  const pairs = Object.values(Object.groupBy(held, x => x.key));
  assert.equal(pairs.length, design.heldout);
  for (const pair of pairs) {
    assert.deepEqual(pair.map(r => r.version).sort(), ['v1', 'v2']);
    assert(pair[0].end <= pair[1].start && pair[0].family === pair[1].family);
  }
  const result = {
    total: stats(all), otherTasks: stats(all.filter(x => x.task !== 'review')),
    v1: versionReport(reviews, pairs, 'v1', design),
    v2: versionReport(reviews, pairs, 'v2', design),
  };
  for (const k of ['input', 'output']) assert.equal(result.total[k], summary.total[k]);
  assert.equal(result.total.n, 402);
  assert.equal(reviews.length, 348);
  for (const v of ['v1', 'v2']) assert.equal(result[v].primary.n, design.claims);
  return result;
}

// 事后诊断。按题目键配对，仅比较两批同题的表现，不能把变化归因于单项改动。
export async function matched() {
  const { plan, report, archive } = await import('./p2-schedule.mjs');
  const data = JSON.parse(readFileSync(archive, 'utf8'));
  const current = report(data).all;
  const { reviews, claims } = ledger();
  const selected = reviews.filter(x => x.version === 'v2' && x.round === 1 && plan.some(t => t.key === x.key));
  assert.equal(selected.length, plan.length);
  const changed = [], first = [], waiting = [], returned = [];
  let correct = 0;
  for (const [i, row] of data.rows.entries()) {
    const prior = claims.find(c => c.key === row.key);
    const { family, truth } = plan[i];
    assert(prior.family === family && prior.truth === truth);
    assert(selected.some(x => x.key === row.key && x.family === family));
    if (prior.v2 === truth) correct++;
    if (prior.v2 !== row.status) changed.push({ family, key: row.key, truth, before: prior.v2, now: row.status });
    const earlier = data.rows.slice(0, i).filter((_, j) => plan[j].family === family);
    const group = !earlier.length ? first : earlier.some(r => r.end <= row.start) ? returned : waiting;
    group.push({ ...row, ms: row.end - row.start });
  }
  return { historical: { ...stats(selected), correct }, current, changed,
    byPriorResponse: { first: stats(first), waiting: stats(waiting), returned: stats(returned) } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  assert(!args.length || (args.length === 1 && args[0] === '--paired'));
  console.log(JSON.stringify(args.length ? await matched() : history(), null, 2));
}
