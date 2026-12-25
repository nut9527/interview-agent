// Offline only. Compare local candidates in memory. Never print claims, answers, prompts, endpoints or run IDs.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const cases = readFileSync(join(root, 'docs/evidence/material-agent/cases.json'));
const goals = readFileSync(join(root, 'docs/evidence/material-agent/order-follow-up-goals-v1.json'));
const { caseId, branches, equivalentSecondAnswer } = JSON.parse(goals);
const opening = JSON.parse(cases).cases.find(item => item.id === caseId).question;
const arms = ['ANALYSIS_OFF', 'ANALYSIS_ON'];
const planned = branches.map(({ answer, ...fields }) => fields);
const count = (rows, predicate) => rows.filter(predicate).length;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const code = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'UNKNOWN';
const version = value => typeof value === 'boolean' || (typeof value === 'string' && /^[\w.-]{1,81}$/.test(value))
  ? value : undefined;
const key = (arm, round, branch) => [arm, round, branch].join('/');
const attempted = row => row.kind === 'TURN';
const committed = row => attempted(row) && row.status === 'SUCCEEDED';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

export function readBatch(path) {
  const dir = realpathSync(path);
  check(dirname(dir) === realpathSync(join(root, 'outputs/material-agent')), 'Expected a local material-agent batch.');
  const hashes = {};
  function read(name) {
    const file = realpathSync(join(dir, name));
    check(dirname(file) === dir, 'Unexpected file outside batch.');
    const raw = readFileSync(file);
    hashes[name] = sha(raw);
    const text = raw.toString('utf8').trim();
    return name.endsWith('.jsonl') ? text.split(/\r?\n/).map(JSON.parse) : JSON.parse(text);
  }
  const candidates = existsSync(join(dir, 'candidates.jsonl')) ? read('candidates.jsonl') : null;
  return { manifest: read('manifest.json'), rows: read(caseId + '.jsonl'), usage: read('usage.jsonl'), hashes, candidates };
}

// The proxy journal is authoritative for paid requests, including failed turns.
// Missing receipts and explicit UNKNOWN receipts both leave the total cost unknown.
export function receipts(usage) {
  const calls = new Map();
  for (const row of usage.slice(1)) {
    const id = row.attemptId;
    check(typeof id === 'string' && id.length > 0, 'Invalid attempt ID.');
    if (row.kind === 'RESERVED') {
      check(!calls.has(id), 'Duplicate reservation.');
      calls.set(id, null);
    } else {
      check(calls.get(id) === null && ['REPORTED', 'UNKNOWN'].includes(row.kind), 'Invalid usage sequence.');
      if (row.kind === 'REPORTED')
        check([row.prompt_tokens, row.completion_tokens, row.total_tokens].every(integer)
          && row.total_tokens === row.prompt_tokens + row.completion_tokens, 'Invalid token receipt.');
      calls.set(id, row);
    }
  }
  return calls;
}

export function cost(calls) {
  const reported = calls.filter(row => row?.kind === 'REPORTED');
  return { requests: calls.length, reportedTokens: reported.reduce((sum, row) => sum + row.total_tokens, 0),
    unknownUsage: calls.length - reported.length };
}

