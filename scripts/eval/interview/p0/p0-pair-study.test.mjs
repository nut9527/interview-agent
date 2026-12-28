import assert from 'node:assert/strict';
import test from 'node:test';
import { readArchived } from '../../../evidence-archive.mjs';
import { sha } from './p0-design.mjs';
import { pairReport } from '../../../p0-pair-study.mjs';
import { archived } from '../../../p0-prefix-study.mjs';
import { traceCalls } from './p0-prefix.mjs';
import { assembleSession } from '../../../p0-session-study.mjs';

// 仅在内存重放已登记轨迹，第二臂用不同的旧轨迹模拟修复、拦截和缺失回执。
const { data:source } = archived(false, 'recovery');
const protocol = sha('pair test');
function fixture(batch, recorded) {
  const { calls, ...row } = structuredClone(source.rows.find(r => r.batch === recorded));
  const first = batch === 'pairFinal';
  const layout = first ? 'FINAL_PREFIX' : 'SESSION_PREFIX';
  const plan = { ...source.plans.prefixFinal, variant:layout, protocol, limits:{ cap:180000, limit:32, perArm:16 },
    started:source.plans[first ? 'prefixFinal' : 'prefixFinalRecovery'].started };
  for (const s of row.rounds) for (const e of s.ledger) e.layout = layout;
  const progress = [{ id:'e01', kind:'BEGIN' }, { id:'e01', kind:'RESULT', row:structuredClone(row) }];
  const traces = [], usage = [];
  row.prefix = [];
  for (const c of calls) {
    const { attempt, trace, phase, round, change } = c;
    const common = { name:batch, caseId:'e01', attempt };
    usage.push({ ...common, kind:'RESERVED', requestSha256:c.request, requestBytes:c.bytes, maxOutputTokens:c.maxOutput },
      c.unknown ? { ...common, kind:'UNKNOWN' } : { ...common, kind:'REPORTED', httpStatus:200,
        prompt_tokens:c.input, completion_tokens:c.output, total_tokens:c.total,
        prompt_cache_hit_tokens:c.cached, prompt_cache_miss_tokens:c.uncached });
    traces.push({ attempt, trace });
    row.prefix.push({ attempt, trace, phase, round, change });
  }
  return assembleSession({ plan, progress, traces, usage, rows:[row] }, { batch, layout });
}
const pair = () => ({ pairFinal:fixture('pairFinal','prefixFinalRecovery'), pairSession:fixture('pairSession','prefixLegacy') });

test('两臂按顺序累计，用量、修复率和首轮窗口各自核算', () => {
  const { budget, matchedRounds, complete, arms:{ pairFinal:a, pairSession:b } } = pairReport(pair(), protocol);
  assert(complete && matchedRounds === 6);
  assert.deepEqual(budget, { count:25, spent:113613, held:0, unknown:0 });
  assert.deepEqual(a.budget, { count:12, spent:54763, held:0, unknown:0 });
  assert.deepEqual(a.perFinished, { tokens:54763, uncached:19192 });
  assert.equal(a.bands['1'].tokens, 7948);
  assert.equal(a.bands['2-6'].tokens, 46815);
  assert.equal(a.bands['4-6'].uncached, 10761);
  assert.deepEqual(b.rejectedByKind, { action:1, validation:0 });
  assert.equal(b.observed.byPhase.ACTION_REPAIR.tokens, 3018);
  assert.equal(b.repairRoundPct, 16.6667);
  assert.equal(b.matched.tokens, 58850);
});

test('首臂中断保留预占，不允许启动第二臂；缺少第二臂不算整对完成', () => {
  const pairFinal = fixture('pairFinal','prefixFinal');
  const { budget, arms, complete } = pairReport({ pairFinal }, protocol);
  assert(!complete && !arms.pairSession.started && !arms.pairFinal.complete);
  assert.deepEqual(budget, { count:1, spent:0, held:15286, unknown:1 });
  assert.deepEqual(arms.pairFinal.perFinished, { tokens:null, uncached:null });
  assert.throws(() => pairReport({ ...pair(), pairFinal }, protocol), /incomplete first arm/);
  assert.equal(pairReport({ pairFinal:pair().pairFinal }, protocol).matchedRounds, null);
  assert.throws(() => pairReport({ pairSession:pair().pairSession }, protocol));
});

