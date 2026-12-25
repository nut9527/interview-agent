import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditTurn } from './audit-tool-choice.mjs';

const read = name => readFileSync(new URL('../docs/evidence/tool-choice/' + name, import.meta.url), 'utf8');
const marker = 'PENDING_AUDIT';
function sample(batch = 'active/probe', index = 0) {
  const rows = name => read(batch + '/' + name + '.jsonl').trim().split('\n').map(JSON.parse);
  const input = JSON.parse(read('development-v1.json'));
  if (!batch.endsWith('controlled') && batch !== 'scoped/first-attempt') {
    input.probe = true;
    input.cases = [JSON.parse(read('probe-v1.json'))];
    if (batch.endsWith('prefetch')) input.prefetch = true;
  }
  const usage = rows('usage');
  return { input, turn: rows('turns')[index], setup: JSON.parse(read(batch + '/setup.json')),
    manifest: JSON.parse(read(batch + '/manifest.json')), candidates: rows('candidates'),
    reserved: usage.filter(r => r.kind === 'RESERVED'), reported: usage.filter(r => r.kind === 'REPORTED') };
}

test('REVISE text and a claim of completed retrieval do not count as calls', () => {
  const report = auditTurn(sample('controlled'));
  assert.match(report.search.revisions[0].nextActions[0], /检索目标/);
  assert.equal(report.modelCalls, 0);
  assert.deepEqual(report.search.questionMarkers, []);
});

test('links the model request, newly retrieved chunk, tool message, exact citation and selected claim', () => {
  const run = sample();
  const { search, newChunks, executedForModel } = auditTurn(run);
  assert.equal(executedForModel, 1);
  assert.equal(newChunks, 1);
  assert.equal(search.calls[0].visibleAttemptId, run.turn.requests[1].attemptId);
  for (const key of ['questionMarkers', 'citedQuestionMarkers', 'selectedQuestionMarkers'])
    assert.deepEqual(search[key], [marker]);
});

test('distinguishes question context from claims, sufficient text and an irrelevant result', () => {
  const [verify, sufficient, unanswered] = [0, 1, 2].map(i => auditTurn(sample('active/controlled', i)));
  assert.deepEqual(verify.search.questionMarkers, ['NIGHT_FENCE', '47 分钟', marker]);
  assert.deepEqual(verify.search.citedQuestionMarkers, []);
  assert.equal(sufficient.modelCalls, 0);
  assert.deepEqual(unanswered.nextQuestionMarkers, ['47 分钟']);
  assert.deepEqual(unanswered.search.questionMarkers, []);
});

test('excludes a failed submission and separately records an unselected claim or feedback-only usage', () => {
  const failed = auditTurn(sample('active/first-attempt'));
  assert.equal(failed.executedForModel, 1);
  assert.deepEqual(failed.search.questionMarkers, []);
  const run = sample();
  const candidate = run.candidates.at(-1).choices[0];
  const final = JSON.parse(candidate.content);
  final.result.claimIds = [];
  candidate.content = JSON.stringify(final);
  const { search } = auditTurn(run);
  assert.deepEqual(search.citedQuestionMarkers, [marker]);
  assert.deepEqual(search.selectedQuestionMarkers, []);
  run.turn.feedback = marker;
  run.turn.nextQuestion = final.result.nextQuestion = '如何去重？';
  candidate.content = JSON.stringify(final);
  assert.deepEqual(auditTurn(run).search.questionMarkers, []);
});