function prepare({ manifest, rows, usage, hashes, candidates }) {
  const start = rows[0], limits = usage[0], config = start.config;
  check(manifest.provider === 'deepseek' && manifest.adaptive === true && manifest.goalPolicy === 'enabled'
    && manifest.partition === 'development' && same(manifest.cases, [caseId]) && same(manifest.arms, arms)
    && manifest.fixtureSha256 === sha(cases) && manifest.goalFixtureSha256 === sha(goals)
    && same(manifest.plannedGoalBranches, planned), 'Expected the complete frozen adaptive order experiment.');
  check(start.kind === 'START' && start.caseId === caseId && same(start.arms, arms) && start.mode === 'MODEL'
    && start.trainingTopic === 'CONCURRENCY' && start.goalPolicyEnabled === true
    && start.goalFixtureSha256 === manifest.goalFixtureSha256, 'Experiment header differs from plan.');
  check(limits.kind === 'LIMITS' && limits.endpoint === 'https://api.deepseek.com/chat/completions'
    && limits.model === config.model.model && version(limits.model) && integer(limits.requests)
    && limits.requests === manifest.maxRequests
    && config.budgetProfile && config.executionProfile && config.loopPolicy, 'Provider or budget mismatch.');
  const calls = receipts(usage);
  check(calls.size <= limits.requests, 'Request limit exceeded.');
  const turns = new Map(), used = new Set();
  for (const row of rows.filter(r => ['TURN', 'TURN_NOT_RUN'].includes(r.kind))) {
    const id = key(row.arm, row.round, row.branch);
    const branch = branches.find(b => b.id === row.branch);
    check(branch && arms.includes(row.arm) && [1, 2].includes(row.round) && !turns.has(id), 'Invalid or duplicate turn.');
    const goal = row.round === 1 ? branch.expectedFirstGoal : branch.expectedSecondGoal;
    check((row.expectedGoalId ?? null) === (goal ?? null) && (goal || !attempted(row)), 'Unexpected target or extra turn.');
    const turn = { ...row, calls: [] };
    turns.set(id, turn);
    if (!attempted(row)) continue;
    check(row.agentVersion === 'interview-agent-v6' && row.route === 'TOOL' && integer(row.elapsedMs)
      && row.answer === (row.round === 1 ? branch.answer : equivalentSecondAnswer), 'Wrong version, timing or answer.');
    const first = turns.get(key(row.arm, 1, row.branch));
    check(row.round === 1 ? row.question === opening : first && committed(first) && row.question === first.nextQuestion,
      'Question does not match the frozen opening or previous committed turn.');
    if (committed(row)) check(row.nextQuestion?.trim()
      && row.goalMatchesExpectation === (row.evaluation?.followUpGoals?.selectedGoalId === goal),
      'Missing question or inconsistent goal result.');
    for (const { attempt_id: attempt } of row.usage) {
      check(attempt && !used.has(attempt), 'Invalid or reused attempt.');
      used.add(attempt);
      if (calls.has(attempt)) turn.calls.push(calls.get(attempt));
    }
  }
  const analysis = rows.find(row => row.kind === 'ANALYSIS')?.data;
  // Each batch generates its own analysis. Ignore generated document IDs when checking text drift.
  const findings = (analysis?.findings ?? []).map(({ kind, left, right, clarification }) => ({
    kind: code(kind), clarification, sides: [left, right].map(s => [s?.version, s?.quote, s?.condition]),
  }));
  const other = [...calls].filter(([id]) => !used.has(id)).map(([, receipt]) => receipt);
  const second = branches.filter(b => b.expectedSecondGoal);
  const outputs = candidates && new Map(candidates.map(c => [c.attemptId, c.choices?.[0]?.content]));
  const summary = {
    hashes, prompt: version(config.prompt), templateSha256: version(config.templateSha256),
    decisionProtocol: version(config.decisionProtocol), citationProtocol: version(config.citationProtocol),
    validator: version(config.validator), claimBinding: version(config.claimBinding?.version ?? config.claimBinding),
    claimTemplateSha256: version(config.claimBinding?.templateSha256),
    evidenceProtocol: version(config.evidenceProtocol),
    analysis: { status: code(analysis?.status), findings: findings.map(f => f.kind),
      textSha256: findings.length ? sha(JSON.stringify(findings)) : null },
    allCalls: cost([...calls.values()]), analysisAndUnattributed: cost(other),
    literalReplay: outputs ? [1, 2].map(round => replay(round, [...turns.values()], outputs)) : null,
    pairedAcrossArms: { planned: second.length,
      bothCommittedThroughRoundTwo: count(second, b => arms.every(arm => committed(turns.get(key(arm, 2, b.id)) ?? {}))) },
  };
  return { turns, summary };
}

function observations(row) {
  return (row.evaluation?.assessment?.detail?.items ?? [])
    .filter(item => item.status === 'OBSERVED' && item.citations?.length);
}

