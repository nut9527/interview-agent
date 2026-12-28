import assert from 'node:assert/strict';
import { replayRequestGate } from '../../../generate-branch-replay.mjs';
import { model, reserve, settle, sha } from './p0-design.mjs';
import { pairRequestMinimum } from './p0-prefix.mjs';

export const sessionLimits = Object.freeze({ cap:50000, limit:14 });
export const sessionBatch = Object.freeze({
  study:'A', arm:'tuned', variant:'SESSION_PREFIX', cases:Object.freeze(['e01']),
});
export const pairLimits = Object.freeze({ cap:180000, limit:32, perArm:16 });
export const pairBatches = Object.freeze({
  pairFinal:Object.freeze({ ...sessionBatch, variant:'FINAL_PREFIX' }),
  pairSession:sessionBatch,
});
export const retryLimits = Object.freeze({ cap:180000, limit:32, perArm:13 });
export const retryBatches = Object.freeze({
  pairFinalRetry:pairBatches.pairFinal,
  pairSessionRetry:pairBatches.pairSession,
});
export const retryOpening = Object.freeze({ count:6, spent:23471, held:0 });
export const v3Limits = Object.freeze({ cap:190000, limit:32, perArm:16 });
export const v3Batches = Object.freeze({
  v3Final:pairBatches.pairFinal,
  v3Session:Object.freeze({ ...sessionBatch, variant:'SESSION_PREFIX_V3' }),
});
export const fixLimits = Object.freeze({ cap:110000, limit:16, perArm:16 });
export const groundedLimits = Object.freeze({ cap:90000, limit:16, perArm:16 });
assert(fixLimits.cap + groundedLimits.cap <= 200000);

// 由串行驱动核对首臂六轮提交和全部回执。交接只允许已结算的累计值，不接受未决预占。
function openingBudget(pair, single) {
  const budget = { count:0, spent:0, held:0 };
  if (single !== undefined) {
    assert(single === 'v3Fix' || single === 'v3Grounded');
    assert.equal(pair, undefined, 'Independent single session does not accept a handoff');
    return { budget, limits:single === 'v3Fix' ? fixLimits : groundedLimits };
  }
  if (pair === undefined) return { budget, limits:sessionLimits };
  assert(pair && typeof pair.name === 'string');
  const { name, spent, count, held = 0 } = pair;
  assert.equal(held, 0);
  assert(Number.isSafeInteger(count) && Number.isSafeInteger(spent));
  if (Object.hasOwn(retryBatches, name)) {
    // 补跑沿用前六笔已结算用量，两场分别最多 13 笔，不能从零开始。
    assert.equal(pair.held, 0);
    if (name === 'pairFinalRetry') assert.deepEqual({ count, spent, held }, retryOpening);
    else {
      const completed = count - retryOpening.count;
      assert(completed >= 12 && completed <= retryLimits.perArm);
      assert(spent >= retryOpening.spent + completed && spent <= retryLimits.cap);
    }
    return { budget:{ count, spent, held }, limits:retryLimits };
  }
  const v3 = Object.hasOwn(v3Batches, name);
  assert(v3 || Object.hasOwn(pairBatches, name));
  if (v3) assert.equal(pair.held, 0);
  const limits = v3 ? v3Limits : pairLimits;
  if (name === (v3 ? 'v3Final' : 'pairFinal')) assert(count === 0 && spent === 0);
  else assert(count >= 12 && count <= limits.perArm && spent >= count && spent <= limits.cap);
  return { budget:{ count, spent, held }, limits };
}

