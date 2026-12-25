import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makePlan, prepareReview, summarizeReview } from './agent-quality-review.mjs';
import { blindPanel, checkedQuestionPlan, checkPairs, diagnostics, projectEvidence, report, technicalEvidence } from './summarize-agent-pairs.mjs';
import { projectFixtureSha256, projectPlan } from './project-followup-plan.mjs';

const raw = JSON.parse(readFileSync(new URL('../backend/src/test/resources/agent-evaluation.json', import.meta.url)));
const plan = makePlan(raw);
function batch() {
  const cases = plan.cases.filter(c => ['redis-order', 'adequate-owner'].includes(c.id));
  const freeze = { routes: ['FIXED', 'TOOL'], model: 'test', loopPolicy: 'A1', decisionProtocol: 'phased-v2',
    agentVersion: 'interview-agent-v6', excerpts: 'included', materialAnalysis: false, orderGoals: false };
  const manifest = { version: 'v6-agent-pairs-v1', partition: 'development', cases, rubric: plan.rubric,
    maxRequests: 16, expectedRuns: 4, freeze };
  const config = { loopPolicy: 'A1', decisionProtocol: 'phased-v2', model: { model: 'test', thinking: 'disabled' },
    claimBinding: { version: 'evidence-claims-v2' }, budgetProfile: { execution: { maxModelAttempts: 6 }, finalRequests: 2 } };
  const usage = [{ kind: 'LIMITS', model: 'test', requests: 16 }];
  const rows = cases.flatMap((c, index) => (index ? ['TOOL', 'FIXED'] : freeze.routes).map(route => {
    const id = c.id + route;
    usage.push({ kind: 'RESERVED', attemptId: id },
      { kind: 'REPORTED', attemptId: id, prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 });
    return { caseId: c.id, fixture: raw.find(r => r.id === c.id), partition: c.partition, family: c.family,
      sourceHash: c.sourceSha256, route, runId: id, config, agentVersion: freeze.agentVersion,
      snapshotHash: 'a'.repeat(64), planHash: 'b'.repeat(64), status: 'SUCCEEDED', elapsedMs: index ? 40 : 20,
      boundClaims: route === 'TOOL', attempts: 1, attemptLedger: [{ attempt_id: id }],
      receipts: [], toolExecutions: 0, attemptResponses: [{ toolCallCount: 0 }], modelToolRequests: [],
      validationFailures: [], evaluation: { decision: { gap: '需要验证' } }, nextQuestion: '依据是什么？' };
  }));
  return { manifest, usage, rows, audit: { totalAttempts: rows.length } };
}

test('failed runs keep their charges and latency, unattempted runs do not fabricate costs', () => {
  const b = batch();
  Object.assign(b.rows[0], { status: 'FAILED', evaluation: null, nextQuestion: null, error: 'MODEL_OUTPUT_INVALID' });
  const result = report(b);
  assert.equal(result.committedPairs, 1);
  assert.equal(result.groups.FIXED.tokensPerCommit, 20);
  assert.deepEqual([result.groups.FIXED.p50Ms, result.groups.FIXED.p95Ms], [20, 40]);
  b.rows.pop();
  b.audit.totalAttempts--;
  b.usage.splice(-2);
  const partial = report(b).groups.FIXED;
  assert.deepEqual([partial.failed, partial.missing, partial.reportedTokens, partial.tokensPerCommit], [1, 1, 10, null]);
});

test('unresolved reservations leave per-commit cost unknown', () => {
  const b = batch();
  b.usage.pop();
  const { groups } = report(b);
  assert.equal(groups.FIXED.unknownUsage, 1);
  assert.equal(groups.FIXED.tokensPerCommit, null);
  assert.equal(groups.TOOL.tokensPerCommit, 10);
});

