import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compareBatches } from './summarize-evidence-protocol.mjs';

const load = name => readFileSync(new URL('../docs/evidence/material-agent/' + name, import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const cases = load('cases.json'), goals = load('order-follow-up-goals-v1.json');
const { caseId, branches, equivalentSecondAnswer } = JSON.parse(goals);
const question = JSON.parse(cases).cases.find(item => item.id === caseId).question;

function batch() {
  const arms = ['ANALYSIS_OFF', 'ANALYSIS_ON'], model = 'deepseek-flash';
  const manifest = { provider: 'deepseek', maxRequests: 72, adaptive: true, partition: 'development',
    cases: [caseId], arms, fixtureSha256: sha(cases), goalFixtureSha256: sha(goals), goalPolicy: 'enabled',
    plannedGoalBranches: branches.map(({ answer, ...fields }) => fields) };
  const config = { model: { model }, loopPolicy: 'A1', executionProfile: { endpointSha256: sha('local proxy') },
    budgetProfile: { maxRepairs: 1 }, decisionProtocol: 'phased-v2' };
  const rows = [{ kind: 'START', caseId, mode: 'MODEL', trainingTopic: 'CONCURRENCY', arms, config,
    goalFixtureSha256: sha(goals), goalPolicyEnabled: true }];
  const usage = [{ kind: 'LIMITS', endpoint: 'https://api.deepseek.com/chat/completions', model, requests: 72 }];
  function call() {
    const attemptId = 'request-' + usage.length;
    usage.push({ kind: 'RESERVED', attemptId },
      { kind: 'REPORTED', attemptId, total_tokens: 7, prompt_tokens: 5, completion_tokens: 2 });
    return { attempt_id: attemptId };
  }
  call(); // Analysis request outside a turn
  for (const [index, branch] of branches.entries()) for (const arm of arms) {
    const turn = { kind: 'TURN', branch: branch.id, arm, round: 1, agentVersion: 'interview-agent-v6',
      route: 'TOOL', answer: branch.answer, question, nextQuestion: 'hidden question', status: 'SUCCEEDED',
      actionRepaired: false, finalRepaired: false, elapsedMs: (index + 1) * 100, usage: [call(), call()],
      expectedGoalId: branch.expectedFirstGoal, goalMatchesExpectation: false };
    rows.push(turn);
    if (arm === 'ANALYSIS_ON') {
      turn.evaluation = { followUpGoals: { selectedGoalId: branch.expectedFirstGoal } };
      turn.goalMatchesExpectation = true;
    }
    if (!branch.expectedSecondGoal) continue;
    if (arm === 'ANALYSIS_OFF') rows.push({ kind: 'TURN_NOT_RUN', arm, round: 2, branch: branch.id,
      expectedGoalId: branch.expectedSecondGoal, reason: 'NO_MATCHING_FROZEN_FACTS' });
    else rows.push({ ...turn, round: 2, answer: equivalentSecondAnswer, question: turn.nextQuestion,
      expectedGoalId: branch.expectedSecondGoal, evaluation: { followUpGoals: { selectedGoalId: branch.expectedSecondGoal } },
      actionRepaired: true, usage: [call(), call(), call()] });
  }
  return { manifest, usage, rows };
}

test('pairs by branch within arm and round, keeping omitted and failed turns in the right denominators', () => {
  const old = batch(), next = batch();
  next.rows[0].config.executionProfile.endpointSha256 = sha('other proxy');
  next.rows[0].config.decisionProtocol = 'phased-v3';
  Object.assign(old.rows[1], { status: 'FAILED', error: 'MODEL_ACTION_INVALID' });
  next.rows[1].finalRepaired = true;
  delete next.rows[3].actionRepaired;
  const result = compareBatches(old, next);
  const [off, on, secondOff, secondOn] = result.groups;
  assert.deepEqual(off.paired.gained, ['B']);
  assert.equal(off.before.commitRate, 5 / 6);
  assert.deepEqual(off.before.failures, { MODEL_ACTION_INVALID: 1 });
  assert.equal(off.before.reportedTokens, 12 * 7);
  assert.equal(off.after.firstPass, 5);
  assert.equal(off.after.afterRepair, 1);
  assert.equal(off.after.goalHits, null);
  assert.deepEqual(off.after.elapsedMs, { p50: 300, p95: 600 });
  assert.equal(on.after.repairUnknown, 1);
  assert.equal(on.turns[0].after.actionRepaired, null);
  assert.equal(on.after.goalHits, 6);
  assert.equal(secondOff.planned, 4);
  assert.deepEqual(secondOff.before.skipped, { NO_MATCHING_FROZEN_FACTS: 4 });
  assert.equal(secondOff.after.commitRate, null);
  assert.equal(secondOff.paired.bothAttempted, 0);
  assert.equal(secondOn.after.requestsBeyondTwo, 4);
  assert.equal(secondOn.after.afterRepair, 4);
  assert.equal(secondOn.after.goalHits, 4);
  assert.equal(result.before.analysisAndUnattributed.reportedTokens, 7);
  assert.doesNotMatch(JSON.stringify(result), /hidden question|api\.deepseek|request-|线上/);
});

test('unresolved reservations and explicit unknown usage stay visible without inventing token counts', () => {
  const old = batch();
  old.usage.pop();
  old.usage.at(-2).kind = 'UNKNOWN';
  const result = compareBatches(old, batch());
  assert.equal(result.before.allCalls.unknownUsage, 2);
  assert.equal(result.before.allCalls.reportedTokens, 35 * 7);
  assert.equal(result.groups[1].before.unknownUsage, 2);
  assert.equal(result.firstRound.before.meanTokensPerAttemptedTurn, null);
});

test('distinguishes committed answers from cited observations and isolates the fixed first round', () => {
  const old = batch(), next = batch();
  next.rows[0].config.claimBinding = { version: 'evidence-claims-v1', templateSha256: sha('template') };
  next.rows[1].evaluation = { assessment: { detail: { items: [
    { status: 'OBSERVED', citations: [{ evidenceId: 'private-id' }] },
    { status: 'NOT_OBSERVED', citations: [] },
  ] } } };
  const report = compareBatches(old, next);
  assert.equal(report.after.claimBinding, 'evidence-claims-v1');
  assert.equal(report.firstRound.after.committed, 12);
  assert.equal(report.firstRound.after.meanTokensPerAttemptedTurn, 14);
  assert.equal(report.firstRound.after.withCitedObservation, 1);
  assert.equal(report.firstRound.after.citedObservations, 1);
  assert.equal(report.firstRound.after.approvedClaimsOnSuccess, null);
  assert.doesNotMatch(JSON.stringify(report), /private-id/);
});

test('detects regenerated analysis and follow-up wording without disclosing either', () => {
  const old = batch(), next = batch();
  const analysis = (id, quote) => ({ kind: 'ANALYSIS', data: { status: 'READY',
    findings: [{ id, kind: 'CONFLICT', left: { documentId: id, quote } }] } });
  old.rows.push(analysis('doc1', 'private text'));
  next.rows.push(analysis('doc2', 'private text'));
  assert.equal(compareBatches(old, next).sameAnalysisText, true);
  next.rows.at(-1).data.findings[0].left.quote = 'different private text';
  next.rows[3].nextQuestion = next.rows[4].question = 'new private question';
  const report = compareBatches(old, next);
  assert.equal(report.sameAnalysisText, false);
  assert.equal(report.groups[3].paired.sameQuestion, 3);
  assert.doesNotMatch(JSON.stringify(report), /private|doc1|doc2/);
});

test('literal replay checks the last COMPLETE, exact quote set and current answer offsets separately', () => {
  const data = batch(), row = data.rows[1], quote = row.answer.slice(0, 4);
  const candidate = claim => JSON.stringify({ phase: 'ACTION', action: 'COMPLETE',
    checks: [{ dimension: 'RESPONSIBILITY', claim, evidence: [{ quote }] }] });
  data.candidates = row.usage.map(({ attempt_id }, i) =>
    ({ attemptId: attempt_id, choices: [{ content: candidate(i ? 'private claim' : 'earlier') }] }));
  const item = { dimension: 'RESPONSIBILITY', status: 'OBSERVED', claim: { claimText: 'private claim' },
    citations: [{ evidenceId: '1' }] };
  const ref = { sourceType: 'ANSWER_SELF_REPORT', quote, evidenceId: '1', offsetStart: 0, offsetEnd: 4 };
  row.evaluation = { assessment: { detail: { items: [item], evidence: [ref] } } };
  const report = compareBatches(batch(), data);
  assert.equal(report.before.literalReplay, null);
  assert.equal(report.after.literalReplay[0].allThree, 1);
  item.claim.claimText = 'rewritten';
  ref.offsetStart = 1;
  assert.deepEqual(compareBatches(batch(), data).after.literalReplay[0],
    { round: 1, observed: 1, missingCheck: 0, sameClaimText: 0, sameQuotes: 1, locatedInAnswer: 0, allThree: 0 });
  assert.doesNotMatch(JSON.stringify(report), /private claim|earlier/);
});

test('rejects configuration, source, pairing and journal inconsistencies', () => {
  for (const change of [
    b => { b.rows[0].config.budgetProfile.maxRepairs = 2; },
    b => { b.manifest.fixtureSha256 = sha('changed'); },
    b => { b.rows[3].agentVersion = 'interview-agent-v3'; },
    b => { b.rows[1].answer = 'changed'; },
    b => { b.rows.at(-1).goalMatchesExpectation = false; },
    b => b.rows.pop(),
    b => b.rows.push(b.rows[1]),
    b => b.usage.push(b.usage[1]),
  ]) {
    const changed = batch();
    change(changed);
    assert.throws(() => compareBatches(batch(), changed));
  }
});
