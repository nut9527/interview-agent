// Only synthetic, pinned development cases. Keep labels separate from model observations.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBatch, receipts, cost } from './summarize-evidence-protocol.mjs';

const load = name => readFileSync(new URL('../docs/evidence/material-agent/' + name, import.meta.url));
const hash = source => createHash('sha256').update(source).digest('hex');
const source = load('deep-dive-v1.json'), fixture = JSON.parse(source);
const materials = load('cases.json');
const documents = JSON.parse(materials).cases.find(c => c.id === fixture.natural.materialCase).materials;
const version = 'interview-agent-v6';
const ok = row => row.status === 'SUCCEEDED';
function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

function reviewFor(row, enabled) {
  const review = row.goalReview;
  if (review == null) return undefined;
  const { targetRound, status, quote, offsetStart, offsetEnd, sourceId, sourceVersion } = review;
  requireValid(enabled && ok(row) && row.arm === 'PROJECT' && row.round === 2 && targetRound === 1
    && ['OPEN', 'CLARIFIED', 'DISPUTED'].includes(status), 'Unexpected goal review.');
  if (status === 'OPEN') {
    requireValid(quote === '' && offsetStart === -1 && offsetEnd === -1
      && sourceId == null && sourceVersion == null, 'Open goal cannot have a citation.');
    return { targetRound, status };
  }
  requireValid(typeof quote === 'string' && quote.trim() && quote.length <= 500
    && sourceId === row.sessionId + ':answer:' + row.round && sourceVersion === hash(row.answer)
    && offsetStart >= 0 && row.answer.indexOf(quote) === offsetStart && offsetEnd === offsetStart + quote.length
    && row.answer.lastIndexOf(quote) === offsetStart, 'Goal review does not match the answer.');
  return { targetRound, status, quote, offsetStart, offsetEnd, sourceVersion };
}

