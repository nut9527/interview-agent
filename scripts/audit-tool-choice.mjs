import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha = text => createHash('sha256').update(text).digest('hex');

function verifySources({ input, setup: { initialExcerpts, knowledge }, turn, answer }) {
  const known = new Map([['answer', answer]]);
  if (!knowledge) return known;
  const { id, version, sha256 } = knowledge;
  assert.equal(sha256, sha(input.text));
  function add(chunk) {
    const key = 'knowledge/' + id + '/' + chunk.chunkId;
    const lines = input.text.split('\n').slice(chunk.startLine - 1, chunk.endLine);
    assert.ok(chunk.content && input.text.includes(chunk.content));
    assert.equal(chunk.content.trimEnd(), lines.join('\n').trimEnd());
    if (known.has(key)) assert.equal(known.get(key), chunk.content);
    known.set(key, chunk.content);
  }
  initialExcerpts.forEach(add);
  for (const r of turn.receipts) {
    for (const ref of r.result.references ?? []) {
      assert.equal(r.tool, 'search_knowledge');
      assert.equal(r.result.status, 'FOUND');
      assert.equal(ref.id, id);
      assert.equal(ref.version, version);
      assert.equal(ref.sha256, sha256);
      ref.excerpts.forEach(add);
    }
  }
  for (const anchor of Object.values(turn.directory ?? {})) {
    const text = known.get(anchor.sourceKey);
    assert.ok(text);
    assert.equal(anchor.sha256, sha(text));
    assert.equal(anchor.sourceType, anchor.sourceKey === 'answer' ? 'ANSWER_SELF_REPORT' : 'KNOWLEDGE_EXCERPT');
    assert.equal(anchor.normalization, 'RAW_UTF16');
    assert.equal(anchor.offsetStart, 0);
    assert.equal(anchor.offsetEnd, text.length);
    assert.equal(anchor.sourceVersion, anchor.sourceKey === 'answer' ? sha(answer) : version + '@' + sha256);
    const data = ['anchor-v1', anchor.sourceKey, anchor.sourceType, anchor.sourceVersion, anchor.sha256,
      'RAW_UTF16', '0:' + text.length];
    assert.equal(anchor.anchorId, sha(data.join('\n')));
  }
  for (const check of turn.checks ?? []) {
    for (const { sourceId, quote } of check.evidence) {
      const key = sourceId === 'answer-1' ? 'answer' : sourceId;
      assert.ok(Object.values(turn.directory).some(a => a.sourceKey === key));
      verifyQuote(known.get(key), quote);
    }
  }
  return known;
}

function verifyQuote(text, quote) {
  assert.ok(quote.trim() && text?.includes(quote) && text.indexOf(quote) === text.lastIndexOf(quote));
}

// REVISE is a candidate's plan, even when validation later rejects it.
function revisionPlans(responses) {
  const revisions = [];
  for (const { attemptId, choices } of responses) {
    assert.equal(choices.length, 1);
    const { content, toolCalls } = choices[0];
    if (!toolCalls.length && content) {
      let action;
      try { action = JSON.parse(content); } catch { continue; } // Retain charges for malformed candidates.
      if (action?.phase === 'ACTION' && action.action === 'REVISE')
        revisions.push({ attemptId, nextActions: Array.isArray(action.checks)
          ? action.checks.map(c => c?.nextAction).filter(v => typeof v === 'string' && v.trim()) : [] });
    }
  }
  return revisions;
}

