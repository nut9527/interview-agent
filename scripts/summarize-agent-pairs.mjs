// Offline audit of paired runs. Never expose the local proxy or database IDs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePlan, validateRows, prepareReview, summarizeReview } from './agent-quality-review.mjs';
import { receipts, cost } from './summarize-evidence-protocol.mjs';
import { projectFixtureSha256, projectPlan } from './project-followup-plan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = makePlan(JSON.parse(readFileSync(join(root, 'backend/src/test/resources/agent-evaluation.json'))));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const routes = ['FIXED', 'TOOL'];
const goalVersion = 'project-followup-v5';
const relationVersion = 'project-followup-v6';
const structuredVersions = ['project-followup-v4', goalVersion, relationVersion];
const targetVersions = ['project-followup-v2', 'project-followup-v3', ...structuredVersions];
const projectVersions = ['project-followup-v1', ...targetVersions];
const ok = row => row.status === 'SUCCEEDED';
const round2 = value => Math.round(value * 100) / 100;
const dimensions = ['followUpRelevance', 'evidenceSupport', 'specificity'];

export function readPairs(id) {
  assert.match(id, /^[0-9a-f-]{36}$/);
  const base = realpathSync(join(root, 'outputs/agent-pairs'));
  const dir = realpathSync(join(base, id));
  assert.equal(dirname(dir), base);
  const hashes = {};
  function read(name) {
    const path = realpathSync(join(dir, name));
    assert.equal(dirname(path), dir);
    const bytes = readFileSync(path);
    hashes[name] = hash(bytes);
    const text = bytes.toString('utf8').trim();
    return name.endsWith('.jsonl') ? text.split(/\r?\n/).filter(Boolean).map(JSON.parse) : JSON.parse(text);
  }
  const batch = { manifest: read('manifest.json'), rows: read('runs.jsonl'), usage: read('usage.jsonl'),
    audit: read('runs.jsonl.audit.json'), hashes };
  if (batch.manifest.partition === 'validation' && batch.manifest.version === 'v6-agent-pairs-v1') {
    const devId = batch.manifest.development;
    assert.match(devId, /^[0-9a-f-]{36}$/);
    const devDir = realpathSync(join(base, devId));
    assert.equal(dirname(devDir), base);
    const devFile = realpathSync(join(devDir, 'manifest.json'));
    assert.equal(dirname(devFile), devDir);
    assert.equal(JSON.parse(readFileSync(devFile)).partition, 'development');
    const dev = readPairs(devId);
    checkPairs(dev);
    assert.deepEqual(batch.manifest.freeze, dev.manifest.freeze);
    // The loopback budget proxy is assigned a different port for each run.
    const comparable = config => {
      const copy = structuredClone(config);
      delete copy.executionProfile.endpointSha256;
      return copy;
    };
    for (const row of batch.rows) assert.deepEqual(comparable(row.config), comparable(dev.rows[0].config));
  }
  return batch;
}