export function summarizeDive({ manifest, rows, usage, hashes }) {
  const start = rows[0], config = start.config, limits = usage[0];
  requireValid(manifest.partition === 'development' && manifest.deepDiveSha256 === hash(source)
    && manifest.fixtureSha256 === hash(materials) && start.deepDiveSha256 === manifest.deepDiveSha256
    && manifest.adaptive === true && manifest.projectDeepDive === true && manifest.goalPolicy === 'disabled'
    && start.kind === 'START' && start.goalPolicyEnabled === false && !config.followUpGoalsSha256
    && start.mode === 'MODEL' && manifest.provider === 'deepseek'
    && start.caseId === fixture.natural.materialCase && start.trainingTopic === fixture.natural.trainingTopic
    && (config.projectGoalsSha256 == null || /^[0-9a-f]{64}$/.test(config.projectGoalsSha256))
    && (manifest.routingOnly == null || manifest.routingOnly === !config.projectGoalsSha256)
    && limits.kind === 'LIMITS' && limits.model === config.model.model && limits.requests === manifest.maxRequests,
    'Expected a frozen project run with general routing and the configured budget.');
  const ledger = receipts(usage), used = new Set();
  requireValid(ledger.size <= limits.requests, 'Request budget exceeded.');
  function spend(row) {
    const calls = [];
    for (const { attempt_id: id } of row.usage) {
      requireValid(id && !used.has(id), 'Repeated or missing attempt.');
      used.add(id);
      if (ledger.has(id)) calls.push(ledger.get(id));
    }
    return { ...cost(calls), attemptsWithoutReservation: row.usage.length - calls.length };
  }

  const opening = rows.find(row => row.kind === 'NATURAL_START');
  const analysis = rows.find(row => row.kind === 'ANALYSIS')?.data;
  requireValid(opening && (!ok(opening) || (opening.agentVersion === version && opening.route === 'TOOL'
    && opening.question?.trim() && opening.analysisReady && analysis?.status === 'READY'
    && opening.materialTriggered === false && opening.documents?.length === 2
    && analysis.leftDocumentId !== analysis.rightDocumentId
    && ['left', 'right'].every((side, index) => opening.documents.some(doc =>
      doc.id === analysis[side + 'DocumentId'] && doc.version === analysis[side + 'Version']
      && doc.sha256 === hash(documents[index].text))))), 'Inconsistent natural START.');
  const turns = rows.filter(row => row.kind === 'TURN' || row.kind === 'TURN_NOT_RUN');
  const sessions = new Set();
  function pair(arm, branch, question, answer, supplement, facts) {
    const items = turns.filter(row => row.arm === arm && row.branch === branch);
    requireValid(items.length === 2 && items[0].round === 1 && items[1].round === 2, 'Incomplete branch.');
    const project = arm === 'PROJECT';
    return { arm, branch, turns: items.map((row, i) => {
      const previous = i ? items[0] : project ? null : opening;
      if (row.kind === 'TURN_NOT_RUN') {
        requireValid(previous && !ok(previous) && row.reason && !row.goalReview && !row.nextQuestion
          && !row.evaluation, 'Unexpected skipped turn.');
        return { round: i + 1, status: 'NOT_RUN', reason: row.reason };
      }
      requireValid(row.route === 'TOOL' && row.agentVersion === version && row.totalRounds === 6
        && !row.evaluation?.followUpGoals && (!previous || ok(previous) && row.sessionId === previous.sessionId)
        && row.question === (i ? items[0].nextQuestion : question) && row.answer === (i ? supplement : answer)
        && (project ? row.planSize === 3 && (i || row.followUpBudget === 3) : row.planSize === 1),
        'Question, answer, session, or routing does not match the plan.');
      if (!i) {
        requireValid(row.sessionId && !sessions.has(row.sessionId), 'Reused session between branches.');
        sessions.add(row.sessionId);
      }
      const decision = row.evaluation?.decision;
      if (row.materialTriggered) requireValid(!project && row.materialFindingId
        && analysis.findings.some(f => f.id === row.materialFindingId), 'Unknown material finding.');
      if (ok(row)) requireValid(row.nextQuestion?.trim() && row.allowedActions.includes(decision?.action)
        && decision.focus?.claimToVerify && decision.focus?.expectedEvidence, 'Missing committed decision.');
      else requireValid(!row.evaluation && !row.nextQuestion, 'Failure cannot be counted as a committed question.');
      return {
        round: i + 1, status: row.status, error: row.error, question: row.question, answer: row.answer,
        fixtureFacts: facts && (i ? [...facts.known, ...facts.resolved] : facts.known),
        acceptableGoals: facts && (i ? facts.next : facts.expect),
        budgetBeforeAnswer: row.followUpBudget, allowedActions: row.allowedActions,
        action: decision?.action, competency: row.evaluation?.competencyId, nextCompetency: decision?.nextCompetencyId,
        probe: decision?.probe, evidence: decision?.evidence, gap: decision?.gap, focus: decision?.focus,
        nextQuestion: row.nextQuestion, goalReview: reviewFor(row, !!config.projectGoalsSha256),
        materialTriggered: row.materialTriggered, disposition: row.materialDisposition,
        actionRepaired: row.actionRepaired, finalRepaired: row.finalRepaired, elapsedMs: row.elapsedMs, ...spend(row),
      };
    }) };
  }
  const natural = pair('NATURAL', 'order', opening.question, fixture.natural.answer, fixture.natural.supplement);
  const projects = fixture.topics.flatMap(topic => ['base', 'paraphrase', 'changed'].map(variant => {
    const facts = variant === 'changed' ? topic.changed : topic.base;
    return pair('PROJECT', topic.id + '/' + variant, topic.question,
      variant === 'paraphrase' ? facts.paraphrase : facts.answer, facts.supplement, facts);
  }));
  requireValid(turns.length === 20, 'Unexpected extra turns.');
  const openingCost = spend(opening);
  const remaining = [...ledger].filter(([id]) => !used.has(id)).map(([, receipt]) => receipt);
  const statistics = rows => {
    const attempted = rows.filter(r => r.status !== 'NOT_RUN'), saved = rows.filter(ok);
    const elapsed = attempted.map(r => r.elapsedMs).sort((x, y) => x - y);
    const quantile = p => elapsed[Math.ceil(elapsed.length * p) - 1] ?? null;
    const total = field => attempted.reduce((n, r) => n + r[field], 0);
    return {
      planned: rows.length, attempted: attempted.length, committed: saved.length,
      firstPass: saved.filter(r => r.actionRepaired === false && r.finalRepaired === false).length,
      followUp: saved.filter(r => r.action === 'FOLLOW_UP').length, advance: saved.filter(r => r.action === 'ADVANCE').length,
      requests: total('requests'), reportedTokens: total('reportedTokens'), unknownUsage: total('unknownUsage'),
      p50Ms: quantile(0.50), p95Ms: quantile(0.95),
    };
  };
  const fixed = projects.flatMap(p => p.turns);
  return {
    version, model: limits.model, policy: config.loopPolicy, goalPolicy: manifest.goalPolicy,
    fixtureSha256: manifest.deepDiveSha256, materialsSha256: manifest.fixtureSha256, hashes,
    templateSha256: config.templateSha256, projectGoalsSha256: config.projectGoalsSha256 ?? null,
    claimBinding: config.claimBinding, budgetProfile: config.budgetProfile,
    maxRequests: limits.requests, allCalls: cost([...ledger.values()]), analysisAndUnattributed: cost(remaining),
    projects: { ...statistics(fixed), first: statistics(fixed.filter(r => r.round === 1)),
      second: statistics(fixed.filter(r => r.round === 2)), sessions: projects },
    natural: { analysis: analysis?.status, kinds: analysis?.findings?.map(f => f.kind),
      documents: opening.documents?.map(({ version, sha256 }) => ({ version, sha256 })),
      analysisElapsedMs: analysis?.elapsedMs, analysisTokens: analysis?.totalTokens,
      matchingFindings: opening.matchingFindings, opening: { status: opening.status, error: opening.error,
        question: opening.question, elapsedMs: opening.elapsedMs, materialTriggered: opening.materialTriggered,
        ...openingCost }, ...statistics(natural.turns), turns: natural.turns },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  requireValid(process.argv.length === 3, 'Usage: node scripts/summarize-deep-dive.mjs <batch-directory>');
  console.log(JSON.stringify(summarizeDive(readBatch(process.argv[2])), null, 2));
}
