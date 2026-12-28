import assert from 'node:assert/strict';
import test from 'node:test';
import { readArchived } from '../../../evidence-archive.mjs';
import { archived } from '../../../p0-prefix-study.mjs';
import { assembleSession, auditSession, sessionReport } from '../../../p0-session-study.mjs';
import { sha } from './p0-design.mjs';

const protocol = sha('合成协议');
const { data:prior } = archived(false, 'recovery');

// 借用原有合成轨迹，在内存替换用量和指纹，不读写实际运行目录。
function sample(stop) {
  const { calls, ...row } = structuredClone(prior.rows.find(r =>
    r.batch === (stop ? 'prefixFinal' : 'prefixFinalRecovery')));
  const plan = { ...prior.plans.prefixFinal, variant:'SESSION_PREFIX', protocol, limits:{ cap:50000, limit:14 } };
  for (const step of row.rounds) for (const entry of step.ledger) entry.layout = plan.variant;
  const progress = [{ kind:'BEGIN', id:'e01' }, { kind:'RESULT', id:'e01', row:structuredClone(row) }];
  const data = { plan, progress, usage:[], traces:[], rows:[row] };
  row.prefix = [];
  for (const { attempt, request, bytes, maxOutput, round, phase, trace, change } of calls) {
    const common = { name:'sessionTrial', caseId:'e01', attempt };
    const cost = { requestBytes:bytes, maxOutputTokens:maxOutput };
    if (stop) data.stop = { ...cost, attempt, caseId:'e01', round, phase, reason:stop };
    if (stop === 'BUDGET' || stop === 'TLS_PREFLIGHT') {
      row.rounds[0].attempts = row.attempts = 0;
      row.rounds[0].ledger = row.answerSources = [];
      if (stop === 'BUDGET') data.stop.requestBytes = 47000;
      break;
    }
    data.usage.push({ ...common, kind:'RESERVED', requestSha256:request, ...cost });
    const [input, hit] = phase === 'ACTION' ? [100,80] : [300,60];
    data.usage.push(stop === 'UNKNOWN' ? { ...common, kind:'UNKNOWN', httpStatus:502 }
      : { ...common, kind:'REPORTED', httpStatus:200, prompt_tokens:input, completion_tokens:5,
        total_tokens:input + 5, prompt_cache_hit_tokens:hit,
        ...(stop === 'CACHE_INVALID' ? {} : { prompt_cache_miss_tokens:input - hit }) });
    data.traces.push({ attempt, trace });
    row.prefix.push({ attempt, round, phase, trace, change });
  }
  return data;
}

test('单场分阶段与分轮加权，原两场独立复核，禁止写入调用原文', () => {
  const input = sample();
  input.plan.secret = input.usage[0].body = input.rows[0].rounds[0].toolArguments = 'not-for-archive';
  const data = assembleSession(input);
  assert(!JSON.stringify(data).includes('not-for-archive'));
  const { budget, comparisons, matchedRounds } = sessionReport(JSON.parse(JSON.stringify(data)), protocol);
  assert.equal(matchedRounds, 6);
  assert.deepEqual(comparisons.SESSION_PREFIX.matched, comparisons.SESSION_PREFIX.observed);
  assert.deepEqual(budget, { count:12, spent:2460, held:0, unknown:0 });
  assert.equal(comparisons.LEGACY.observed.tokens, 58850);
  assert.equal(comparisons.LEGACY.observed.repairs, 1);
  assert.equal(comparisons.FINAL_PREFIX.observed.uncached, 19192);
  const { complete, rounds, observed, bands } = comparisons.SESSION_PREFIX;
  assert(complete && rounds === 6);
  assert.equal(observed.hitRatePct, 35);
  assert.equal(observed.byPhase.ACTION.hitRatePct, 80);
  assert.equal(bands['1'].tokens, 410);
  assert.equal(bands['2-6'].uncached, 1300);
  assert.equal(bands['4-6'].byPhase.FINAL.requests, 3);
});