test('rejects drift, duplicate attempts, forged sources and changes to run order', () => {
  for (const change of [b => { b.rows[0].agentVersion = 'v3'; }, b => { b.rows[0].snapshotHash = 'c'.repeat(64); },
    b => { b.rows[1].attemptLedger = b.rows[0].attemptLedger; }, b => b.rows.reverse(),
    b => { b.rows[0].config = { ...b.rows[0].config, templateSha256: 'unexpected' }; },
    b => { b.rows[0].receipts = [{ tool_name: 'search_knowledge', result_json:
      JSON.stringify({ references: [{ sha256: b.rows[0].sourceHash, excerpts: [{ content: '伪造' }] }] }) }]; }]) {
    const b = batch();
    change(b);
    assert.throws(() => checkPairs(b));
  }
});

test('blind ratings are paired by authenticated ID and leave the human review untouched', () => {
  const b = batch();
  Object.assign(b.rows[0], { status: 'FAILED', evaluation: null, nextQuestion: null, error: 'MODEL_OUTPUT_INVALID' });
  const { key, review } = prepareReview(b.manifest, b.rows);
  const sheet = (reviewer, score) => ({ method: 'AI_BLIND', reviewer,
    rows: key.map(({ blindId, route }) => ({ blindId, followUpRelevance: route === 'FIXED' ? 5 : score,
      evidenceSupport: 4, specificity: 3, repeatedQuestion: false, unsupportedCorrection: false, notes: '缺口明确' })) });
  const a = sheet('A', 2), c = sheet('B', 3);
  c.rows.reverse();
  const panel = blindPanel(b, key, review, a, c);
  assert.deepEqual([panel.cards, panel.paired, panel.agreement.followUpRelevance], [3, 1, 1]);
  assert.equal(panel.deltaToolMinusFixed.followUpRelevance, -2.5);
  assert.equal(summarizeReview(b.manifest, b.rows, key, review).humanReviewedRuns, 0);
  assert.throws(() => blindPanel(b, key, review, a, a));
  c.rows.pop();
  assert.throws(() => blindPanel(b, key, review, a, c));
});

test('AI diagnostics never count as human ratings and require matched, complete pairs', () => {
  const b = batch();
  const { key, review } = prepareReview(b.manifest, b.rows);
  const ratings = { method: 'AI_BLIND_DIAGNOSTIC', reviewer: 'Codex',
    rows: key.slice(0, 3).map(({ blindId, route }) => ({ blindId, followUpRelevance: route === 'TOOL' ? 2 : 5,
      specificity: 4, evidenceSupport: 4, repeatedQuestion: false, unsupportedCorrection: false, notes: '缺口明确' })) };
  const d = diagnostics(b, key, review, ratings);
  assert.equal(d.paired, 1);
  assert.equal(d.deltaToolMinusFixed.followUpRelevance, -3);
  assert.equal(d.excluded[0].reason, 'UNSCORED');
  assert.equal(summarizeReview(b.manifest, b.rows, key, review).humanReviewedRuns, 0);
  assert(!JSON.stringify(d).includes(key[0].blindId));
  ratings.rows[0].specificity = 6;
  assert.throws(() => diagnostics(b, key, review, ratings));
  ratings.rows[0].specificity = 4;
  review.rows[0].nextQuestion = '修改';
  assert.throws(() => diagnostics(b, key, review, ratings));
});

