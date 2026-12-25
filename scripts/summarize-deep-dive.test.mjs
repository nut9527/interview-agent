import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { summarizeDive } from './summarize-deep-dive.mjs';

const load = file => readFileSync(new URL('../docs/evidence/material-agent/' + file, import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const raw = load('deep-dive-v1.json'), fixture = JSON.parse(raw);

function batch() {
  const manifest = { provider: 'deepseek', partition: 'development', adaptive: true, projectDeepDive: true,
    routingOnly: false, goalPolicy: 'disabled', maxRequests: 64, deepDiveSha256: hash(raw),
    fixtureSha256: hash(load('cases.json')) };
  const config = { model: { model: 'test' }, projectGoalsSha256: hash('prompt') };
  const usage = [{ kind: 'LIMITS', model: 'test', requests: 64 }];
  const execution = { route: 'TOOL', agentVersion: 'interview-agent-v6', status: 'SUCCEEDED', elapsedMs: 7 };
  const rows = [
    { kind: 'START', mode: 'MODEL', goalPolicyEnabled: false, deepDiveSha256: hash(raw), config,
      caseId: fixture.natural.materialCase, trainingTopic: fixture.natural.trainingTopic },
    { kind: 'ANALYSIS', data: { status: 'READY', leftDocumentId: 1, rightDocumentId: 2,
      leftVersion: 1, rightVersion: 1, findings: [{ id: 'conflict', kind: 'CONFLICT' }] } },
    { kind: 'NATURAL_START', question: '开场', sessionId: 'order', analysisReady: true, materialTriggered: false,
      documents: JSON.parse(load('cases.json')).cases.find(c => c.id === fixture.natural.materialCase).materials
        .map((m, index) => ({ id: index + 1, version: 1, sha256: hash(m.text) })),
      ...execution, usage: [] },
  ];
  function add(branch, question, answer, supplement) {
    const project = branch !== 'order';
    for (const round of [1, 2]) {
      const id = branch + round;
      usage.push({ kind: 'RESERVED', attemptId: id });
      rows.push({ kind: 'TURN', arm: project ? 'PROJECT' : 'NATURAL', branch, round, sessionId: branch,
        totalRounds: 6, planSize: project ? 3 : 1, followUpBudget: (project ? 4 : 6) - round,
        ...execution, usage: [{ attempt_id: id }], allowedActions: ['FOLLOW_UP'],
        evaluation: { decision: { action: 'FOLLOW_UP', focus: { claimToVerify: '目标', expectedEvidence: '依据' } } },
        question: round === 1 ? question : '追问', answer: round === 1 ? answer : supplement, nextQuestion: '追问',
        actionRepaired: false, finalRepaired: false });
    }
  }
  add('order', '开场', fixture.natural.answer, fixture.natural.supplement);
  for (const topic of fixture.topics) {
    for (const variant of ['base', 'paraphrase', 'changed']) {
      const facts = variant === 'changed' ? topic.changed : topic.base;
      add(topic.id + '/' + variant, topic.question,
        variant === 'paraphrase' ? facts.paraphrase : facts.answer, facts.supplement);
    }
  }
  const second = rows.find(row => row.branch === 'message/base' && row.round === 2);
  second.goalReview = { targetRound: 1, status: 'CLARIFIED', quote: second.answer,
    offsetStart: 0, offsetEnd: second.answer.length, sourceId: second.sessionId + ':answer:2',
    sourceVersion: hash(second.answer) };
  return { rows, manifest, usage, second };
}

test('keeps unknown charges, natural opening and committed reviews distinct', () => {
  const data = batch();
  const result = summarizeDive(data);
  assert.equal(result.projects.committed, 18);
  assert.equal(result.natural.committed, 2);
  assert.equal(result.allCalls.unknownUsage, 20);
  const review = result.projects.sessions[0].turns[1].goalReview;
  assert.equal(review.quote, data.second.answer);
  assert.ok(!Object.hasOwn(review, 'sourceId'));
  assert.equal(result.projects.sessions[1].turns[1].goalReview, undefined);
});

test('checks the previous target and exact answer provenance even for a valid-looking quote', () => {
  for (const patch of [{ sourceId: 'other:answer:2' }, { sourceVersion: hash('other') },
    { targetRound: 2 }, { status: 'OPEN' }, { offsetStart: 1 }, { quote: '伪造原文' }]) {
    const data = batch();
    Object.assign(data.second.goalReview, patch);
    assert.throws(() => summarizeDive(data), /review|citation/i);
  }
});

test('rejects changes to the routing arm, supplement, session, request attribution or plan', () => {
  for (const alter of [d => { d.manifest.routingOnly = true; }, d => { d.second.answer += '改动'; },
    d => { d.second.sessionId = 'order'; }, d => { d.second.usage = d.rows[3].usage; },
    d => { d.rows[2].documents[0].version++; }, d => { d.rows[2].documents[1].sha256 = hash('other'); },
    d => { d.rows[3].materialTriggered = true; d.rows[3].materialFindingId = 'wrong'; },
    d => { d.rows.pop(); }, d => { d.second.kind = 'TURN_NOT_RUN'; }]) {
    const data = batch();
    alter(data);
    assert.throws(() => summarizeDive(data));
  }
});

test('counts failed attempts and excludes dependent skipped turns from the denominator', () => {
  const data = batch();
  const first = data.rows.find(row => row.branch === 'message/base' && row.round === 1);
  Object.assign(first, { status: 'FAILED', evaluation: null, nextQuestion: null, error: 'MODEL_ACTION_INVALID' });
  data.rows[data.rows.indexOf(data.second)] = { kind: 'TURN_NOT_RUN', arm: 'PROJECT', branch: first.branch,
    round: 2, reason: 'FIRST_ROUND_NOT_COMMITTED' };
  data.usage = data.usage.filter(r => r.attemptId !== data.second.usage[0].attempt_id);
  const { projects } = summarizeDive(data);
  assert.deepEqual([projects.planned, projects.attempted, projects.committed, projects.requests], [18, 17, 16, 17]);
});