// Exact string comparison measures handoff fidelity only. A paraphrase can be correct,
// and a verbatim claim can still misrepresent its evidence.
function replay(round, turns, outputs) {
  const result = { round, observed: 0, missingCheck: 0, sameClaimText: 0, sameQuotes: 0, locatedInAnswer: 0, allThree: 0 };
  for (const row of turns.filter(t => t.round === round && committed(t))) {
    let checks = [];
    for (const { attempt_id: id } of row.usage) {
      let response;
      try { response = JSON.parse(outputs.get(id)); } catch { continue; }
      if (response?.phase === 'ACTION' && response.action === 'COMPLETE' && Array.isArray(response.checks))
        checks = response.checks;
    }
    for (const item of observations(row)) {
      result.observed++;
      const check = checks.find(c => c.dimension === item.dimension);
      if (!check) result.missingCheck++;
      const evidence = item.citations.map(c =>
        row.evaluation.assessment.detail.evidence.find(e => e.evidenceId === c.evidenceId));
      const literal = check && typeof check.claim === 'string' && check.claim === item.claim.claimText;
      const quotes = Array.isArray(check?.evidence) && same(check.evidence.map(e => e.quote).sort(),
        evidence.map(e => e?.quote).sort());
      const answer = evidence.some(e => e?.sourceType === 'ANSWER_SELF_REPORT'
        && integer(e.offsetStart) && integer(e.offsetEnd) && e.offsetStart < e.offsetEnd
        && e.offsetEnd <= row.answer.length && row.answer.slice(e.offsetStart, e.offsetEnd) === e.quote);
      if (literal) result.sameClaimText++;
      if (quotes) result.sameQuotes++;
      if (answer) result.locatedInAnswer++;
      if (literal && quotes && answer) result.allThree++;
    }
  }
  return result;
}

function turnSummary(row) {
  if (!attempted(row)) return { skipped: code(row.reason) };
  return {
    outcome: committed(row) ? 'SUCCEEDED' : code(row.error),
    actionRepaired: typeof row.actionRepaired === 'boolean' ? row.actionRepaired : null,
    finalRepaired: typeof row.finalRepaired === 'boolean' ? row.finalRepaired : null,
    elapsedMs: row.elapsedMs, ...cost(row.calls), citedObservations: observations(row).length,
  };
}

function stats(rows, goalsEnabled) {
  const runs = rows.filter(attempted), success = runs.filter(committed);
  const firstPass = count(success, r => r.actionRepaired === false && r.finalRepaired === false);
  const afterRepair = count(success, r => r.actionRepaired === true || r.finalRepaired === true);
  const elapsed = runs.map(r => r.elapsedMs).sort((a, b) => a - b);
  const quantile = p => elapsed[Math.ceil(elapsed.length * p) - 1] ?? null;
  const tally = values => Object.fromEntries(Object.entries(Object.groupBy(values, code)).map(([k, v]) => [k, v.length]));
  const usage = cost(runs.flatMap(r => r.calls));
  const missing = runs.reduce((n, r) => n + r.usage.length - r.calls.length, 0);
  const observed = success.map(observations);
  const approved = success.map(r => r.approvedClaimCount).filter(integer);
  return {
    attempted: runs.length, committed: success.length, commitRate: runs.length ? success.length / runs.length : null,
    firstPass, afterRepair, repairUnknown: success.length - firstPass - afterRepair,
    actionRepairScheduled: count(runs, r => r.actionRepaired === true),
    finalRepairScheduled: count(runs, r => r.finalRepaired === true),
    withCitedObservation: count(observed, items => items.length > 0),
    citedObservations: observed.flat().length,
    approvedClaimsOnSuccess: approved.length === success.length ? approved.reduce((a, b) => a + b, 0) : null,
    failures: tally(runs.filter(r => !committed(r)).map(r => r.error)),
    skipped: tally(rows.filter(r => !attempted(r)).map(r => r.reason)),
    goalHits: goalsEnabled ? count(success, r => r.goalMatchesExpectation) : null,
    committedWithGoalState: goalsEnabled ? count(success, r => !!r.evaluation?.followUpGoals) : null,
    elapsedMs: { p50: quantile(0.5), p95: quantile(0.95) },
    ...usage, meanTokensPerAttemptedTurn: runs.length && !usage.unknownUsage && !missing
      ? Math.round(usage.reportedTokens / runs.length) : null,
    dbAttemptsWithoutReservation: missing,
    requestsBeyondTwo: runs.reduce((n, r) => n + Math.max(0, r.calls.length - 2), 0),
  };
}

