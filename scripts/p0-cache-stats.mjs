// 只读归档。按出站先后和每轮尝试数分配回执，旧数据不从请求顺序猜阶段。
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { fidelity } from './eval/interview/p0/p0-design.mjs';
import { archive, report, reviewsFor } from './p0-fidelity.mjs';

const phases = ['ACTION', 'ACTION_TOOL', 'ACTION_CONTINUE', 'ACTION_REPAIR', 'FINAL', 'FINAL_REPAIR'];
const natural = n => Number.isSafeInteger(n) && n >= 0;
const ranges = { '1': [1,1], '2-3': [2,3], '4-5': [4,5], '6': [6,6], '4-6': [4,6] };

function align(row) {
  const { calls, attempts, rounds = [{ round: 1, attempts }] } = row;
  assert.equal(attempts, calls.length);
  assert(rounds.length <= 6);
  const aligned = [];
  for (const [i, step] of rounds.entries()) {
    assert.equal(step.round, i + 1);
    assert(natural(step.attempts) && aligned.length + step.attempts <= attempts);
    for (let j = 0; j < step.attempts; j++) {
      const call = calls[aligned.length];
      if (call.round !== undefined || call.phase !== undefined) {
        assert.equal(call.round, step.round);
        assert(phases.includes(call.phase));
      }
      aligned.push({ ...call, round: step.round, phase: call.phase ?? 'UNKNOWN' });
    }
  }
  assert.equal(aligned.length, attempts);
  return aligned;
}

// 输入、输出与总量，以及命中、未命中与输入，分别满足两项之和等于总数。
function classify(a, b, sum) {
  if ([a,b,sum].some(n => n != null && !natural(n))) return 'Invalid';
  if (a == null || b == null || sum == null) return 'Missing';
  return a + b === sum ? 'Reported' : 'Invalid';
}

function usage(calls) {
  const result = { requests: calls.length, reported: 0, usageMissing: 0, usageInvalid: 0,
    input: 0, output: 0, tokens: 0, cacheReported: 0, cacheMissing: 0, cacheInvalid: 0,
    cached: 0, uncached: 0 };
  for (const { input, output, total, cached, uncached } of calls) {
    const status = input === 0 ? 'Invalid' : classify(input, output, total);
    if (status !== 'Reported') {
      result['usage' + status]++;
      continue;
    }
    result.reported++;
    result.input += input;
    result.output += output;
    result.tokens += total;
    const cache = classify(cached, uncached, input);
    result['cache' + cache]++;
    if (cache !== 'Reported') continue;
    result.cached += cached;
    result.uncached += uncached;
  }
  const classified = result.cached + result.uncached;
  return { ...result, hitRatePct: classified ? Number((100 * result.cached / classified).toFixed(4)) : null };
}

const group = (calls, key, summarize = usage) => Object.fromEntries(
  [...Map.groupBy(calls, c => c[key])].map(([name, list]) => [name, summarize(list)]));

export function cacheStats(rows, faithful = null) {
  const calls = rows.flatMap(align);
  const total = usage(calls);
  const finished = rows.filter(r => r.status === 'SUCCEEDED').length;
  assert(faithful === null || (natural(faithful) && faithful <= finished));
  assert(rows.every(r => ['SUCCEEDED','FAILED'].includes(r.status) && natural(r.elapsedMs)));
  const times = rows.map(r => r.elapsedMs).sort((a,b) => a - b);
  // 失败、修复和工具回填都进分子。缺少缓存拆分时仍可核算已完整回报的总用量。
  const amortize = n => ({
    tokens: n && total.requests && total.reported === total.requests ? Math.round(total.tokens / n) : null,
    uncached: n && total.requests && total.cacheReported === total.requests ? Math.round(total.uncached / n) : null,
  });
  return {
    sessions: rows.length, finished, faithful, p95Ms: times[Math.ceil(times.length * .95) - 1] ?? null,
    total, perFinished: amortize(finished), perFaithful: amortize(faithful),
    byRound: group(calls, 'round'), byPhase: group(calls, 'phase'),
    byRoundPhase: group(calls, 'round', list => group(list, 'phase')),
    bands: Object.fromEntries(Object.entries(ranges).map(([name, [start, end]]) =>
      [name, usage(calls.filter(c => c.round >= start && c.round <= end))])),
  };
}

export function checkBaseline() {
  const data = archive('A');
  const reviewed = report(data, reviewsFor('A')).new; // report 先 audit 完整的两版归档，再复核双评。
  const rows = data.rows.filter(r => fidelity[r.batch].version === 'new');
  const stats = cacheStats(rows, reviewed.faithful);
  assert.deepEqual([stats.sessions, stats.finished, stats.faithful], [12, 12, 4]);
  assert.deepEqual(Object.keys(stats.byPhase), ['UNKNOWN']);
  const counts = s => [s.requests, s.cached, s.input, s.uncached, s.tokens];
  const { bands, total } = stats;
  assert.deepEqual([bands[1], bands['2-3'], bands['4-5'], bands[6], bands['4-6'], total].map(counts), [
    [29, 83328, 110136, 26808, 117083], [52, 137216, 206774, 69558, 219978],
    [49, 116352, 218666, 102314, 230175], [24, 53504, 118572, 65068, 125101],
    [73, 169856, 337238, 167382, 355276], [154, 390400, 654148, 263748, 692337],
  ]);
  return stats;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.deepEqual(process.argv.slice(2), ['--check']);
  const { sessions, finished, faithful, p95Ms, total, perFinished, perFaithful, bands } = checkBaseline();
  console.log(JSON.stringify({ sessions, finished, faithful, p95Ms, total, perFinished, perFaithful, bands }));
}