export function checkPairs({ manifest: m, rows, usage, audit }) {
  const projects = projectVersions.includes(m.version);
  const baseline = projects && m.before === undefined;
  const toolOnly = baseline || m.version === relationVersion;
  if (projects) {
    const plan = projectPlan(m.before, m.version);
    assert.equal(m.version, plan.version);
    assert.equal(m.partition, 'validation');
    assert.equal(m.planSha256, plan.planSha256);
    assert.deepEqual(m.cases, plan.cases);
    assert.deepEqual(m.rubric, plan.rubric);
    assert.equal(m.freeze.execution, toolOnly ? 'tool-only' : 'alternate-first-per-case');
    if (!baseline) assert.match(m.before, /^[0-9a-f-]{36}$/);
  } else {
    assert.equal(m.version, 'v6-agent-pairs-v1');
    assert(['development', 'validation'].includes(m.partition));
    assert.deepEqual(m.cases, source.cases.filter(c => c.partition === m.partition
      && (c.partition === 'validation' || ['redis-order', 'adequate-owner'].includes(c.id))));
    assert.deepEqual(m.rubric, source.rubric);
  }
  assert.deepEqual(m.freeze.routes, toolOnly ? ['TOOL'] : routes);
  assert.equal(m.expectedRuns, m.cases.length * m.freeze.routes.length);
  assert.equal(m.freeze.agentVersion, 'interview-agent-v6');
  assert.equal(m.freeze.loopPolicy, 'A1');
  assert.equal(m.freeze.decisionProtocol, 'phased-v2');
  assert.equal(m.freeze.materialAnalysis, false);
  assert.equal(m.freeze.orderGoals, false);
  assert.equal(m.freeze.excerpts, 'included');
  validateRows(m, rows);
  const { freeze } = m;
  assert.equal(usage[0].model, freeze.model);
  assert.equal(usage[0].kind, 'LIMITS');
  assert.equal(usage[0].requests, m.maxRequests);
  assert.equal(m.maxRequests, (toolOnly ? 6 : 8) * m.cases.length);
  const calls = receipts(usage), used = new Set();
  assert(calls.size <= m.maxRequests);
  const expected = m.cases.flatMap((c, i) => (i % 2 ? [...freeze.routes].reverse() : freeze.routes).map(r => c.id + '/' + r));
  assert.deepEqual(rows.map(r => r.caseId + '/' + r.route), expected.slice(0, rows.length));
  for (const r of rows) {
    assert.equal(r.agentVersion, freeze.agentVersion);
    assert.equal(r.initialKnowledgeExcerpts, undefined);
    assert.equal(r.config.loopPolicy, freeze.loopPolicy);
    assert.equal(r.config.decisionProtocol, freeze.decisionProtocol);
    assert.equal(r.config.model.model, freeze.model);
    assert.equal(r.config.model.thinking, 'disabled');
    assert.equal(r.config.claimBinding.version, 'evidence-claims-v2');
    assert.equal(r.config.budgetProfile.execution.maxModelAttempts, 6);
    assert.equal(r.config.budgetProfile.finalRequests, 2);
    assert.deepEqual(r.config, rows[0].config);
    assert.equal(r.attemptLedger.length, r.attempts);
    if (m.version === relationVersion) assert(r.attempts <= r.config.budgetProfile.execution.maxModelAttempts);
    assert(Number.isSafeInteger(r.elapsedMs) && r.elapsedMs >= 0);
    if (ok(r)) assert.equal(r.boundClaims, r.route === 'TOOL');
    else assert(!r.nextQuestion && !r.evaluation);
    assert.match(r.snapshotHash, /^[a-f0-9]{64}$/);
    assert.match(r.planHash, /^[a-f0-9]{64}$/);
    // V6 varies the answer only. Each triplet must use one document version and interview plan.
    const same = m.version === relationVersion ? rows.find(a => a.family === r.family) : rows.find(a => a.caseId === r.caseId);
    assert.equal(same.snapshotHash, r.snapshotHash);
    assert.equal(same.planHash, r.planHash);
    assert.equal(r.modelToolRequests.length, r.attemptResponses.reduce((n, a) => n + a.toolCallCount, 0));
    assert.equal(r.toolExecutions, r.receipts.filter(t => t.execution_kind === 'EXECUTED').length);
    if (r.route === 'FIXED') assert.equal(r.modelToolRequests.length, 0);
    for (const t of r.receipts.filter(t => t.tool_name === 'search_knowledge')) {
      const result = JSON.parse(t.result_json);
      for (const ref of result.references ?? []) {
        assert.equal(ref.sha256, r.sourceHash, 'Unregistered tool source');
        for (const e of ref.excerpts) assert(r.fixture.material.includes(e.content), 'Unregistered excerpt');
      }
    }
    for (const a of r.attemptLedger) {
      const id = a.attempt_id;
      assert(id && !used.has(id), 'Duplicate or missing attempt');
      used.add(id);
      const response = calls.get(id), bill = JSON.parse(a.usage_json ?? 'null');
      if (bill?.status === 'REPORTED') {
        assert.equal(response?.kind, 'REPORTED');
        assert.equal(response.total_tokens, bill.totalTokens);
      }
    }
  }
  assert.equal(audit.totalAttempts, used.size);
  for (const id of calls.keys()) assert(used.has(id), 'Unattributed paid attempt');
  return calls;
}

function group(rows) {
  const attempted = rows.filter(r => r.status !== 'NOT_RUN');
  const saved = rows.filter(ok);
  const sum = f => attempted.reduce((s, r) => s + r[f], 0);
  const times = attempted.map(r => r.elapsedMs).sort((a, b) => a - b);
  const quantile = q => times[Math.ceil(q * times.length) - 1] ?? null;
  return { planned: rows.length, attempted: attempted.length, committed: saved.length,
    failed: attempted.length - saved.length, missing: rows.length - attempted.length,
    firstPass: saved.filter(r => !r.actionRepaired && !r.finalRepaired).length,
    requests: sum('requests'), reportedTokens: sum('reportedTokens'), unknownUsage: sum('unknownUsage'),
    finalRepairRequests: attempted.filter(r => r.finalRepaired).length,
    finalRepairReportedTokens: sum('finalRepairReportedTokens'),
    attemptsWithoutReservation: sum('attemptsWithoutReservation'),
    tokensPerCommit: saved.length && !sum('unknownUsage') ? round2(sum('reportedTokens') / saved.length) : null,
    p50Ms: quantile(0.5), p95Ms: quantile(0.95), modelRequests: sum('modelRequests'),
    toolExecutions: sum('toolExecutions'), receiptReuse: sum('receiptReuse') };
}