test('excludes preloaded, cached, skipped, guessed or unobserved evidence', () => {
  const prefetch = auditTurn(sample('prefetch'));
  assert.equal(prefetch.prefetch, 1);
  assert.equal(prefetch.modelCalls, 0);
  assert.ok(prefetch.firstVisible.includes(marker));
  for (const change of [
    r => { r.turn.prefetchReserved = true; },
    r => { for (const req of r.turn.requests) req.toolResults = []; },
    r => { for (const req of r.turn.requests.slice(1)) req.toolResults[0].callId = 'different'; },
    r => { for (const req of r.turn.requests.slice(1)) req.toolResults[0].markers = []; },
    r => {
      const { args } = r.turn.receipts[0];
      args.query = marker;
      r.candidates[0].choices[0].toolCalls[0].arguments = JSON.stringify(args);
    },
    r => { r.turn.receipts[0].execution = 'CACHE'; },
    r => { r.turn.receipts[0].execution = 'SKIPPED'; },
  ]) {
    const run = sample();
    change(run);
    assert.deepEqual(auditTurn(run).search.questionMarkers, []);
  }
});

test('rejects missing provenance, source drift, forged quotes and an uncommitted question', () => {
  for (const change of [
    r => { r.turn.receipts[0].callId = 'different'; },
    r => { r.turn.receipts[0].args.query = 'different'; },
    r => { r.candidates[0].choices[0].finishReason = 'stop'; },
    r => { r.turn.receipts[0].result.references[0].version++; },
    r => { r.turn.receipts[0].result.references[0].excerpts[1].content += 'other'; },
    r => { r.turn.requests[0].withheldVisible.push(marker); },
    r => { r.turn.directory.E3.anchorId = 'other'; },
    r => { r.turn.checks[0].evidence[1].quote = 'other'; },
    r => { r.turn.approvedClaims.C1.citations[1].quote = 'other'; },
    r => { r.turn.nextQuestion = 'different'; },
    r => { r.candidates.reverse(); },
  ]) {
    const run = sample();
    change(run);
    assert.throws(() => auditTurn(run), assert.AssertionError);
  }
});

const scoped = index => sample('scoped/first-attempt', index);

test('new runs separate background-only rules, unsupported scenarios and a narrowed prefetch', () => {
  const night = auditTurn(sample('scoped/controlled'));
  assert.deepEqual(night.search.citedQuestionMarkers, ['NIGHT_FENCE', '47 分钟', marker]);
  assert.deepEqual(night.review.selected, []);
  const absent = auditTurn(sample('scoped/controlled', 2));
  assert.equal(absent.executedForModel, 1);
  assert.deepEqual(absent.scope.firstFinalVisible, []);
  assert.equal(absent.scope.outsideRules, false);
  const probe = auditTurn(sample('scoped/probe'));
  assert.deepEqual(probe.search.selectedQuestionMarkers, ['NIGHT_FENCE', marker]);
  const fixed = auditTurn(sample('scoped/prefetch'));
  assert.equal(fixed.prefetch, 1);
  assert.deepEqual(fixed.scope.firstFinalVisible, ['47 分钟', marker]);
  assert.deepEqual(fixed.search.questionMarkers, []);
});

test('budget fallback without a completed check may ask but cannot use a retrieved rule', () => {
  const run = sample('scoped/controlled', 2);
  delete run.turn.lastAcceptedAction;
  delete run.turn.checks;
  run.turn.acceptedActions = 0;
  assert.deepEqual(auditTurn(run).scope.checkedRules, []);
  run.turn.checkedRules = [marker];
  assert.throws(() => auditTurn(run), assert.AssertionError);
});

test('only checked technical rules reach FINAL, without crediting failed submissions', () => {
  assert.equal(auditTurn(sample()).scope, undefined);
  const [night, day, missing] = [0, 1, 2].map(i => auditTurn(scoped(i)).scope);
  assert.deepEqual(night.firstFinalVisible, ['NIGHT_FENCE', '47 分钟', marker]);
  assert.equal(night.checkedRules.length, 1);
  assert.deepEqual(missing.checkedRules, []);
  assert.deepEqual(missing.firstFinalVisible, []);
  assert.equal(missing.outsideRules, false);
  assert.equal(day.finalRequests, 2);
  assert.ok(day.checkedRules[0].includes('DAY_GUARD'));
  assert.equal(day.outsideRules, null);
});