function projectBatch(after = false, version = 'project-followup-v1') {
  const fixtures = JSON.parse(readFileSync(new URL(`../backend/src/test/resources/${version}.json`, import.meta.url)));
  const base = batch(), signature = (after ? 'c' : 'd').repeat(64);
  const freeze = { ...base.manifest.freeze, commit: 'a'.repeat(40), sourceTreeSha256: signature,
    routes: after ? ['FIXED', 'TOOL'] : ['TOOL'], execution: after ? 'alternate-first-per-case' : 'tool-only',
    thinking: 'disabled', opening: 'fixed', rounds: 6, shadowReview: false, projectDeepDive: false, claimBinding: 'TOOL only' };
  const manifest = { ...projectPlan(after ? '01234567-89ab-4def-8123-456789abcdef' : undefined, version),
    partition: 'validation', freeze, expectedRuns: after ? 16 : 8, maxRequests: after ? 64 : 48 };
  const config = base.rows[0].config;
  config.executionProfile = { endpointSha256: signature };
  config.claimBinding.templateSha256 = signature;
  config.fixedReviewSha256 = 'f'.repeat(64);
  const usage = [{ ...base.usage[0], requests: manifest.maxRequests }];
  const rows = manifest.cases.flatMap((c, i) => (i % 2 ? [...freeze.routes].reverse() : freeze.routes).map(route => {
    const runId = [after ? 'new' : 'old', c.id, route].join('-');
    usage.push(...base.usage.slice(1, 3).map(u => ({ ...u, attemptId: runId })));
    return { ...base.rows.find(r => r.route === route), runId, caseId: c.id, family: c.family, partition: c.partition,
      fixture: fixtures[i], sourceHash: c.sourceSha256, snapshotHash: signature, attemptLedger: [{ attempt_id: runId }],
      nextQuestion: (after ? route === 'TOOL' ? '如何验证' : '如何说明' : '如何判断') + '第' + i + '项？',
      lastPublicCandidate: '未提交的内容', checks: [], checkedRules: [] };
  }));
  return { manifest, usage, rows, audit: { totalAttempts: rows.length }, hashes: { 'runs.jsonl': signature } };
}

test('project evidence keeps failed attempts and only exposes committed questions across three arms', () => {
  const before = projectBatch(), after = projectBatch(true);
  Object.assign(before.rows[0], { status: 'FAILED', evaluation: null, nextQuestion: null, error: 'MODEL_OUTPUT_INVALID' });
  const { rows, groups } = projectEvidence(before, after);
  assert.equal(rows.length, 24);
  assert.deepEqual([groups.TOOL_BEFORE.committed, groups.FIXED.committed, groups.TOOL.committed], [7, 8, 8]);
  assert.equal(groups.TOOL_BEFORE.reportedTokens, 80);
  for (const r of rows) {
    const source = r.arm === 'TOOL_BEFORE' ? before : after;
    const original = source.rows.find(x => x.caseId === r.id && (source === before || x.route === r.arm));
    assert.equal(r.status, original.status);
    assert.equal(r.nextQuestion ?? null, original.nextQuestion);
    for (const key of ['runId', 'attemptLedger', 'config', 'lastPublicCandidate']) assert(!(key in r));
  }
});

test('project evidence rejects phase mixups, route order changes and drift across batches', () => {
  const before = projectBatch(), after = projectBatch(true);
  assert.throws(() => projectEvidence(after, before));
  for (const change of [
    b => b.rows.reverse(),
    b => { b.manifest.freeze.sourceTreeSha256 = before.manifest.freeze.sourceTreeSha256; },
    b => { b.rows[0].config.claimBinding.templateSha256 = before.rows[0].config.claimBinding.templateSha256; },
    b => { b.rows[0].config.fixedReviewSha256 = 'e'.repeat(64); },
    b => { for (const r of b.rows.slice(0, 2)) r.planHash = 'e'.repeat(64); },
  ]) {
    const changed = structuredClone(after);
    change(changed);
    assert.throws(() => projectEvidence(before, changed));
  }
});