test('同轮两次修复只占一个修复轮，分别保留两笔实耗', () => {
  const data = pair(), arm = data.pairSession;
  const saved = JSON.parse(readArchived('p0-prefix/session.json.gz'));
  const request = saved.calls.find(c => c.phase === 'FINAL_REPAIR');
  const first = arm.row.rounds[0];
  first.ledger.push({ ...first.ledger[2], ordinal:4, phase:request.phase, attempt:request.attempt });
  for (const item of [first, arm.row]) {
    item.repairs++;
    item.attempts++;
  }
  arm.row.rejections.push({ call:3, kind:'validation' });
  arm.row.answerSources.splice(3, 0, true);
  arm.calls.splice(3, 0, request);
  arm.calls = traceCalls(arm.row, arm.calls, arm.plan.variant);
  const { arms:{ pairSession:b } } = pairReport(data, protocol);
  assert.deepEqual([b.repairRounds,b.observed.repairs,b.rejections,b.sentRounds], [1,2,2,6]);
  assert.equal(b.perFinished.tokens, 58850 + request.total);
});

test('缓存拆分异常时保留已知实耗，禁用第二臂', () => {
  const pairFinal = fixture('pairFinal','prefixFinal');
  const [call] = pairFinal.calls;
  delete call.unknown;
  Object.assign(call, { input:100, output:10, total:110, cached:80 });
  pairFinal.stop = { caseId:'e01', attempt:call.attempt, reason:'CACHE_INVALID', phase:'ACTION', round:1,
    requestBytes:call.bytes, maxOutputTokens:call.maxOutput };
  const { arms, budget } = pairReport({ pairFinal }, protocol);
  assert.deepEqual(budget, { count:1, spent:110, held:0, unknown:0 });
  assert.equal(arms.pairFinal.observed.cacheMissing, 1);
  assert.throws(() => pairReport({ ...pair(), pairFinal }, protocol), /incomplete first arm/);
});

test('分臂重放共享的额度，前臂实耗会阻断后臂预占，预占前拒绝不计费', () => {
  const data = { pairFinal:pair().pairFinal, pairSession:fixture('pairSession','prefixFinal') };
  const arm = data.pairSession;
  const [c] = arm.calls;
  c.bytes = 180000 - 54763 - 3512;
  assert.equal(pairReport(data, protocol).budget.held, c.bytes + 3512);
  c.bytes++;
  assert.throws(() => pairReport(data, protocol), /budget exhausted/);
  arm.stop = { caseId:'e01', attempt:c.attempt, reason:'BUDGET', phase:'ACTION', round:1,
    requestBytes:c.bytes, maxOutputTokens:c.maxOutput };
  arm.calls = [];
  arm.row.attempts = arm.row.rounds[0].attempts = 0;
  arm.row.answerSources = arm.row.rounds[0].ledger = [];
  const { arms, budget } = pairReport(data, protocol);
  assert.equal(arms.pairSession.sentRounds, 0);
  assert.equal(arms.pairSession.repairRoundPct, null);
  assert.deepEqual(budget, arms.pairFinal.budget);
  arm.stop.requestBytes--;
  assert.throws(() => pairReport(data, protocol));
});

test('单场达到 16 笔仍不能借另一臂剩余次数，未回传轮次时不推断修复率', () => {
  const data = pair(), arm = data.pairSession;
  delete arm.row;
  while (arm.calls.length < 16) arm.calls.push({ ...arm.calls[0], attempt:sha(String(arm.calls.length)) });
  const r = pairReport(data, protocol);
  assert.equal(r.budget.count, 28);
  assert.equal(r.arms.pairSession.repairRoundPct, null);
  arm.calls.push({ ...arm.calls[0], attempt:sha('17') });
  assert.throws(() => pairReport(data, protocol), /budget exhausted/);
});

test('已发送的拒绝与已发送的修复分别计数，未完成轮次也进分母', () => {
  const data = pair(), old = JSON.parse(readArchived('p0-prefix/session.json.gz'));
  data.pairSession = { ...old, plan:data.pairSession.plan, stop:{ ...old.stop, reason:'TLS_PREFLIGHT' } };
  const { matchedRounds, arms:{ pairSession:b } } = pairReport(data, protocol);
  assert.equal(matchedRounds, 4);
  assert.deepEqual([b.sentRounds,b.repairRounds,b.repairRoundPct,b.rejections], [5,2,40,3]);
  assert.equal(b.observed.tokens, 32801);
  assert.equal(b.matched.tokens, 30319);
  assert.equal(b.perFinished.uncached, null);
});

test('拒绝跨臂重复尝试、错题、错序、错误布局、篡改限额或指纹及缓存异常后继续发送', () => {
  for (const edit of [
    (b,a) => b.calls[0].attempt = a.calls[0].attempt,
    (b,a) => b.plan.started = a.plan.started,
    b => b.row.topic = 'VERSION',
    b => b.plan.source = sha('different source'),
    b => b.plan.protocol = sha('different protocol'),
    b => b.plan.limits.perArm++,
    b => b.row.rounds[0].ledger[0].layout = 'FINAL_PREFIX',
    b => b.calls[0].uncached++,
  ]) {
    const data = pair();
    edit(data.pairSession, data.pairFinal);
    assert.throws(() => pairReport(data, protocol));
  }
});