export function report(batch) {
  const ledger = checkPairs(batch);
  const { manifest, rows, hashes } = batch;
  const records = manifest.cases.flatMap(({ id }) => manifest.freeze.routes.map(route => {
    const r = rows.find(row => row.caseId === id && row.route === route);
    if (!r) return { id, route, status: 'NOT_RUN', reason: 'NO_RECORDED_ATTEMPT' };
    const calls = r.attemptLedger.filter(a => ledger.has(a.attempt_id)).map(a => ledger.get(a.attempt_id));
    const decision = r.evaluation?.decision;
    return { id, route, status: r.status, error: r.error, snapshotHash: r.snapshotHash, planHash: r.planHash,
      elapsedMs: r.elapsedMs, attempts: r.attempts, actionRepaired: r.actionRepaired, finalRepaired: r.finalRepaired,
      claimsBound: r.boundClaims, ...cost(calls), attemptsWithoutReservation: r.attempts - calls.length,
      attemptTokens: r.attemptLedger.map(a => ledger.get(a.attempt_id)?.total_tokens ?? null),
      finalRepairReportedTokens: r.finalRepaired ? ledger.get(r.attemptLedger.at(-1)?.attempt_id)?.total_tokens ?? 0 : 0,
      firstFinalRejection: targetVersions.includes(manifest.version)
        && /^服务端校验未通过：INVALID_JSON\b/.test(r.validationFailures[0])
        ? 'INVALID_JSON' : r.validationFailures[0]?.match(/"code":"([A-Z_]+)"/)?.[1],
      modelRequests: r.modelToolRequests.length, toolExecutions: r.toolExecutions,
      receiptReuse: r.receipts.filter(t => t.execution_kind === 'CACHE').length,
      tools: r.receipts.map(t => ({ name: t.tool_name, kind: t.execution_kind,
        excerpts: t.tool_name === 'search_knowledge' ? JSON.parse(t.result_json).references?.flatMap(ref =>
          ref.excerpts.map(({ startLine, endLine, content }) => ({ startLine, endLine, content }))) : undefined })),
      question: r.fixture.question, answer: r.fixture.answer, nextQuestion: r.nextQuestion,
      gap: decision?.gap, evidence: decision?.evidence, reason: decision?.reason,
      action: decision?.action, focus: decision?.focus };
  }));
  const c = rows[0]?.config;
  return { manifest, hashes, prompt: c?.prompt, templateSha256: c?.templateSha256,
    fixedReviewSha256: c?.fixedReviewSha256,
    toolDefinitionsSha256: c?.toolDefinitionsSha256, claimBinding: c?.claimBinding, budgetProfile: c?.budgetProfile,
    total: cost([...ledger.values()]), groups: Object.fromEntries(manifest.freeze.routes.map(route =>
      [route, group(records.filter(r => r.route === route))])),
    committedPairs: manifest.cases.filter(c => records.filter(r => r.id === c.id && ok(r)).length === 2).length,
    records };
}