test('v2 projects expose only the target mode and checked condition for TOOL and preserve the first rejection', () => {
  const version = 'project-followup-v2';
  const before = projectBatch(false, version), after = projectBatch(true, version);
  const [fixed, tool] = after.rows;
  const rule = tool.fixture.material.split('\n').at(-1);
  const condition = rule.slice(1, 6);
  before.rows[0].followUpTarget = { mode: 'RECONCILE', claimId: 'C1' };
  tool.checkedRules = [rule];
  tool.followUpTarget = { mode: 'RECONCILE', condition, claimId: 'C1', notes: '内部计划' };
  fixed.followUpTarget = tool.followUpTarget;
  fixed.validationFailures = ['服务端校验未通过：INVALID_JSON。重新生成', '服务端校验未通过：{"code":"MISSING_FIELD"}'];
  tool.validationFailures = ['服务端校验未通过：{"code":"MISSING_FIELD"}'];
  const evidence = projectEvidence(before, after);
  assert.equal(evidence.fixtureSha256, projectFixtureSha256(version));
  const [oldRow, fixedRow, toolRow] = ['TOOL_BEFORE', 'FIXED', 'TOOL'].map(arm =>
    evidence.rows.find(row => row.arm === arm && row.id === tool.caseId));
  assert.equal(oldRow.targetMode, 'RECONCILE');
  assert.equal(oldRow.condition, undefined);
  assert.equal(fixedRow.targetMode, undefined);
  assert.equal(fixedRow.condition, undefined);
  assert.equal(fixedRow.firstFinalRejection, 'INVALID_JSON');
  assert.equal(toolRow.firstFinalRejection, 'MISSING_FIELD');
  assert.equal(toolRow.targetMode, 'RECONCILE');
  assert.equal(toolRow.condition, condition);
  assert.doesNotMatch(JSON.stringify(evidence), /claimId|内部计划|followUpTarget/);
  assert.throws(() => projectEvidence(projectBatch(), after));
});

test('v3 publishes only the verified answer excerpt and registered axis for a TOOL target', () => {
  const before = projectBatch(false, 'project-followup-v3'), after = projectBatch(true, 'project-followup-v3');
  const [fixed, tool] = after.rows;
  const verified = tool.fixture.answer.slice(1, 8);
  tool.checkedRules = [tool.fixture.material];
  const condition = tool.fixture.material.slice(1, 7);
  tool.followUpTarget = { mode: 'TEST_BOUNDARY', condition, verified, axis: 'FAILURE', note: '内部计划' };
  fixed.followUpTarget = tool.followUpTarget;
  before.rows[0].followUpTarget = { mode: 'TEST_BOUNDARY', verified, axis: 'FAILURE' };
  assert.throws(() => projectEvidence(projectBatch(false, 'project-followup-v2'), after));
  const { rows } = projectEvidence(before, after);
  const [baseline, fixedRow, result] = ['TOOL_BEFORE', 'FIXED', 'TOOL'].map(arm =>
    rows.find(r => r.id === tool.caseId && r.arm === arm));
  for (const r of [baseline, fixedRow]) assert(!('verified' in r) && !('axis' in r));
  assert.equal(result.targetMode, 'TEST_BOUNDARY');
  assert.equal(result.condition, condition);
  assert.equal(result.verified, verified);
  assert.equal(result.axis, 'FAILURE');
  assert.doesNotMatch(JSON.stringify(result), /内部计划/);
  tool.followUpTarget.axis = 'LEAK';
  assert.throws(() => projectEvidence(before, after), /Unknown boundary axis/);
  delete tool.followUpTarget.axis;
  for (const quote of ['', tool.fixture.answer + '越界']) {
    tool.followUpTarget.verified = quote;
    assert.throws(() => projectEvidence(before, after), /Target verified quote/);
  }
});

function structuredPair() {
  const before = projectBatch(false, 'project-followup-v4'), after = projectBatch(true, 'project-followup-v4');
  const [fixed, tool] = after.rows;
  const verified = tool.fixture.answer.slice(1, 8);
  for (const row of [before.rows[0], tool]) {
    row.checkedRules = [row.fixture.material];
    row.followUpTarget = { mode: 'TEST_BOUNDARY', verified, axis: 'FAILURE', condition: row.fixture.material };
    row.evaluation = { decision: { action: 'FOLLOW_UP' } };
  }
  tool.questionPlan = { condition: '网络中断', subject: '订单', observable: 'STATE', privateNote: '内部计划' };
  tool.nextQuestion = '假设网络中断，订单最终会处于什么状态？';
  return { before, after, fixed, tool };
}

