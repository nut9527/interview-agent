import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInterviewRequest } from './interviewSettings.ts';
import { linkedRequirement, requirementHref, requirementReview } from './requirementFocus.ts';

const input = { resumeId: 7, jobSource: 'custom', job: { id: 'saved', title: '旧岗位', revision: 3 },
  customRole: ' Java 后端 ', customJd: ' 负责接口开发与事务处理。 ', mode: 'GENERAL', difficulty: 'ADVANCED', rounds: 6 };

test('custom JD sends only inline material, selected difficulty and the selected resume', () => {
  assert.deepEqual(buildInterviewRequest(input), { resumeId: 7, targetRole: 'Java 后端',
    jobDescription: '负责接口开发与事务处理。', mode: 'GENERAL', difficulty: 'ADVANCED', totalRounds: 6 });
});

test('switching back to a saved job excludes the retained custom draft', () => {
  assert.deepEqual(buildInterviewRequest({ ...input, jobSource: 'saved' }), { resumeId: 7, targetRole: '旧岗位',
    targetJobId: 'saved', targetJobRevision: 3, mode: 'GENERAL', difficulty: 'ADVANCED', totalRounds: 6 });
});

const savedJob = {
  ...input.job,
  requirements: [
    { id: 'r1', text: '缓存治理', sourceText: null },
    { id: 'r2', text: '订单幂等', sourceText: '负责订单去重及消息补偿' },
  ],
};
const focus = { jobId: 'saved', revision: 3, requirementId: 'r2' };

test('从岗位分析选择首问只传来源标识，不把 JD、简历或要求原文放进链接或请求', () => {
  const link = requirementHref(savedJob, savedJob.requirements[1], 7, 2);
  const query = new URL(link, 'http://localhost').searchParams;
  assert.equal(query.get('resumeId'), '7');
  assert.equal(query.get('resumeRevision'), '2');
  assert.deepEqual(linkedRequirement(query), focus);
  assert.doesNotMatch(decodeURIComponent(link), /订单|补偿/);
  assert.deepEqual(buildInterviewRequest({ ...input, job: savedJob, jobSource: 'saved', focus }), {
    resumeId: 7, targetRole: '旧岗位', targetJobId: 'saved', targetJobRevision: 3, targetRequirementId: 'r2',
    mode: 'GENERAL', difficulty: 'ADVANCED', totalRounds: 6,
  });
});

test('旧修订的相同要求编号、删改后的要求、其他模式都不能沿用首问', () => {
  const selected = { ...input, job: savedJob, jobSource: 'saved', focus };
  for (const changes of [
    { job: { ...savedJob, revision: 4 } }, { job: { ...savedJob, id: 'other' } },
    { job: { ...savedJob, requirements: [] } }, { jobSource: 'custom' },
    { trainingTopic: 'PROJECT' }, { mode: 'BACKEND_BASICS' },
    { focus: linkedRequirement(new URLSearchParams('targetJobId=saved&targetRequirementId=r2')) },
  ]) assert.throws(() => buildInterviewRequest({ ...selected, ...changes }), /首问重点/);
});

test('复盘只把明确提问的要求记作首问，关键词、其他轮次和截断内容不推断能力', () => {
  const session = {
    preparation: { targetJobSnapshot: savedJob, targetRequirementId: 'r2' },
    turns: [{ speaker: 'system', content: '开始' }, { speaker: 'interviewer', content: '你选的岗位要求是「订单幂等」。做过哪些工作？' },
      { speaker: 'user', content: '只学过缓存治理。' }],
    resumeSnapshot: '订单'.repeat(6000),
  };
  const review = requirementReview(session);
  assert.equal(review.job.revision, 3);
  assert.equal(review.focus.sourceText, '负责订单去重及消息补偿');
  assert.equal(review.question, session.turns[1].content);
  assert.deepEqual(review.other, [savedJob.requirements[0]]);
  assert.equal(review.possiblyTruncated, true);
  assert.equal(requirementReview({ ...session, turns: [{ speaker: 'user', content: '订单幂等' }] }).question, null);
  assert.equal(requirementReview({ ...session, preparation: null }), undefined);
});

test('blank and oversized custom material cannot start a session', () => {
  for (const fields of [{ customRole: ' ' }, { customJd: '\n' }, { customRole: 'x'.repeat(161) }, { customJd: 'x'.repeat(20001) }]) {
    assert.throws(() => buildInterviewRequest({ ...input, ...fields }));
  }
  assert.equal(buildInterviewRequest({ ...input, customJd: '原'.repeat(20000) }).jobDescription.length, 20000);
  assert.throws(() => buildInterviewRequest({ ...input, jobSource: 'saved', job: null }));
});

test('topic training works without materials and keeps difficulty and bounded rounds', () => {
  for (const trainingTopic of ['DATABASE', 'CONCURRENCY', 'PERFORMANCE', 'PROJECT']) {
    for (const rounds of [3, 4, 5, 6]) {
      const request = buildInterviewRequest({ ...input, resumeId: undefined, job: null, customRole: '', customJd: '', trainingTopic, rounds });
      assert.equal(request.trainingTopic, trainingTopic);
      assert.equal(request.totalRounds, rounds);
      assert.equal(request.difficulty, 'ADVANCED');
      assert.equal(request.mode, trainingTopic === 'PROJECT' ? 'PROJECT_DEEP_DIVE' : 'BACKEND_BASICS');
      assert.equal(request.targetJobId, undefined);
    }
  }
  for (const rounds of [2, 7, 4.5]) assert.throws(() => buildInterviewRequest({ ...input, trainingTopic: 'DATABASE', rounds }));
  assert.throws(() => buildInterviewRequest({ ...input, trainingTopic: 'DATABASE', customJd: '' }));
});