test('预占前拦截不计请求，已发未知保留整笔，缓存异常保留实耗，均不算完整场', () => {
  for (const reason of ['TLS_PREFLIGHT','BUDGET','UNKNOWN','CACHE_INVALID']) {
    const data = assembleSession(sample(reason));
    const { comparisons, budget, matchedRounds } = sessionReport(data, protocol);
    assert.equal(matchedRounds, 0);
    assert.equal(comparisons.LEGACY.matched.requests, 0);
    assert.equal(comparisons.SESSION_PREFIX.unfinished[0].requests, budget.count);
    assert.equal(comparisons.SESSION_PREFIX.complete, false);
    assert.equal(budget.count, Number(['UNKNOWN','CACHE_INVALID'].includes(reason)));
    assert.equal(budget.held, reason === 'UNKNOWN' ? data.calls[0].bytes + 3512 : 0);
    assert.equal(budget.spent, reason === 'CACHE_INVALID' ? 105 : 0);
    assert.equal(comparisons.SESSION_PREFIX.observed.hitRatePct, null);
  }
  const low = sample('BUDGET');
  low.stop.requestBytes = 100;
  assert.throws(() => auditSession(assembleSession(low), protocol));
  const stopped = sample('CACHE_INVALID');
  stopped.usage[1].prompt_cache_miss_tokens = 21;
  const local = stopped.progress[1].row;
  local.attempts++;
  local.rounds[0].attempts++;
  local.rounds[0].ledger.push({ ...local.rounds[0].ledger[0], ordinal:2, attempt:sha('未出站') });
  const { observed } = sessionReport(assembleSession(stopped), protocol).comparisons.SESSION_PREFIX;
  assert.equal(observed.requests, 1);
  assert.equal(observed.cacheInvalid, 1);
  assert.equal(observed.cacheMissing, 0);
});

test('进程中断只有末笔预占时，不猜测轮次、阶段或成本', () => {
  const input = sample();
  input.progress.pop();
  input.usage.length = 3;
  input.traces.length = 1;
  delete input.rows;
  const { comparisons, budget, matchedRounds } = sessionReport(assembleSession(input), protocol);
  assert.equal(matchedRounds, null);
  assert.equal(comparisons.FINAL_PREFIX.matched, null);
  assert.equal(comparisons.SESSION_PREFIX.systemSegments, null);
  assert.deepEqual(budget, { count:2, spent:105, unknown:1, held:input.usage[2].requestBytes + 3512 });
  assert.equal(comparisons.SESSION_PREFIX.complete, false);
  assert.equal(comparisons.SESSION_PREFIX.rounds, null);
});

test('三场只对齐共同完成的四轮，单列未完成第五轮和偏离首轮系统段的修复路径', () => {
  const data = JSON.parse(readArchived('p0-prefix/session.json.gz'));
  const { comparisons, matchedRounds } = sessionReport(data, data.plan.protocol);
  assert.equal(matchedRounds, 4);
  const { LEGACY:legacy, FINAL_PREFIX:ref, SESSION_PREFIX:trial } = comparisons;
  const counts = c => [c.requests, c.tokens, c.input, c.cached, c.uncached, c.repairs];
  assert.deepEqual([legacy,ref,trial].map(g => counts(g.matched)), [
    [9,38078,35713,21888,13825,1], [8,34019,32010,20352,11658,0], [10,30319,27439,12800,14639,2],
  ]);
  assert.deepEqual(legacy.unfinished, []);
  assert.equal(trial.unfinished.length, 1);
  const [fifth] = trial.unfinished;
  assert.equal(fifth.round, 5);
  assert.deepEqual(counts(fifth), [1,2482,2336,1792,544,0]);
  assert.equal(trial.matched.tokens + fifth.tokens, trial.observed.tokens);
  assert.equal(trial.matched.byPhase.ACTION.requests, 4);
  assert.equal(legacy.systemSegments.changedRepairPath.requests, 0);
  assert.deepEqual(ref.systemSegments.repairPath, []);
  const { ACTION, FINAL, repairPath, changedRepairPath } = trial.systemSegments;
  assert.deepEqual(ACTION.initial.map(c => c.sameAsFirst), [true,true,true,true,true]);
  assert.deepEqual(FINAL.initial.map(c => c.sameAsFirst), [true,true,false,true]);
  assert.deepEqual(repairPath.map(c => [c.round,c.phase,c.sameAsFirst]), [
    [1,'FINAL_REPAIR',false], [3,'ACTION_REPAIR',false], [3,'FINAL',false],
  ]);
  assert.deepEqual(counts(changedRepairPath), [3,14373,13423,6272,7151,2]);
});

test('拒绝错位回执、阶段、摘要、越限、未知后继续和伪造协议', () => {
  for (const edit of [
    d => d.usage[1].attempt = d.usage[2].attempt,
    d => d.usage[1].kind = 'UNKNOWN',
    d => d.usage[1].prompt_cache_hit_tokens++,
    d => d.usage[0].requestBytes = 47000,
    d => d.plan.protocol = sha('other'),
    d => d.plan.limits.cap++,
    d => d.rows[0].prefix[0].phase = 'FINAL',
    d => d.traces[0].trace.parts[0].bytes++,
    d => d.progress[1].row.rounds[0].question += '变更',
  ]) {
    const input = sample();
    edit(input);
    assert.throws(() => auditSession(assembleSession(input), protocol));
  }
});
