import assert from 'node:assert/strict';
import test from 'node:test';
import { archive, reviewsFor } from '../../../p0-fidelity.mjs';
import { sessionAudit } from './p0-session-audit.mjs';

const result = sessionAudit();
const session = id => result.sessions.find(s => s.id === id);

test('独立双评按输出和轮次取并集，同轮的反馈与问句分开计', () => {
  assert.deepEqual(result.quality, {
    finished: 12, covered: 12, submitted: 72, questions: 60, faithful: 4, allClean: 2,
    firstHit: 9, second: 12, secondValue: 12, corrections: 6, changedValue: 6,
    feedback: 14, summary: 1, useful: 12, next: 8, stale: 0, repeat: 0,
    credit: ['a04','a05','a06','a10'],
  });
  assert.deepEqual(result.controls, ['a05','a06']);
  assert.deepEqual(result.categories, {
    unsupported: 7, overlooked: 5, negation: 2, presupposed: 8, contribution: 1,
  });
  assert.deepEqual(result.votes, { 1: 5, 2: 18 });
  const single = result.sessions.flatMap(s => s.issues.filter(i => i.votes === 1)
    .map(i => [s.id, i.round, i.field]));
  assert.deepEqual(single, [
    ['a01',2,'feedback'], ['a02',6,'feedback'], ['a09',6,'summary'],
    ['a12',2,'feedback'], ['a12',4,'next'],
  ]);
  assert.deepEqual(session('a11').issues.filter(i => i.round === 4).map(i => i.field), ['feedback','next']);
});

test('首轮事实类型、追问目标与实际问句分开查，后来的补充或更正不能倒推首问命中', () => {
  assert.deepEqual(result.firstMisses, ['a07','a08','a12']);
  assert.deepEqual(result.relationMismatch, ['a07']);
  assert.deepEqual(result.targetMismatch, ['a07']);
  assert.equal(session('a07').first.relation, 'ORDER');
  assert.equal(session('a07').second.relation, 'BOUNDARY');
  for (const id of ['a08','a12']) assert.deepEqual(session(id).first.reviewedGoals, ['OTHER','OTHER']);
  assert.equal(result.roundsWithFactQuote, 24);
  assert.deepEqual(result.sessions.filter(s => s.change === 'CORRECTION' && s.second.changedScope.length)
    .map(s => [s.id, s.second.changedScope]), [['a05',['condition']], ['a07',['relation','condition']]]);
  for (const s of result.sessions) {
    assert.deepEqual(s.quoteRounds, [1,2]);
    assert.equal(s.second.match, true);
    assert.equal(s.second.correctionMatch, s.change === 'CORRECTION' ? true : null);
    for (const i of s.issues) assert(i.checkedAnswers.every(r => r > 0 && r <= i.round));
  }
  assert.deepEqual(session('a09').issues.find(i => i.field === 'summary').checkedAnswers, [3,4,6]);
  assert.deepEqual(session('a12').issues.filter(i => i.field === 'feedback')
    .map(i => [i.samePremiseAsQuestionAt, i.round]), [[1,2],[4,5]]);
});

test('跨轮定位拒绝和额外请求，不为旧回执补写请求阶段或按修复结果判内容质量', () => {
  assert.deepEqual(result.attempts, {
    extraRequests: 10, roundsWithExtra: 8, sessionsWithExtra: 6, failedStrictWithoutExtra: 5,
    issueRounds: 22, issueRoundsWithExtra: 2,
    recordedRepairs: 6, sourceMarkers: 78, unknownPhase: 154,
    rejected: { FACT_SHAPE: 4, INVALID_JSON: 4, MISSING_FIELD: 1, QUESTION_PUNCTUATION: 1 },
  });
  assert.deepEqual(session('a01').rejected.map(e => [e.round,e.call]), [[1,1],[1,3],[3,8]]);
  assert.deepEqual(result.controls.map(id => session(id).extraRequests), [0,2]);
  assert.equal(result.total.tokens, 692337);
  assert.equal(result.total.hitRatePct, 59.6807);
  assert.deepEqual(result.perAllClean, { tokens: 346169, uncached: 131874 });
});

test('拒绝总数不变但错轮、原话表标记缺失或引文错位均停止核算', () => {
  for (const edit of [
    r => { r.rejections[2].call = 5; },
    r => { r.answerSources[2] = false; },
    r => { r.rounds[1].facts.quote = r.rounds[0].facts.quote; },
  ]) {
    const data = archive('A');
    edit(data.rows.find(r => r.id === 'a01' && r.batch.startsWith('faithnew')));
    assert.throws(() => sessionAudit(data), assert.AssertionError);
  }
});

test('同一张卡的问题移到其他轮即使总数相同也不能套用原分类', () => {
  const reviews = reviewsFor('A');
  const card = session('a01').card;
  const label = reviews.flat().find(l => l.card === card && l.feedback.includes(2));
  label.feedback = [1,3];
  assert.throws(() => sessionAudit(archive('A'), reviews), /a01\.1 feedback/);
});

test('结果只包含指向归档的标识、分类和计数，无原问答、评审原文和请求摘要', () => {
  const output = JSON.stringify(result);
  for (const row of archive('A').rows) {
    for (const step of row.rounds) {
      for (const text of [step.question,step.answer,step.feedback,step.next,step.summary].filter(Boolean)) {
        assert(!output.includes(JSON.stringify(text)));
      }
    }
    for (const call of row.calls) assert(!output.includes(call.request));
  }
  for (const label of reviewsFor('A').flat()) assert(!output.includes(JSON.stringify(label.note)));
});

