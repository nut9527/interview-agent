import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readArchived } from '../../../evidence-archive.mjs';
import { sha } from './p0-design.mjs';
import { archived, audit, report } from '../../../p0-prefix-study.mjs';

const fixture = name => readFileSync(new URL('../../../../docs/evidence/p0-prefix/' + name, import.meta.url), 'utf8');
const later = plan => new Date(Date.parse(plan.started) + 1000).toISOString();

// 只在内存中追加故障，覆盖第二次未知可能发生在不同批次的分支。
function interrupted() {
  const data = JSON.parse(readArchived('p0-prefix/runs.json.gz'));
  const { plans, rows } = data;
  const retry = structuredClone(rows[1]);
  retry.batch = 'prefixFinalRecovery';
  retry.calls[0].attempt = retry.rounds[0].ledger[0].attempt = sha('retry');
  rows.push(retry);
  plans.prefixFinalRecovery = { ...plans.prefixFinal, started:later(plans.prefixFinal),
    recovery:sha(fixture('recovery.md').replaceAll('\r\n', '\n')) };
  return data;
}

test('仅原授权的中断可以跨越，再次中断计入总预占且保留两次候选', () => {
  const data = interrupted();
  const result = report(data, JSON.parse(fixture('reviews.json')));
  assert.deepEqual(result.budget, { count:15, spent:58850, unknown:2, held:30572 });
  assert.equal(result.prefixFinalAll.cache.sessions, 2);
  assert.equal(result.prefixFinalAll.cache.total.usageMissing, 2);
  assert.equal(result.prefixFinalAll.cache.perFinished.tokens, null);
  for (const edit of [
    d => delete d.plans.prefixFinalRecovery.recovery,
    d => d.rows[1].calls[0].attempt = d.rows[1].rounds[0].ledger[0].attempt = sha('substitute'),
    d => d.rows[1].calls[0].transportCode = 'OTHER',
  ]) {
    const changed = structuredClone(data);
    edit(changed);
    assert.throws(() => audit(changed));
  }
});

test('B 批次仅首题出站时可审计，禁止二次未知后继续发起请求', () => {
  const data = interrupted();
  const { plans, rows } = data;
  const plan = plans.prefixFinalRecovery;
  plans.prefixHint = { ...plan, study:'B', arm:'paired', variant:'HINT', run:['f02','f05'], started:later(plan) };
  const candidate = rows[2];
  const attempt = sha('B');
  rows.push({ batch:'prefixHint', id:'f02', history:'合成历史', status:'FAILED', error:'UNFINISHED',
    targetPair:true, lookupHint:true, stale:false, asked:false, askedProgress:false,
    received:0, retrieved:0, committedReferences:0, attempts:1, answerSources:[false], rejections:[],
    ledger:[{ ...candidate.rounds[0].ledger[0], layout:'LEGACY', attempt }],
    calls:[{ ...candidate.calls[0], attempt }] });
  assert.throws(() => audit(data), /Request after unknown usage/);
  const call = candidate.calls[0];
  delete call.unknown;
  delete call.transportCode;
  Object.assign(call, { input:10, output:2, total:12, cached:8, uncached:2 });
  assert.deepEqual(audit(data), { count:16, spent:58862, unknown:2, held:30572 });
});