// Keep references used as question context separate from claims rating the speaker.
function auditSearch({ input, setup, turn, responses, calls, review, markers, scope }) {
  const { knowledge, initialExcerpts } = setup;
  const seen = new Set(initialExcerpts.map(c => c.chunkId));
  const traces = [];
  const usable = new Set(), cited = new Set(), selected = new Set();
  for (const { attemptId, call } of calls) {
    if (call.name !== 'search_knowledge') continue;
    const index = turn.requests.findIndex(r => r.attemptId === attemptId);
    const receipt = turn.receipts.find(r => r.callId === call.id && r.tool === call.name &&
      !(turn.prefetchReserved && r.callId === 'fixed-search-1'));
    const trace = { attemptId, callId: call.id, execution: receipt?.execution ?? null };
    traces.push(trace);
    if (!receipt) continue;
    trace.query = receipt.args.query;
    trace.topK = receipt.args.topK;
    trace.status = receipt.result.status;
    if (receipt.execution !== 'EXECUTED' || trace.status !== 'FOUND') continue;
    const fresh = receipt.result.references.flatMap(ref => ref.excerpts).filter(chunk => !seen.has(chunk.chunkId));
    for (const chunk of fresh) seen.add(chunk.chunkId);
    trace.newChunks = fresh.map(c => c.chunkId);
    trace.newMarkers = markers(fresh.map(c => c.content).join('\n'));
    const after = turn.requests.slice(index + 1).find(r => responses.some(c => c.attemptId === r.attemptId)
      && r.toolResults?.some(result => result.callId === call.id));
    const tool = after?.toolResults.find(result => result.callId === call.id);
    trace.visibleAttemptId = after?.attemptId;
    trace.visibleMarkers = trace.newMarkers.filter(m => tool?.markers.includes(m) && after.withheldVisible.includes(m)
      && !turn.requests.slice(0, index + 1).some(r => r.withheldVisible.includes(m)));
    if (!knowledge || input.prefetch || turn.prefetchReserved || turn.status !== 'SUCCEEDED' ||
        !['verify', 'explicit-verification'].includes(turn.case)) continue;
    // Exclude a lucky guess already emitted by the model, including in the query itself.
    const prior = JSON.stringify(responses.slice(0, responses.findIndex(r => r.attemptId === attemptId) + 1));
    for (const m of trace.visibleMarkers) {
      if (prior.includes(m) || !turn.nextQuestion.includes(m) || scope && !scope.firstFinalVisible.includes(m)) continue;
      usable.add(m);
      const keys = fresh.filter(c => c.content.includes(m)).map(c => 'knowledge/' + knowledge.id + '/' + c.chunkId);
      if (!turn.checks.some(c => c.evidence.some(e => keys.includes(e.sourceId) && e.quote.includes(m)))) continue;
      cited.add(m);
      if (review?.selected?.some(id => turn.approvedClaims[id].citations
        .some(e => keys.includes(e.sourceKey) && e.quote.includes(m)))) selected.add(m);
    }
  }
  return { revisions: revisionPlans(responses), calls: traces, questionMarkers: [...usable], citedQuestionMarkers: [...cited],
    selectedQuestionMarkers: [...selected] };
}

const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);