// Reconstruct from the committed plan rather than accepting a question from an earlier attempt.
const questionSuffix = {
  STATE: '最终会处于什么状态？', COUNT: '最终有多少？', VALUE: '最终会是多少？',
  TIME: '要等到什么时候？', OUTCOME: '会出现什么结果？', IMPACT: '会受到什么影响？',
};
export function checkedQuestionPlan(version, baseline, row) {
  const plan = row?.questionPlan;
  // v4 only captured the new arm. Its three-field plan is the baseline in v5.
  if ((baseline && version === 'project-followup-v4') || row?.route !== 'TOOL' || !ok(row)
      || row.followUpTarget?.mode !== 'TEST_BOUNDARY' || row.evaluation?.decision?.action !== 'FOLLOW_UP') {
    assert(plan == null, 'Unexpected questionPlan outside a committed boundary follow-up');
    return;
  }
  assert(plan && typeof plan === 'object' && !Array.isArray(plan), 'Missing questionPlan');
  const { condition, subject, observable, goal, predicate } = plan;
  const withGoal = version === relationVersion || (version === goalVersion && !baseline);
  const fields = withGoal ? { goal, subject, predicate, condition } : { condition, subject, observable };
  for (const part of Object.values(fields))
    assert(typeof part === 'string' && part && part.trim() === part, 'Invalid questionPlan component');
  if (withGoal) {
    const { title, resume, question, answer } = row.fixture;
    assert(goal.length <= 100 && [title + '\n' + resume, question, answer].some(text => text.includes(goal)),
      'Unverified questionPlan goal');
  } else assert(Object.hasOwn(questionSuffix, observable), 'Unknown questionPlan observable');
  const ending = withGoal ? '是否' + predicate + '？' : questionSuffix[observable];
  assert.equal(row.nextQuestion, `假设${condition}，${subject}${ending}`, 'Committed question differs from questionPlan');
  return fields;
}

// The first answer is the only candidate statement in these one-turn trials.
// A supported manual excerpt alone says nothing about the candidate's implementation.
export function technicalEvidence(row, check) {
  if (!check) return { relation: 'UNASSESSED', answerQuotes: [] };
  assert(['SUPPORTED', 'CONTRADICTED', 'INSUFFICIENT'].includes(check.status));
  assert(typeof check.claim === 'string' && check.claim.trim());
  const answerQuotes = [];
  for (const { sourceId, quote } of check.evidence) {
    assert(typeof quote === 'string' && quote.trim(), 'Empty technical quote');
    if (sourceId === 'answer-1') {
      assert(row.fixture.answer.includes(quote), 'Unverified answer quote');
      answerQuotes.push(quote);
    } else {
      assert(sourceId.startsWith('knowledge/') && row.fixture.material.includes(quote), 'Unverified knowledge quote');
    }
  }
  if (check.status !== 'INSUFFICIENT') assert(check.evidence.length > answerQuotes.length, 'Missing technical source');
  if (check.status === 'CONTRADICTED') assert(answerQuotes.length, 'Missing contradicted statement');
  let relation = check.status;
  if (!ok(row)) relation = 'UNASSESSED';
  else if (relation === 'SUPPORTED' && !answerQuotes.length) relation = 'INSUFFICIENT';
  return { relation, technicalClaim: check.claim, answerQuotes };
}