test('does not treat a guess in the committed feedback or question as an authorized rule', () => {
  const run = scoped(2);
  run.turn.feedback += marker;
  const candidate = run.candidates.at(-1).choices[0];
  const final = JSON.parse(candidate.content);
  final.result.feedback += marker;
  run.turn.nextQuestion += '是否为47分钟？';
  final.result.nextQuestion = run.turn.nextQuestion;
  candidate.content = JSON.stringify(final);
  const { scope } = auditTurn(run);
  assert.deepEqual(scope.feedbackOutsideRules, [marker]);
  assert.deepEqual(scope.questionOutsideRules, ['47 分钟']);
  assert.equal(scope.outsideRules, true);
});

test('rejects mismatched COMPLETE, broadened citations and raw tool context in FINAL', () => {
  for (const change of [
    r => { r.turn.lastAcceptedAction = 'REVISE'; },
    r => { r.turn.checkedRules = [marker]; },
    r => { r.turn.checkedRules.push(r.turn.checks[0].evidence[0].quote); },
    r => { r.turn.requests.at(-1).withheldVisible = []; },
    r => { r.turn.requests.at(-1).toolResults = r.turn.requests[1].toolResults; },
    r => { r.turn.requests.at(-1).toolsAllowed = true; },
    r => { r.turn.requests[1].phase = 'FINAL'; },
    r => {
      const choice = r.candidates[1].choices[0];
      choice.content = choice.content.replace('"COMPLETE"', '"REVISE"');
    },
  ]) {
    const run = scoped(0);
    change(run);
    assert.throws(() => auditTurn(run), assert.AssertionError);
  }
  const missing = scoped(2);
  missing.turn.requests.at(-1).withheldVisible = [marker];
  assert.throws(() => auditTurn(missing), assert.AssertionError);
});

test('an unresolved check or a pending revision cannot supply a rule', () => {
  const run = scoped(0);
  const candidate = run.candidates[1].choices[0];
  const action = JSON.parse(candidate.content);
  action.checks[1].status = run.turn.checks[1].status = 'INSUFFICIENT';
  candidate.content = JSON.stringify(action);
  assert.throws(() => auditTurn(run), assert.AssertionError);
  run.turn.checkedRules = [];
  run.turn.requests.at(-1).withheldVisible = [];
  const final = JSON.parse(run.candidates[2].choices[0].content);
  run.turn.nextQuestion += marker;
  final.result.nextQuestion = run.turn.nextQuestion;
  run.candidates[2].choices[0].content = JSON.stringify(final);
  const report = auditTurn(run);
  assert.deepEqual(report.scope.ruleMarkers, []);
  assert.equal(report.scope.outsideRules, true);
  assert.deepEqual(report.search.questionMarkers, []);
  Object.assign(run.turn, { lastAcceptedAction: 'REVISE', status: 'FAILED', nextQuestion: undefined,
    committedTurn: 1, feedback: undefined, approvedClaims: {} });
  action.action = 'REVISE';
  candidate.content = JSON.stringify(action);
  run.turn.requests.pop();
  run.turn.attempts.pop();
  assert.equal(auditTurn(run).scope.firstFinalVisible, null);
  run.turn.checkedRules.push(marker);
  assert.throws(() => auditTurn(run), assert.AssertionError);
});

test('a contradiction passes on the counterevidence alone, without candidate self-report', () => {
  const run = sample();
  const { turn } = run;
  const [self, reference] = turn.checks[0].evidence;
  turn.lastAcceptedAction = 'COMPLETE';
  turn.checkedRules = [reference.quote];
  for (const req of turn.requests) req.phase = 'ACTION';
  Object.assign(turn.requests.at(-1), { phase: 'FINAL', toolResults: [] });
  assert.deepEqual(auditTurn(run).scope.checkedRules, [reference.quote]);
  turn.checkedRules.push(self.quote);
  assert.throws(() => auditTurn(run), assert.AssertionError);
});