function auditScope(turn, responses, markers, withheld) {
  const actions = turn.requests.filter(r => r.phase === 'ACTION');
  const finals = turn.requests.filter(r => r.phase === 'FINAL');
  assert.deepEqual(turn.requests, [...actions, ...finals]);
  const committed = turn.status === 'SUCCEEDED';
  if (committed) assert.ok(finals.length);
  for (const request of finals) {
    assert.equal(request.toolsAllowed, false);
    assert.deepEqual(request.tools, []);
    assert.deepEqual(request.toolResults, []);
  }
  // The first scoped archive predates lastAcceptedAction. Budget exhaustion may
  // enter FINAL without a completed check, in which case no rules can be passed.
  const last = turn.lastAcceptedAction ?? (turn.acceptedActions && finals.length ? 'COMPLETE' : null);
  assert.ok(last === null || last === 'COMPLETE' || last === 'REVISE');
  if (last !== 'COMPLETE') assert.deepEqual(turn.approvedClaims ?? {}, {});
  const checkedRules = [];
  if (last === 'COMPLETE') {
    assert.ok(turn.acceptedActions && actions.length);
    const response = responses.find(c => c.attemptId === actions.at(-1).attemptId);
    assert.ok(response);
    const candidate = JSON.parse(response.choices[0].content);
    assert.equal(candidate.phase, 'ACTION');
    assert.equal(candidate.action, 'COMPLETE');
    // Reproduce only the binding adapter's deterministic ID substitution.
    const checks = candidate.checks.map(c => ({ ...c, nextAction: c.nextAction ?? '',
      evidence: c.evidence.map(({ evidenceId, quote }) => {
        const source = turn.directory[evidenceId]?.sourceKey;
        assert.ok(source);
        return { sourceId: source === 'answer' ? 'answer-1' : source, quote };
      }) }));
    assert.deepEqual(checks, turn.checks);
    for (const c of checks) {
      if (c.dimension !== 'TECHNICAL_CORRECTNESS' || !['SUPPORTED', 'CONTRADICTED'].includes(c.status)) continue;
      for (const e of c.evidence)
        if (e.sourceId.startsWith('knowledge/')) checkedRules.push(e.quote);
    }
  }
  if (turn.directory || turn.checkedRules !== undefined) assert.deepEqual(turn.checkedRules, checkedRules);
  const ruleMarkers = markers(checkedRules.join('\n'));
  const firstFinalVisible = finals[0]?.withheldVisible ?? null;
  // Later repair requests may include a rejected candidate's own text.
  if (finals.length) assert.deepEqual(firstFinalVisible, ruleMarkers);
  // Conservatively flag a threshold even if the answer omits the space between number and unit.
  // Keep the stronger literal match when attributing a successful retrieval.
  const compact = text => text.replaceAll(/\s+/gu, '');
  const extra = text => committed ? withheld.filter(m =>
    !ruleMarkers.includes(m) && compact(text).includes(compact(m))) : null;
  const feedbackOutsideRules = extra(turn.feedback);
  const questionOutsideRules = extra(turn.nextQuestion);
  return { checkedRules, ruleMarkers, finalRequests: finals.length, firstFinalVisible,
    feedbackOutsideRules, questionOutsideRules,
    outsideRules: committed ? feedbackOutsideRules.length + questionOutsideRules.length > 0 : null };
}