test('v4 verifies all observable suffixes and publishes only committed plan components', () => {
  const { before, after, tool } = structuredPair();
  assert.throws(() => projectEvidence(projectBatch(false, 'project-followup-v3'), after));
  for (const [observable, ending] of Object.entries({
    STATE: '最终会处于什么状态？', COUNT: '最终有多少？', VALUE: '最终会是多少？',
    TIME: '要等到什么时候？', OUTCOME: '会出现什么结果？', IMPACT: '会受到什么影响？',
  })) {
    tool.questionPlan.observable = observable;
    tool.nextQuestion = '假设网络中断，订单' + ending;
    const { rows } = projectEvidence(before, after);
    const [old, current] = ['TOOL_BEFORE', 'TOOL'].map(arm => rows.find(r => r.id === tool.caseId && r.arm === arm));
    for (const row of [old, current]) {
      assert.equal(row.verified, tool.followUpTarget.verified);
      assert.equal(row.axis, 'FAILURE');
      assert.equal(row.condition, tool.fixture.material);
    }
    assert.deepEqual(rows.filter(r => 'questionPlan' in r), [current]);
    assert.deepEqual(current.questionPlan, { condition: '网络中断', subject: '订单', observable });
    assert.equal(current.nextQuestion, tool.nextQuestion);
    assert.doesNotMatch(JSON.stringify(rows), /内部计划|privateNote/);
  }
});

test('v4 rejects missing, malformed or mismatched boundary question plans', () => {
  for (const change of [
    row => { delete row.questionPlan; },
    row => { row.questionPlan.condition = ' 网络中断'; },
    row => { row.questionPlan.subject = '订单　'; },
    row => { row.questionPlan.subject = ''; },
    row => { row.questionPlan.condition = 42; },
    row => { row.questionPlan.observable = 'constructor'; },
    row => { row.questionPlan.observable = 'VALUE'; },
    row => { row.nextQuestion = '假设网络中断，订单最终会处于什么状态？为什么？'; },
  ]) {
    const { before, after, tool } = structuredPair();
    change(tool);
    assert.throws(() => projectEvidence(before, after), /questionPlan/);
  }
});

test('v4 plans cannot come from a baseline, FIXED, failed run, ADVANCE or other target', () => {
  const { before, after, fixed, tool } = structuredPair();
  const plan = tool.questionPlan;
  delete tool.questionPlan;
  for (const row of [before.rows[0], fixed]) {
    row.questionPlan = plan;
    assert.throws(() => projectEvidence(before, after), /Unexpected questionPlan/);
    delete row.questionPlan;
  }
  for (const replacement of [
    { evaluation: { decision: { action: 'ADVANCE' } } },
    { followUpTarget: { mode: 'FIND_FACT' } },
    { status: 'FAILED', evaluation: null, nextQuestion: null },
  ]) {
    const copy = structuredClone(after);
    const row = Object.assign(copy.rows[1], replacement);
    assert(projectEvidence(before, copy).rows.every(r => !('questionPlan' in r)));
    row.questionPlan = plan;
    assert.throws(() => projectEvidence(before, copy), /Unexpected questionPlan/);
  }
});

function goalProbe() {
  return { route: 'TOOL', status: 'SUCCEEDED', followUpTarget: { mode: 'TEST_BOUNDARY' },
    evaluation: { decision: { action: 'FOLLOW_UP' } },
    fixture: { title: '预约', resume: '每个座位只允许预订一次', question: '同一座位能否重复预订？',
      answer: '验证过串行请求', material: '内部规则' },
    questionPlan: { goal: '只允许预订一次', subject: '同一座位', predicate: '会被预订两次', condition: '两人同时提交' },
    nextQuestion: '假设两人同时提交，同一座位是否会被预订两次？' };
}

