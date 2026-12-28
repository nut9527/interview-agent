import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRejection } from '../../../behavior-diagnostics.mjs';
import { rejectionTrace, replay } from './behavior-replay.mjs';

const { behaviorStudy: behavior, qualityStudyIndependent: independent } = replay();
const { stops } = behavior.dialogues;

test('新日志只保留服务端枚举，旧日志不补原因，行动和最终校验均可定位', () => {
  const line = 'run.validation_rejected runId=local attemptId=abc-123 epoch=1 phase=VALIDATE ' +
    'code=MODEL_OUTPUT_INVALID reason=SEMANTIC_MISMATCH fieldPath=nextQuestion repaired=true';
  const old = parseRejection(line);
  assert.equal(old.kind, 'validation');
  assert.match(old.attemptId, /^[0-9a-f]{64}$/);
  assert.equal(old.repaired, true);
  assert(!('detail' in old));
  assert.equal(parseRejection('other event detail=BOUNDARY_FIELDS'), null);
  for (const untrusted of ['UNTRUSTED', 'BOUNDARY_FIELDS-extra', '私人内容', 'QUESTION_PUNCTUATION=more']) {
    assert.deepEqual(parseRejection(line + ' detail=' + untrusted), old);
  }
  const question = parseRejection(line + ' detail=QUESTION_PUNCTUATION');
  assert.deepEqual(question, { ...old, detail: 'QUESTION_PUNCTUATION' });
  const action = parseRejection('run.action_rejected runId=local attemptId=def-123 epoch=1 phase=ACTION_VALIDATE ' +
    'code=MODEL_ACTION_INVALID reason=SEMANTIC_MISMATCH fieldPath=checks repaired=false detail=DUPLICATE_DIMENSION');
  assert.equal(action.kind, 'action');
  assert.equal(action.repaired, false);
  const run = { label: 'demo', ordinal: 1, attempts: [{ id: action.attemptId, phase: 'ACTION' }] };
  const events = new Map([[action.attemptId, { ...action, label: 'demo', ordinal: 1, attempt: 1 }]]);
  assert.equal(rejectionTrace(run, events)[0].rejection.detail, 'DUPLICATE_DIMENSION');
});

test('正式多轮按整场计数，开场重试恢复不计为中断，后续轮次不补造', () => {
  const { planned, completed, recoveredOpenings, reviewed, repeated } = behavior.dialogues;
  assert.deepEqual([planned, completed, stops.length], [20, 14, 6]);
  assert.deepEqual(recoveredOpenings, ['catalog-miss-seed']);
  assert.deepEqual([reviewed, repeated.length], [87, 4]);
  assert.deepEqual(stops.map(r => [r.label, r.round, r.batchRequestsLeftAtReceipt]), [
    ['m3-main-3', 3, 178], ['m4-main-2', 2, 198], ['m7-main-4', 4, 168],
    ['m8-main-6', 6, 151], ['m10-main-2', 2, 210], ['m17-main-6', 6, 116],
  ]);
  assert(stops.every(r => r.runBudgetLeft === null && r.batchRequestLimit === 270));
});

test('两次 ACTION 输出无法证明修复次数或具体拒绝字段', () => {
  const failed = stops.filter(r => r.error === 'MODEL_ACTION_INVALID');
  assert.deepEqual(failed.map(r => r.family), ['timeline-page', 'roster-import', 'sensor-delay']);
  for (const row of failed) {
    assert.deepEqual([row.stage, row.actionRepairs, row.finalRepairs], ['ACTION', null, 0]);
    assert.deepEqual(row.trace.map(t => [t.outputPhase, t.rejection]), [['ACTION', null], ['ACTION', null]]);
  }
});

test('按尝试关联拒绝，保留同一问句字段再拒与修复后字段变化', () => {
  const failed = stops.filter(r => r.error === 'MODEL_OUTPUT_INVALID');
  assert.deepEqual(failed.map(r => r.family), ['mq-bytes', 'job-watch', 'team-visibility']);
  const reasons = row => row.trace.filter(t => t.rejection)
    .map(({ rejection: e }) => [e.reason, e.field, e.repaired]);
  assert(failed.every(row => row.stage === 'VALIDATE' && row.finalRepairs === 1));
  for (const row of failed.slice(0, 2)) assert.deepEqual(reasons(row), [
    ['SEMANTIC_MISMATCH', 'nextQuestion', false], ['SEMANTIC_MISMATCH', 'nextQuestion', true],
  ]);
  assert.equal(failed[2].trace[1].outputPhase, null);
  assert.deepEqual(reasons(failed[2]), [
    ['INVALID_VALUE', 'version', false], ['SEMANTIC_MISMATCH', 'assessment', true],
  ]);
  const run = { label: 'q', ordinal: 1, attempts: [{ id: 'a' }] };
  const mismatched = new Map([['a', { label: 'q', ordinal: 1, attempt: 2 }]]);
  assert.throws(() => rejectionTrace(run, mismatched), /different attempt/);
});

test('默认报告只给统计与定位信息，显式选择才重建该轮合成输入', () => {
  assert.doesNotMatch(JSON.stringify([behavior, independent]),
    /"(answer|question|next|syntheticInput|claims|material|resume|attemptId|note)":/);
  const { syntheticInput } = replay('m4-main-2');
  assert.match(syntheticInput.previousQuestion, /运行满三十秒/);
  assert.match(syntheticInput.reconstructedAnswer, /入队的时刻/);
  assert.throws(() => replay('catalog-miss-seed'), /stopped synthetic dialogue/);
});

test('行为实验区分六类首答、连续未知、三次重复采样和证据适用性', () => {
  const { first, required, sufficient, secondUnknown, threeAttempts } = behavior;
  assert.deepEqual([first.committed, first.allPass, first.regressed.length], [120, 106, 7]);
  assert.equal(Object.keys(first.byKind).length, 6);
  assert.deepEqual(first.byKind.shallow, { n: 20, allPass: 16 });
  assert.deepEqual([required.n, required.retrieved, required.noExecutedSearch.length], [36, 29, 7]);
  assert.deepEqual([sufficient.n, sufficient.extraCalls.length], [29, 5]);
  assert.deepEqual([secondUnknown.n, secondUnknown.advanced, secondUnknown.questionPass], [20, 20, 12]);
  assert.deepEqual([threeAttempts.n, threeAttempts.allPassed], [20, 12]);
  assert.deepEqual(threeAttempts.failures['metrics-sample-wrong'], ['technical', 'technical', 'technical']);
  assert.equal(behavior.matchedScopeButWrongRelation.length, 5);
  assert(behavior.matchedScopeButWrongRelation.some(r =>
    r.label === 'blob-resume-shallow' && r.saved === 'DISPUTED' && r.expected === 'INSUFFICIENT'));
});

test('QUALITY 独立集单列，漏查与错节存在交集，不重复计入失败数', () => {
  const { first, required, wrongSection } = independent;
  assert.deepEqual([first.n, first.committed, first.allPass, first.failed.length], [60, 59, 49, 11]);
  assert.deepEqual([required.n, required.retrieved, required.missedWrong.length], [18, 9, 5]);
  assert.deepEqual(required.searchedWithoutTarget, []);
  assert.deepEqual(wrongSection, ['asset-tags-wrong', 'grader-pick-wrong']);
  assert(wrongSection.every(id => required.missedWrong.includes(id) && first.failed.includes(id)));
  assert(!('threeAttempts' in independent));
});