test('增量合并不覆盖首次失败，B 首笔中断不算模型主动放弃取证', () => {
  const { data, reviews } = archived(false, 'recovery');
  const result = report(data, reviews);
  assert.deepEqual(result.budget, { count:33, spent:140009, unknown:2, held:29801 });
  assert.equal(result.prefixFinalAll.cache.sessions, 2);
  assert.equal(result.prefixFinalAll.cache.finished, 1);
  assert.equal(result.prefixFinalAll.cache.perFinished.tokens, null);
  assert.equal(result.prefixFinalRecovery.cache.total.tokens, 54763);
  assert.equal(result.prefixFinalRecovery.cache.bands['4-6'].uncached, 10761);
  assert.equal(result.prefixHint.quality.receipts, 1);
  assert.equal(result.prefixHint.quality.riskQuestion, 1);
  assert.equal(result.prefixHint.quality.targeted, 1);
  assert.equal(result.prefixHint.cache.byPhase.FINAL_REPAIR.requests, 1);
  assert.equal(result.prefixNoHint.cache.sessions, 1);
  assert.equal(result.prefixNoHint.quality.submitted, 0);
  assert.equal(result.prefixNoHint.quality.missing, 0);
  assert.equal(result.prefixNoHint.quality.undecided, 1);
  assert.equal(result.prefixNoHint.quality.riskQuestion, 0);
  assert.equal(result.prefixNoHint.cache.total.usageMissing, 1);
  const last = data.rows.at(-1);
  assert.equal(last.status, 'ACCEPTED');
  last.next = '不能补写未提交的问题';
  assert.throws(() => audit(data));
  last.next = '';
  delete last.calls[0].unknown;
  assert.throws(() => audit(data));
});

function noHintRetry() {
  const original = archived(false, 'recovery');
  const { plans, rows } = original.data;
  const retry = structuredClone(rows.at(-1));
  retry.batch = 'prefixNoHintRecovery';
  retry.calls[0].attempt = retry.ledger[0].attempt = sha('no-hint-retry');
  rows.push(retry);
  plans.prefixNoHintRecovery = { ...plans.prefixNoHint, started:later(plans.prefixNoHint),
    noHintRecovery:sha(fixture('no-hint-recovery.md').replaceAll('\r\n', '\n')) };
  return original;
}

test('无提示补跑的三笔回执均确认，未出站的反例 FINAL 不进入账本', () => {
  const { data, reviews } = archived();
  const { budget, prefixNoHintRecovery:retry, stop } = report(data, reviews);
  assert.deepEqual(budget, { count:36, spent:150241, held:29801, unknown:2 });
  assert.equal(retry.cache.total.requests, 3);
  assert.equal(retry.cache.total.reported, 3);
  assert.equal(retry.cache.total.tokens, 10232);
  assert.equal(retry.quality.submitted, 1);
  assert.equal(retry.quality.effectivePositive, 1);
  assert.equal(retry.quality.missing, 1);
  assert.equal(retry.quality.riskQuestion, 0);
  assert.deepEqual([stop.caseId, stop.phase, stop.reason], ['f05','FINAL','BUDGET']);
  assert.equal(stop.requestBytes + 512 + stop.maxOutputTokens, 21100);
  assert.equal(data.rows.at(-1).attempts, 1);
  assert.throws(() => audit({ ...data, stop:undefined }));
});

test('无提示补跑仅跨越原第 14、33 笔，第三笔未知停发并全额预占', () => {
  const { data, reviews } = noHintRetry();
  const result = report(data, reviews);
  assert.deepEqual(result.budget, { count:34, spent:140009, unknown:3, held:44316 });
  assert.equal(result.prefixNoHint.quality.undecided, 1);
  assert.equal(result.prefixNoHintRecovery.quality.undecided, 1);
  for (const edit of [
    d => delete d.plans.prefixNoHintRecovery.noHintRecovery,
    d => d.rows.at(-2).calls[0].attempt = d.rows.at(-2).ledger[0].attempt = sha('another'),
    d => d.rows.at(-2).calls[0].unknown = 'OTHER',
    d => d.rows.push({ ...d.rows.at(-3), batch:'prefixNoHintRecovery' }),
  ]) {
    const changed = structuredClone(data);
    edit(changed);
    assert.throws(() => audit(changed));
  }
});