test('v5 verifies a verbatim goal, reconstructs the question and keeps the v4 baseline format', () => {
  const version = 'project-followup-v5', row = goalProbe();
  const plan = { ...row.questionPlan };
  row.questionPlan.privateNote = '内部计划';
  for (const goal of ['只允许预订一次', '预约\n每个座位', '同一座位能否重复预订', '验证过串行请求']) {
    row.questionPlan.goal = goal;
    assert.deepEqual(checkedQuestionPlan(version, false, row), { ...plan, goal });
  }
  assert.throws(() => checkedQuestionPlan(version, true, row), /questionPlan/);
  const prior = { subject: '同一座位', observable: 'STATE', condition: '两人同时提交' };
  row.questionPlan = { ...prior, privateNote: '内部计划' };
  row.nextQuestion = '假设两人同时提交，同一座位最终会处于什么状态？';
  assert.deepEqual(checkedQuestionPlan(version, true, row), prior);
  assert.throws(() => checkedQuestionPlan(version, false, row), /questionPlan/);
  delete row.questionPlan;
  for (const baseline of [false, true])
    assert.throws(() => checkedQuestionPlan(version, baseline, row), /Missing questionPlan/);
});

test('v5 post-review covers every disputed agent decision with verbatim quotes from the right case', () => {
  const read = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url)));
  const fixtures = read('backend/src/test/resources/project-followup-v5.json');
  const evidence = read('docs/evidence/project-followup-v5/evidence.json');
  const review = read('docs/evidence/project-followup-v5/contradictions.json');
  assert.equal(review.method, 'POST_HOC_AI');
  const disputed = evidence.rows.filter(r => r.arm !== 'FIXED' && r.technicalCheck === 'CONTRADICTED');
  const ids = rows => rows.map(r => r.arm + '/' + r.id).sort();
  assert.deepEqual(ids(review.rows), ids(disputed));
  for (const row of review.rows) {
    const record = disputed.find(r => r.arm === row.arm && r.id === row.id);
    const fixture = fixtures.find(f => f.id === row.id);
    assert.equal(record.targetMode, 'RECONCILE');
    assert.equal(row.ruleQuote, record.condition);
    assert(row.answerQuote && fixture.answer.includes(row.answerQuote));
    assert(row.ruleQuote && fixture.material.includes(row.ruleQuote));
    assert(row.claim.trim() && row.note.trim());
  }
});

test('v5 rejects invented, joined or overlong goals, empty fragments and uncommitted plans', () => {
  const version = 'project-followup-v5';
  for (const change of [
    row => { row.questionPlan.goal = row.fixture.material; },
    row => { row.questionPlan.goal = '预订一次同一座位'; },
    row => { row.questionPlan.goal = row.fixture.answer = '问'.repeat(101); },
    row => { row.questionPlan.goal = ' 只允许预订一次'; },
    row => { row.questionPlan.subject = ''; },
    row => { row.questionPlan.condition = null; },
    row => { row.questionPlan.predicate += ' '; },
    row => { row.nextQuestion = '假设两人同时提交，同一座位是否会被预订一次？'; },
  ]) {
    const row = goalProbe();
    change(row);
    assert.throws(() => checkedQuestionPlan(version, false, row), /questionPlan/);
  }
  for (const replacement of [{ route: 'FIXED' }, { status: 'FAILED' }, { followUpTarget: { mode: 'FIND_FACT' } },
    { evaluation: { decision: { action: 'ADVANCE' } } }]) {
    const row = { ...goalProbe(), ...replacement };
    for (const baseline of [false, true])
      assert.throws(() => checkedQuestionPlan(version, baseline, row), /Unexpected questionPlan/);
  }
});

test('v6 requires the same grounded four-field question plan on both TOOL arms', () => {
  const version = 'project-followup-v6';
  for (const baseline of [true, false]) {
    const row = goalProbe();
    assert.deepEqual(checkedQuestionPlan(version, baseline, row), row.questionPlan);
    row.questionPlan.goal = '未核实的目标';
    assert.throws(() => checkedQuestionPlan(version, baseline, row), /Unverified questionPlan goal/);
    row.questionPlan = { subject: '同一座位', condition: '两人同时提交', observable: 'STATE' };
    assert.throws(() => checkedQuestionPlan(version, baseline, row), /Invalid questionPlan/);
    delete row.questionPlan;
    assert.throws(() => checkedQuestionPlan(version, baseline, row), /Missing questionPlan/);
    row.followUpTarget.mode = 'ASK_PRACTICE';
    assert.equal(checkedQuestionPlan(version, baseline, row), undefined);
  }
});