function controls({ manifest, rows, usage }) {
  // The local proxy uses a random port. Compare the actual upstream endpoint in LIMITS instead.
  const { at, ...limits } = usage[0];
  const { prompt, decisionProtocol, templateSha256, citationProtocol, validator, claimBinding,
    evidenceProtocol, executionProfile, ...fixed } = rows[0].config;
  const { endpointSha256, ...execution } = executionProfile;
  return { manifest, limits, execution, fixed };
}

export function compareBatches(before, after) {
  const a = prepare(before), b = prepare(after);
  check(same(controls(before), controls(after)), 'Inputs, model, policy or budgets differ.');
  const groups = [];
  for (const round of [1, 2]) for (const arm of arms) {
    const ids = branches.filter(branch => round === 1 || branch.expectedSecondGoal).map(branch => branch.id);
    const pairs = ids.map(id => [a.turns.get(key(arm, round, id)), b.turns.get(key(arm, round, id))]);
    check(pairs.every(([x, y]) => x && y), 'Incomplete batch: missing planned turn or explicit skip.');
    const paired = pairs.filter(([x, y]) => attempted(x) && attempted(y));
    groups.push({
      round, arm, planned: pairs.length,
      before: stats(pairs.map(([x]) => x), arm === 'ANALYSIS_ON'),
      after: stats(pairs.map(([, y]) => y), arm === 'ANALYSIS_ON'),
      turns: pairs.map(([x, y]) => ({ branch: x.branch, before: turnSummary(x), after: turnSummary(y) })),
      paired: {
        bothAttempted: paired.length, sameQuestion: count(paired, ([x, y]) => x.question === y.question),
        bothCommitted: count(paired, ([x, y]) => committed(x) && committed(y)),
        gained: paired.filter(([x, y]) => !committed(x) && committed(y)).map(([x]) => x.branch),
        lost: paired.filter(([x, y]) => committed(x) && !committed(y)).map(([x]) => x.branch),
        requestDelta: paired.reduce((n, [x, y]) => n + y.calls.length - x.calls.length, 0),
      },
    });
  }
  const first = data => stats([...data.turns.values()].filter(row => row.round === 1), false);
  return {
    caseId, partition: 'development', agentVersion: 'interview-agent-v6', model: before.usage[0].model,
    maxRequests: before.manifest.maxRequests, fixtureSha256: sha(cases), goalFixtureSha256: sha(goals),
    sameAnalysisText: a.summary.analysis.textSha256 && b.summary.analysis.textSha256
      ? a.summary.analysis.textSha256 === b.summary.analysis.textSha256 : null,
    scope: 'Commit rate and nearest-rank latency include all attempted turns. Goal hits use planned ANALYSIS_ON branches. Paired by arm, round and frozen answer. Requests beyond two include tool loops and retries.',
    before: a.summary, after: b.summary, firstRound: { before: first(a), after: first(b) }, groups,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    check(args.length >= 2, 'Usage: node scripts/summarize-evidence-protocol.mjs <before> <after> [intermediate ...]');
    const [before, after, ...intermediate] = args.map(readBatch);
    const hashes = [before, after, ...intermediate].map(b => b.hashes[caseId + '.jsonl']);
    check(new Set(hashes).size === hashes.length, 'Expected distinct batches.');
    const report = compareBatches(before, after);
    if (intermediate.length) report.intermediate = intermediate.map(batch => {
      const comparison = compareBatches(before, batch);
      return { ...comparison.after, firstRound: comparison.firstRound.after,
        groups: comparison.groups.map(({ arm, round, after }) => ({ arm, round, ...after })) };
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error instanceof SyntaxError || error.code ? 'Cannot read the batch files.' : error.message);
    process.exitCode = 1;
  }
}