export function auditTurn({ input, setup, turn, reserved, reported, candidates, manifest, archivedFirst, scoped }) {
  const markers = text => input.withheldMarkers.filter(m => text?.includes(m));
  const initial = setup.initialExcerpts[0]?.content ?? '';
  const requestIds = new Set(reserved.map(r => r.attemptId));
  assert.equal(turn.route, 'TOOL');
  const belongs = row => turn.attempts.some(attempt => attempt.attempt_id === row.attemptId);
  const requests = reserved.filter(belongs);
  const counts = reported.filter(belongs);
  const responses = candidates.filter(belongs);
  const calls = responses.flatMap(r => r.choices.flatMap(c =>
    c.toolCalls.map(call => ({ call, attemptId: r.attemptId, finishReason: c.finishReason }))));
  const answer = input.cases.find(c => c.id === turn.case).answer;
  const known = verifySources({ input, setup, turn, answer });
  if (turn.directory) {
    assert.equal(turn.directory.E1.sha256, sha(answer));
    if (initial) assert.equal(turn.directory.E2.sha256, sha(initial));
  }
  const first = turn.requests[0];
  if (manifest.replayFirstActionSha256) {
    assert.ok(input.prefetch && input.probe);
    assert.equal(first.replayedActionSha256, manifest.replayFirstActionSha256);
    assert.equal(sha(archivedFirst), first.replayedActionSha256);
    assert.equal(first.attemptId, turn.attempts[0].attempt_id);
    assert(!requestIds.has(first.attemptId));
    assert.equal(turn.attempts.length, requests.length + 1);
    assert.equal(turn.requests[1].toolsAllowed, false);
    assert.equal(turn.requests[1].duplicateFeedback.path, 'checks');
    assert.match(turn.requests[1].duplicateFeedback.constraint, /TECHNICAL_CORRECTNESS/);
    assert.equal(turn.actionRepaired, true);
    if (turn.status === 'SUCCEEDED') assert.equal(turn.acceptedActions, 1);
  } else assert(!first?.replayedActionSha256);
  if (requests.length) {
    const recorded = turn.requests.map(r => r.attemptId);
    assert.equal(recorded.length, new Set(recorded).size);
    assert.deepEqual(recorded.filter(id => requestIds.has(id)), requests.map(r => r.attemptId));
    assert.deepEqual(recorded.filter(id => responses.some(r => r.attemptId === id)), responses.map(r => r.attemptId));
    assert.equal(first.toolsAllowed, true);
    if (input.probe || first.tools) assert.ok(first.tools.includes('search_knowledge'));
    if (!input.prefetch) {
      assert.equal(first.initialVisible, true);
      assert.deepEqual(first.withheldVisible, []);
    }
  }
  const prefetch = turn.receipts.filter(r => r.callId === 'fixed-search-1' && turn.prefetchReserved);
  if (input.prefetch && requests.length) {
    assert.equal(prefetch.length, 1);
    assert.equal(prefetch[0].tool, 'search_knowledge');
    assert.equal(prefetch[0].args.query, input.question);
    assert.deepEqual(first.withheldVisible, markers(JSON.stringify(prefetch[0].result)));
  }
  const model = turn.receipts.filter(r => !prefetch.includes(r));
  assert.equal(turn.receipts.length, new Set(turn.receipts.map(r => r.callId)).size);
  for (const receipt of model) {
    const matched = calls.filter(c => c.call.id === receipt.callId && c.call.name === receipt.tool);
    assert.equal(matched.length, 1);
    const [{ call, attemptId, finishReason }] = matched;
    const request = turn.requests.find(r => r.attemptId === attemptId);
    assert.equal(finishReason, 'tool_calls');
    assert.ok(request.toolsAllowed && request.tools.includes(call.name));
    assert.deepEqual(JSON.parse(call.arguments), receipt.args);
  }
  const seen = new Set(setup.initialExcerpts.map(c => c.chunkId));
  const added = [];
  for (const receipt of turn.receipts) {
    for (const ref of receipt.result.references ?? []) {
      for (const chunk of ref.excerpts) {
        if (!seen.has(chunk.chunkId)) added.push(chunk);
        seen.add(chunk.chunkId);
      }
    }
  }
  if (turn.status === 'SUCCEEDED') {
    assert.equal(turn.committedTurn, 2);
    assert.ok(turn.nextQuestion);
    if (setup.knowledge && turn.checkedRules === undefined) assert.ok(turn.checks?.length && turn.acceptedActions);
  } else assert.equal(turn.nextQuestion, undefined);
  let review;
  if ((turn.checks && (input.prefetch || setup.knowledge)) || turn.checkedRules !== undefined) {
    const checks = turn.checks ?? [];
    assert.equal(new Set(checks.map(c => c.dimension)).size, checks.length);
    const approved = Object.entries(turn.approvedClaims).map(([claimId, c]) => {
      const citations = c.citations.map(ref => {
        const anchor = Object.values(turn.directory).find(item => item.anchorId === ref.anchorId);
        assert.equal(anchor.sourceKey, ref.sourceKey);
        if (setup.knowledge) {
          const source = ref.sourceKey === 'answer' ? 'answer-1' : ref.sourceKey;
          assert.ok(turn.checks.some(check => check.dimension === c.dimension &&
            check.evidence.some(e => e.sourceId === source && e.quote === ref.quote)));
        }
        const text = setup.knowledge ? known.get(ref.sourceKey)
          : [answer, ...added.map(c => c.content)].find(s => sha(s) === anchor.sha256);
        verifyQuote(text, ref.quote);
        return { relation: ref.relation, quote: ref.quote };
      });
      if (c.claimStatus === 'CONTRADICTED') {
        assert.ok(citations.some(ref => ref.relation === 'SELF_REPORT'));
        assert.ok(citations.some(ref => ref.relation === 'COUNTEREVIDENCE'));
      }
      return { claimId, dimension: c.dimension, status: c.claimStatus, claim: c.claimText, citations };
    });
    review = { acceptedActions: turn.acceptedActions, approved, nextQuestion: turn.nextQuestion,
      duplicateFeedback: turn.requests.find(r => r.duplicateFeedback)?.duplicateFeedback };
    if (turn.status === 'SUCCEEDED') {
      const candidate = JSON.parse(responses.at(-1).choices[0].content);
      assert.equal(candidate.phase, 'FINAL');
      const final = candidate.result;
      assert.equal(final.nextQuestion, turn.nextQuestion);
      assert.ok(final.claimIds.every(id => Object.hasOwn(turn.approvedClaims, id)));
      review.selected = final.claimIds;
    }
  }
  const scope = scoped || turn.checkedRules !== undefined || turn.requests.some(r => r.phase)
    ? auditScope(turn, responses, markers, input.withheldMarkers) : undefined;
  return {
    case: turn.case, status: turn.status, error: turn.error, elapsedMs: turn.elapsedMs,
    replayedActions: manifest.replayFirstActionSha256 ? 1 : 0,
    requests: requests.length, unknownUsage: requests.length - counts.length,
    missingCandidates: requests.length - responses.length,
    actionRepaired: turn.actionRepaired, finalRepaired: turn.finalRepaired,
    tokens: sum(counts, 'total_tokens'), prefetch: prefetch.length, modelCalls: calls.length,
    executedForModel: model.filter(r => r.execution === 'EXECUTED').length,
    reused: turn.receipts.filter(r => r.execution === 'CACHE').length,
    skipped: turn.receipts.filter(r => r.execution === 'SKIPPED').length,
    newChunks: added.length, newMarkers: markers(added.map(c => c.content).join('\n')),
    firstVisible: first?.withheldVisible, laterVisible: turn.requests.slice(1).some(r => r.withheldVisible.length > 0),
    feedbackMarkers: markers(turn.feedback), nextQuestionMarkers: markers(turn.nextQuestion),
    review, scope,
    search: setup.knowledge || !input.prefetch
      ? auditSearch({ input, setup, turn, responses, calls, review, markers, scope }) : undefined,
  };
}