// Keep only committed questions and auditable counters. Raw prompts, SQL IDs and proxy details stay local.
export function projectEvidence(before, after) {
  const a = report(before), b = report(after);
  assert(projectVersions.includes(a.manifest.version));
  assert.equal(b.manifest.version, a.manifest.version);
  const fixtureSha256 = projectFixtureSha256(a.manifest.version);
  const structured = structuredVersions.includes(a.manifest.version);
  const relations = a.manifest.version === relationVersion;
  assert.equal(a.manifest.before, undefined, 'Expected the baseline first');
  assert(b.manifest.before, 'Expected the updated batch second');
  assert.deepEqual(a.manifest.freeze.routes, ['TOOL']);
  assert.deepEqual(b.manifest.freeze.routes, relations ? ['TOOL'] : routes);
  const old = a.manifest.freeze, current = b.manifest.freeze;
  assert.notEqual(current.sourceTreeSha256, old.sourceTreeSha256);
  assert.deepEqual(old, { ...current, sourceTreeSha256: old.sourceTreeSha256,
    routes: ['TOOL'], execution: 'tool-only' });
  const common = batch => {
    const config = structuredClone(batch.rows[0].config);
    delete config.executionProfile.endpointSha256;
    delete config.claimBinding.templateSha256;
    return config;
  };
  assert.deepEqual(common(before), common(after), 'Only the bound prompt and local endpoint may differ');
  assert.match(a.fixedReviewSha256, /^[a-f0-9]{64}$/);
  for (const batch of [a, b]) assert.match(batch.claimBinding.templateSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(a.claimBinding.templateSha256, b.claimBinding.templateSha256);
  for (const r of b.records) {
    const prior = a.records.find(row => row.id === r.id);
    if (prior.planHash && r.planHash) assert.equal(prior.planHash, r.planHash, 'Plan drift');
  }
  const trace = r => ({ sourceTreeSha256: r.manifest.freeze.sourceTreeSha256,
    claimBindingSha256: r.claimBinding.templateSha256, hashes: r.hashes, maxRequests: r.manifest.maxRequests });
  const select = (records, raw, baseline) => records.map(r => {
    const row = raw.find(x => x.caseId === r.id && x.route === r.route);
    const check = row?.checks?.find(c => c.dimension === 'TECHNICAL_CORRECTNESS');
    for (const rule of row?.checkedRules ?? []) assert(row.fixture.material.includes(rule), 'Unknown rule');
    const target = targetVersions.includes(a.manifest.version) && r.route === 'TOOL' ? row?.followUpTarget : null;
    const projection = relations ? technicalEvidence(row, check) : {};
    if (typeof target?.mode === 'string') projection.targetMode = target.mode;
    if (typeof target?.condition === 'string') {
      assert(target.condition.trim() && row.checkedRules?.some(rule => rule.includes(target.condition)),
        'Target condition is not a contiguous excerpt of a checked rule');
      projection.condition = target.condition;
    }
    if (target && (structured || (!baseline && a.manifest.version === 'project-followup-v3'))) {
      if (typeof target.verified === 'string') {
        assert(target.verified.trim() && row.fixture.answer.includes(target.verified),
          'Target verified quote is not a contiguous excerpt of the answer');
        projection.verified = target.verified;
      }
      if (target.axis != null) {
        assert(['FAILURE', 'CONCURRENCY', 'TRADEOFF', 'CHANGE'].includes(target.axis), 'Unknown boundary axis');
        projection.axis = target.axis;
      }
    }
    if (structured) {
      const plan = checkedQuestionPlan(a.manifest.version, baseline, row);
      if (plan) projection.questionPlan = plan;
    }
    return {
      id: r.id, arm: baseline ? 'TOOL_BEFORE' : r.route, status: r.status, nextQuestion: r.nextQuestion,
      action: r.action, requests: r.requests, reportedTokens: r.reportedTokens, unknownUsage: r.unknownUsage,
      elapsedMs: r.elapsedMs, toolExecutions: r.toolExecutions, actionRepaired: r.actionRepaired,
      finalRepaired: r.finalRepaired, firstFinalRejection: r.firstFinalRejection,
      technicalCheck: check?.status, checkedRules: row?.checkedRules, ...projection,
      error: r.error, planHash: r.planHash, snapshotHash: r.snapshotHash
    };
  });
  return { protocolSha256: a.manifest.planSha256, fixtureSha256, model: current.model, thinking: current.thinking,
    fixedReviewSha256: a.fixedReviewSha256, before: trace(a), after: trace(b),
    groups: { TOOL_BEFORE: a.groups.TOOL, ...b.groups },
    rows: [...select(a.records, before.rows, true), ...select(b.records, after.rows, false)] };
}

// Keep model diagnostics separate from the existing human-only review contract.
export function diagnostics(batch, key, review, ratings) {
  const { manifest, rows } = batch;
  checkPairs(batch);
  summarizeReview(manifest, rows, key, review); // also authenticates the unedited blind texts
  assert.equal(ratings.method, 'AI_BLIND_DIAGNOSTIC');
  assert(ratings.reviewer?.trim());
  const scores = new Map();
  for (const score of ratings.rows) {
    const identity = key.find(k => k.blindId === score.blindId);
    assert(identity && !scores.has(identity.runId));
    assert(dimensions.every(d => Number.isInteger(score[d]) && score[d] >= 1 && score[d] <= 5));
    assert(typeof score.unsupportedCorrection === 'boolean' && typeof score.repeatedQuestion === 'boolean');
    assert(score.notes?.trim());
    scores.set(identity.runId, score);
  }
  const pairs = [], excluded = [];
  for (const { id } of manifest.cases) {
    const both = routes.map(route => rows.find(r => r.caseId === id && r.route === route));
    const reason = both.some(r => !r) ? 'NOT_RUN' : !both.every(ok) ? 'FAILED'
      : both.some(r => !scores.has(r.runId)) ? 'UNSCORED' : null;
    if (reason) { excluded.push({ id, reason }); continue; }
    const [a, b] = both.map(r => scores.get(r.runId));
    pairs.push({ id, FIXED: a.blindId, TOOL: b.blindId,
      delta: Object.fromEntries(dimensions.map(d => [d, b[d] - a[d]])) });
  }
  const means = fn => Object.fromEntries(dimensions.map(d => [d, pairs.length
    ? round2(pairs.reduce((sum, pair) => sum + fn(pair, d), 0) / pairs.length) : null]));
  const rated = rows.filter(r => scores.has(r.runId)).map(r => {
    const { blindId, ...score } = scores.get(r.runId);
    return { id: r.caseId, route: r.route, ...score };
  });
  return { method: ratings.method, reviewer: ratings.reviewer, scored: scores.size, paired: pairs.length,
    means: Object.fromEntries(routes.map(route => [route, means((p, d) =>
      ratings.rows.find(r => r.blindId === p[route])[d])])),
    deltaToolMinusFixed: means((p, d) => p.delta[d]), pairs: pairs.map(({ id, delta }) => ({ id, delta })),
    excluded, rated };
}

// Score both sets before joining by case. A single-sided success counts for agreement only.
export function blindPanel(batch, key, review, a, b) {
  assert.notEqual(a.reviewer, b.reviewer);
  const reports = [a, b].map(sheet => {
    assert.equal(sheet.method, 'AI_BLIND');
    assert.equal(sheet.rows.length, review.rows.length);
    return diagnostics(batch, key, review, { ...sheet, method: 'AI_BLIND_DIAGNOSTIC' });
  });
  const [left, right] = reports;
  const paired = new Set(left.pairs.map(p => p.id));
  const byDimension = fn => Object.fromEntries(dimensions.map(d => [d, fn(d)]));
  const rows = left.rated.map((r, i) => {
    const other = right.rated[i]; // diagnostics always returns the authenticated run order.
    return { id: r.id, route: r.route, paired: paired.has(r.id),
      scores: byDimension(d => [r[d], other[d]]),
      unsupportedCorrection: [r.unsupportedCorrection, other.unsupportedCorrection],
      repeatedQuestion: [r.repeatedQuestion, other.repeatedQuestion] };
  });
  const mean = (route, d) => rows.filter(r => r.paired && r.route === route)
    .reduce((sum, r) => sum + r.scores[d][0] + r.scores[d][1], 0) / (paired.size * 2);
  return { method: 'AI_BLIND', cards: rows.length, paired: paired.size, excluded: left.excluded,
    reviewers: reports.map(({ reviewer, means, deltaToolMinusFixed }) => ({ reviewer, means, deltaToolMinusFixed })),
    agreement: byDimension(d => rows.filter(r => r.scores[d][0] === r.scores[d][1]).length),
    means: Object.fromEntries(routes.map(route => [route, byDimension(d => paired.size ? round2(mean(route, d)) : null)])),
    deltaToolMinusFixed: byDimension(d => paired.size ? round2(mean('TOOL', d) - mean('FIXED', d)) : null), rows };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, id] = process.argv.slice(2);
  const batch = readPairs(id);
  const result = mode === 'projects' ? projectEvidence(readPairs(batch.manifest.before), batch) : report(batch);
  const dir = join(root, 'outputs/agent-pairs', id);
  const read = name => JSON.parse(readFileSync(join(dir, name + '.json')));
  const save = (name, obj) => writeFileSync(join(dir, name + '.json'), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
  if (mode === 'prepare') {
    const { key, review } = prepareReview(batch.manifest, batch.rows);
    save('key', key);
    save('blind-review', review);
    // A separate set of cards makes accidental writes to the human review impossible.
    const { notes, ...rubric } = review.rubric;
    save('ai-cards', { rubric, rows: review.rows.map(({ review, ...visible }) => visible) });
    console.log('Blind cards:', review.rows.length);
  } else if (mode === 'report' || mode === 'projects') {
    console.log(JSON.stringify(result, null, 2));
  } else if (mode === 'human') {
    const review = process.argv[4] === '--published'
      ? JSON.parse(readFileSync(join(root, 'docs/evidence/agent-pairs-v6/blind-review.json')))
      : read('blind-review');
    const summary = summarizeReview(batch.manifest, batch.rows, read('key'), review);
    console.log(JSON.stringify({ humanReviewedRuns: summary.humanReviewedRuns,
      paired: summary.comparisons.find(c => c.partition === batch.manifest.partition && c.baseline === 'FIXED') }, null, 2));
  } else if (mode === 'diagnostic') {
    console.log(JSON.stringify(diagnostics(batch, read('key'), read('blind-review'), read('ai-ratings')), null, 2));
  } else if (mode === 'panel') {
    const published = name => JSON.parse(readFileSync(join(root, 'docs/evidence/agent-pairs-v6', name + '.json')));
    console.log(JSON.stringify(blindPanel(batch, read('key'), published('blind-review'),
      published('blind-ai-a'), published('blind-ai-b')), null, 2));
  } else throw new Error('Use report, projects, prepare, human, diagnostic or panel followed by batch UUID.');
}