test('预算不足和 TLS 预检停发都不能产生额外用量，预占边界按两笔未决计算', () => {
  const { data, reviews } = noHintRetry();
  const row = data.rows.at(-1);
  const call = row.calls[0];
  delete call.unknown;
  Object.assign(call, { input:2750, output:150, total:2900, cached:2560, uncached:190 });
  const budget = { count:34, spent:142909, unknown:2, held:29801 };
  const stop = { caseId:row.id, attempt:sha('not-sent'), phase:'FINAL',
    requestBytes:23779, maxOutputTokens:3000, reason:'BUDGET' };
  data.stop = stop;
  const result = report(data, reviews);
  assert.deepEqual(result.budget, budget);
  assert.equal(result.prefixNoHintRecovery.cache.total.requests, 1);
  assert.equal(result.prefixNoHintRecovery.cache.finished, 0);
  for (const change of [undefined, { requestBytes:23778 }, { reason:'TLS_PREFLIGHT' },
    { attempt:call.attempt }, { phase:'FINAL_REPAIR' }, { caseId:'f05' }, { requestBytes:190000 }]) {
    assert.throws(() => audit({ ...data, stop:change && { ...stop, ...change } }));
  }
  assert.deepEqual(audit({ ...data, stop:{ ...stop, requestBytes:23778, reason:'TLS_PREFLIGHT' } }), budget);
});

test('反例拦在首次 ACTION 不算尝试，拦在 FINAL 计一次未完成，复用相同卡片盲评', () => {
  const { data, reviews } = noHintRetry();
  const { rows } = data;
  // 内存样本复用原正例的提交内容及 FINAL。只模拟出站顺序与中断位置。
  const positive = rows.at(-1);
  const prior = rows.find(r => r.batch === 'prefixHint' && r.targetPair);
  const final = sha('positive-final');
  Object.assign(positive, { status:'SUCCEEDED', attempts:2, action:prior.action, feedback:prior.feedback, next:prior.next });
  delete positive.calls[0].unknown;
  Object.assign(positive.calls[0], { input:2750, output:150, total:2900, cached:2560, uncached:190 });
  positive.ledger.push({ ...prior.ledger.at(-1), ordinal:2, attempt:final });
  positive.calls.push({ ...prior.calls.at(-1), attempt:final });
  positive.answerSources.push(true);

  const negative = structuredClone(rows.find(r => r.batch === 'prefixHint' && !r.targetPair));
  const action = sha('negative-action');
  const stop = { caseId:negative.id, attempt:action, phase:'ACTION', reason:'TLS_PREFLIGHT',
    requestBytes:negative.calls[0].bytes, maxOutputTokens:3000 };
  const before = report({ ...data, stop }, reviews);
  assert.equal(before.budget.count, 35);
  assert.equal(before.prefixNoHintRecovery.cache.sessions, 1);
  assert.equal(before.prefixNoHintRecovery.quality.submitted, 1);
  assert.equal(before.agreement.B.cards, 2);
  assert.equal(before.prefixNoHintRecovery.quality.riskQuestion, 1);
  assert.equal(before.prefixNoHintRecovery.quality.targeted, 0);
  for (const change of [{ direction:'ORDER' }, { effective:false }]) {
    const labels = structuredClone(reviews);
    Object.assign(labels.B[0].find(r => r.direction === 'LOSS'), change);
    assert.equal(report({ ...data, stop }, labels).prefixNoHintRecovery.quality.riskQuestion, 0);
  }

  const next = { ...stop, attempt:sha('negative-final'), phase:'FINAL', reason:'BUDGET', requestBytes:negative.calls[1].bytes };
  Object.assign(negative, { batch:positive.batch, status:'ACCEPTED', attempts:1, action:'', feedback:'', next:'',
    repairs:0, rejections:[], ledger:[{ ...negative.ledger[0], attempt:action }],
    calls:[{ ...negative.calls[0], attempt:action }], answerSources:[false] });
  rows.push(negative);
  const after = report({ ...data, stop:next }, reviews);
  assert.equal(after.budget.count, 36);
  assert.equal(after.budget.held, 29801);
  assert.equal(after.prefixNoHintRecovery.cache.sessions, 2);
  assert.equal(after.prefixNoHintRecovery.quality.submitted, 1);
  assert.equal(after.prefixNoHintRecovery.cache.total.requests, 3);
});