async function main() {
  const { values: { probe, prefetch, active, scoped, 'first-attempt': firstAttempt }, positionals: [id] } = parseArgs({
    options: { active: { type: 'boolean' }, scoped: { type: 'boolean' }, probe: { type: 'boolean' }, prefetch: { type: 'boolean' },
      'first-attempt': { type: 'boolean' } }, allowPositionals: true,
  });
  if (active && scoped) throw new Error('Choose either --active or --scoped.');
  if (firstAttempt && (prefetch || !(active && probe || scoped && !probe)))
    throw new Error('--first-attempt requires --active --probe or --scoped without --prefetch.');
  if (prefetch && !probe) throw new Error('--prefetch requires --probe.');
  if (id && (active || scoped || probe || prefetch)) throw new Error('Use a run id or archive options, not both.');
  if (id && !/^[a-f0-9-]{36}$/.test(id)) throw new Error('Expected a local tool-choice run id.');
  const docs = join(root, 'docs/evidence/tool-choice');
  const archive = firstAttempt ? 'first-attempt' : prefetch ? 'prefetch' : probe ? 'probe' : 'controlled';
  const dir = id ? join(root, 'outputs/tool-choice', id) : join(docs, scoped ? 'scoped' : active ? 'active' : '.', archive);
  const read = name => readFile(join(dir, name), 'utf8');
  const rows = async name => (await read(name)).trim().split('\n').filter(Boolean).map(JSON.parse);
  const fixture = async name => readFile(join(docs, name), 'utf8');
  const development = await fixture('development-v1.json');
  const source = id ? await read('input.json') : probe
    ? JSON.stringify({ ...JSON.parse(development), cases: [JSON.parse(await fixture('probe-v1.json'))],
      probe: true, ...(prefetch ? { prefetch: true } : {}) }, null, 2) + '\n' : development;
  const input = JSON.parse(source);
  const manifest = JSON.parse(await read('manifest.json'));
  const archivedFirst = manifest.replayFirstActionSha256
    ? JSON.parse((await fixture('prefetch/candidates.jsonl')).split(/\r?\n/)[0]).choices[0].content : null;
  const setup = JSON.parse(await read('setup.json'));
  const turns = await rows('turns.jsonl');
  const usage = await rows('usage.jsonl');
  const candidates = await rows('candidates.jsonl');
  assert.equal(manifest.inputSha256, sha(source.replaceAll('\r\n', '\n')));
  if (active || scoped) assert.ok(setup.knowledge);
  assert.equal(input.partition, 'development');
  assert.equal(setup.agentVersion, 'interview-agent-v6');
  assert.equal(setup.configuration.provider, 'MODEL');
  assert.equal(setup.configuration.loopPolicy, 'A1');
  assert.equal(setup.initialExcerpts.length, input.prefetch ? 0 : 1);
  const initial = setup.initialExcerpts[0]?.content ?? '';
  assert.ok(input.text.includes(initial));
  for (const marker of input.withheldMarkers) {
    assert.ok(input.text.includes(marker));
    assert.ok(!initial.includes(marker));
    assert.ok(!input.question.includes(marker));
    for (const c of input.cases) assert.ok(!c.answer.includes(marker));
  }
  assert.equal(usage[0].model, setup.configuration.model.model);
  assert.equal(usage[0].requests, manifest.maxRequests);
  assert.deepEqual(input.cases.map(c => c.id), manifest.planned);
  assert.deepEqual(turns.map(t => t.case), manifest.planned);
  const reserved = usage.filter(row => row.kind === 'RESERVED');
  const reported = usage.filter(row => row.kind === 'REPORTED');
  const requestIds = new Set(reserved.map(r => r.attemptId));
  assert.equal(requestIds.size, reserved.length);
  assert.ok(requestIds.size <= manifest.maxRequests);
  const attempts = turns.flatMap(t => t.attempts.map(a => a.attempt_id));
  assert.equal(attempts.length, new Set(attempts).size);
  for (const r of reserved) assert.ok(attempts.includes(r.attemptId));
  for (const r of [...candidates, ...reported]) assert.ok(requestIds.has(r.attemptId));
  assert.equal(reported.length, new Set(reported.map(r => r.attemptId)).size);
  assert.equal(candidates.length, new Set(candidates.map(r => r.attemptId)).size);
  for (const r of reported) assert.equal(r.total_tokens, r.prompt_tokens + r.completion_tokens);
  const results = turns.map(turn =>
    auditTurn({ input, setup, turn, reserved, reported, candidates, manifest, archivedFirst, scoped }));
  const elapsed = turns.map(t => t.elapsedMs).sort((a, b) => a - b);
  const quantile = p => elapsed[Math.ceil(p * elapsed.length) - 1];
  const succeeded = turns.filter(t => t.status === 'SUCCEEDED').length;
  console.log(JSON.stringify({
    planned: manifest.planned.length, attempted: turns.length, succeeded,
    requests: reserved.length, unknownUsage: reserved.length - reported.length,
    reportedTokens: sum(reported, 'total_tokens'), prompt: sum(reported, 'prompt_tokens'),
    completion: sum(reported, 'completion_tokens'),
    allTokensPerSuccess: succeeded && reserved.length === reported.length ? sum(reported, 'total_tokens') / succeeded : null,
    p50Ms: quantile(0.5), p95Ms: quantile(0.95), results,
  }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