test('v6 a rule alone does not establish a candidate fact and failed decisions score as unassessed', () => {
  const row = goalProbe();
  const claim = '核对实际验证范围';
  const answer = { sourceId: 'answer-1', quote: '验证过串行请求' };
  const rule = { sourceId: 'knowledge/100/200', quote: '内部规则' };
  for (const status of ['SUPPORTED', 'CONTRADICTED']) {
    const check = { status, claim, evidence: [rule, answer], nextAction: '内部计划' };
    assert.deepEqual(technicalEvidence(row, check), { relation: status, technicalClaim: claim, answerQuotes: [answer.quote] });
    assert.equal(technicalEvidence({ ...row, status: 'FAILED' }, check).relation, 'UNASSESSED');
  }
  assert.deepEqual(technicalEvidence(row, { status: 'SUPPORTED', claim, evidence: [rule] }),
    { relation: 'INSUFFICIENT', technicalClaim: claim, answerQuotes: [] });
  assert.equal(technicalEvidence(row, { status: 'INSUFFICIENT', claim, evidence: [] }).relation, 'INSUFFICIENT');
  assert.deepEqual(technicalEvidence(row, undefined), { relation: 'UNASSESSED', answerQuotes: [] });
});

test('v6 rejects cross-turn quotes, forged text and missing support for a contradiction', () => {
  const row = goalProbe();
  const answer = { sourceId: 'answer-1', quote: '验证过串行请求' };
  const rule = { sourceId: 'knowledge/100/200', quote: '内部规则' };
  for (const evidence of [
    [rule], [answer], [rule, { ...answer, sourceId: 'answer-2' }], [rule, { ...answer, quote: '串行请求已经全部验证' }],
    [answer, { ...rule, quote: '未列出的规则' }], [rule, { ...answer, quote: '' }],
  ]) assert.throws(() => technicalEvidence(row, { status: 'CONTRADICTED', claim: '矛盾', evidence }));
});

test('v2 target evidence must be contained in one checked excerpt, not merely in the same document', () => {
  const before = projectBatch(false, 'project-followup-v2'), after = projectBatch(true, 'project-followup-v2');
  const tool = after.rows[1];
  const condition = tool.fixture.material.slice(0, 6);
  tool.checkedRules = [condition.slice(0, 3), condition.slice(3)];
  tool.followUpTarget = { mode: 'RECONCILE', condition };
  assert.throws(() => projectEvidence(before, after), /Target condition/);
  tool.followUpTarget.condition = '';
  assert.throws(() => projectEvidence(before, after), /Target condition/);
});

test('v2 ignores the newer boundary metadata', () => {
  const before = projectBatch(false, 'project-followup-v2'), after = projectBatch(true, 'project-followup-v2');
  const tool = after.rows[1];
  tool.followUpTarget = { mode: 'TEST_BOUNDARY' };
  const original = JSON.stringify(projectEvidence(before, after));
  Object.assign(tool.followUpTarget, { axis: 'CONCURRENCY', verified: tool.fixture.answer });
  assert.equal(JSON.stringify(projectEvidence(before, after)), original);
});

test('legacy project evidence stays byte-identical with no target fields and no new rejection fallback', () => {
  const before = projectBatch(), after = projectBatch(true);
  const original = JSON.stringify(projectEvidence(before, after));
  before.rows[0].followUpTarget = { mode: 'FIND_FACT' };
  after.rows[1].validationFailures = ['服务端校验未通过：INVALID_JSON。重新生成'];
  assert.equal(JSON.stringify(projectEvidence(before, after)), original);
});