// 预检不发送 HTTP，只有预占落盘后才能把同一个已认证的连接交给 send。
export function sessionGate({ append, preflight, pair, single }) {
  const { budget, limits } = openingBudget(pair, single);
  const perArm = limits.perArm ?? limits.limit;
  const startCount = budget.count;
  let pending, stop, halted = false;
  function block(planned, reason) {
    stop = { ...planned, reason };
    throw new Error('Session trial stopped: ' + reason);
  }
  const gate = replayRequestGate(model, async ({ kind, attemptId, ...info }) => {
    const attempt = sha(attemptId), caseId = sessionBatch.cases[0];
    if (kind === 'RESERVED') {
      const { requestBytes, maxOutputTokens } = info;
      const planned = { caseId, attempt, requestBytes, maxOutputTokens };
      assert.equal(maxOutputTokens, 3000);
      assert(!pending && !budget.held);
      let hold;
      try { hold = reserve(budget, requestBytes, maxOutputTokens, limits); }
      catch (error) {
        if (error.message === 'P0 study budget exhausted') block(planned, 'BUDGET');
        throw error;
      }
      try { await preflight(); }
      catch { block(planned, 'TLS_PREFLIGHT'); }
      pending = planned;
      budget.held = hold;
      budget.count++;
      await append({ kind, caseId, attempt, ...info });
      return;
    }
    assert.equal(pending.attempt, attempt);
    if (kind === 'UNKNOWN') {
      await append({ kind, caseId, attempt, ...info });
      block(pending, 'UNKNOWN');
    }
    assert.equal(kind, 'REPORTED');
    let total;
    try {
      total = settle({ input:info.prompt_tokens, output:info.completion_tokens, total:info.total_tokens,
        bytes:pending.requestBytes, maxOutput:pending.maxOutputTokens });
    } catch {
      await append({ kind:'UNKNOWN', caseId, attempt, httpStatus:info.httpStatus, reason:'INVALID_USAGE' });
      block(pending, 'UNKNOWN');
    }
    budget.spent += total;
    budget.held = 0;
    await append({ kind, caseId, attempt, ...info });
    const { prompt_cache_hit_tokens:hit, prompt_cache_miss_tokens:miss } = info;
    if (![hit, miss].every(n => Number.isSafeInteger(n) && n >= 0) || hit + miss !== info.prompt_tokens) {
      block(pending, 'CACHE_INVALID');
    }
    pending = undefined;
  }, null, perArm);
  return {
    get budget() { return { ...budget }; },
    get stop() { return stop; },
    async exchange(id, body, send) {
      assert(!halted);
      try {
        // 两臂共享总额度，首臂没用完的请求名额不能转给次臂。
        const left = Math.min(limits.limit - budget.count, perArm - (budget.count - startCount));
        if (left <= 0 || (limits.perArm && left < pairRequestMinimum(JSON.parse(body)))) {
          block({ caseId:sessionBatch.cases[0], attempt:sha(id),
            requestBytes:body.length, maxOutputTokens:JSON.parse(body).max_tokens }, left <= 0 ? 'BUDGET' : 'ROUND_BUDGET');
        }
        return await gate.exchange(id, body, send);
      } catch (error) {
        halted = true;
        throw error;
      }
    },
  };
}

// 原 progress 始终保留 Java 的本地尝试。只有已预占的请求进入 rows 和前缀比较。
export function sessionStop(row, calls, stop) {
  const ledger = row.rounds.flatMap(step => step.ledger);
  assert.equal(row.id, stop.caseId);
  assert.equal(row.attempts, ledger.length);
  assert.deepEqual(ledger.slice(0, calls.length).map(e => e.attempt), calls.map(e => e.attempt));
  const before = ['BUDGET','ROUND_BUDGET','TLS_PREFLIGHT'].includes(stop.reason);
  const entry = ledger[before ? calls.length : calls.length - 1];
  assert.equal(entry.attempt, stop.attempt);
  let remaining = calls.length;
  for (const step of row.rounds) {
    assert.equal(step.attempts, step.ledger.length);
    if (step.attempts > remaining) {
      assert.notEqual(step.status, 'SUCCEEDED');
      step.ledger.splice(remaining);
      step.attempts = remaining;
    }
    remaining -= step.attempts;
  }
  row.attempts = calls.length;
  return { ...stop, round:entry.roundNumber, phase:entry.phase };
}
