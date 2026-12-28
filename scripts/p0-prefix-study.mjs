import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './dev.mjs';
import { readArchived } from './evidence-archive.mjs';
import { evidenceOutput } from './evidence-output.mjs';
import { model, reserve, settle, sha } from './eval/interview/p0/p0-design.mjs';
import { readCalls } from './p0-evidence.mjs';
import { validateDialogue } from './p0-multi.mjs';
import { cardsFor, reviewScores, validateMemory } from './p0-fidelity.mjs';
import { cacheStats } from './p0-cache-stats.mjs';
import { noHintAttempt, noHintBatches, prefixBatches, prefixLimits, recoveryAttempt, recoveryBatches,
  traceCalls } from './eval/interview/p0/p0-prefix.mjs';

const home = join(PROJECT_ROOT, 'docs/evidence/p0-prefix');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const output = name => evidenceOutput('p0-prefix', name);
const hash = /^[0-9a-f]{64}$/;
const protocol = name => sha(readFileSync(join(home, name + '.md'), 'utf8').replaceAll('\r\n', '\n'));
const snapshot = name => JSON.parse(readArchived('p0-prefix/' + name + '.json.gz'));
const previous = name => name === 'no-hint' ? combine(snapshot('runs'), snapshot('recovery')) : snapshot('runs');

function collect(name) {
  const dir = join(PROJECT_ROOT, '.runtime/p0-live-prefix');
  const ledger = readCalls(dir, { diagnostics:true });
  const data = { plans:{}, rows:[] };
  const keys = [...ledger.keys()];
  const schedule = name === 'no-hint' ? noHintBatches : name === 'recovery' ? recoveryBatches : prefixBatches;
  for (const batch of Object.keys(schedule)) {
    if (!ledger.size) break;
    data.plans[batch] = read(join(dir, batch + '.json'));
    for (const { prefix, ...row } of read(join(dir, batch + '-rows.json'))) {
      // 停发后本地测试驱动可能仍有未出站的题，不能把它们计作真实尝试。
      if (!ledger.size && !prefix.length) break;
      const key = batch + '/' + row.id;
      const usage = ledger.get(key);
      assert(usage, key);
      assert.equal(usage.length, prefix.length);
      const calls = usage.map((call, i) => {
        assert.equal(call.attempt, prefix[i].attempt);
        return { ...call, ...prefix[i] };
      });
      data.rows.push({ ...row, batch, calls });
      ledger.delete(key);
    }
  }
  assert.equal(ledger.size, 0);
  assert.deepEqual(keys, data.rows.map(r => r.batch + '/' + r.id));
  const stopFile = join(dir, 'prefixNoHintRecovery-stop.json');
  if (name === 'no-hint' && existsSync(stopFile)) data.stop = read(stopFile);
  audit(data);
  if (name !== 'runs') {
    // 去掉 JSON 中不会保存的 undefined 字段后逐项对照原件，原失败样本与预占不重复入库。
    const base = previous(name);
    const prior = { plans:{}, rows:data.rows.splice(0, base.rows.length) };
    for (const name of Object.keys(base.plans)) {
      prior.plans[name] = data.plans[name];
      delete data.plans[name];
    }
    assert.deepEqual(JSON.parse(JSON.stringify(prior)), base);
    assert(name === 'no-hint' ? data.plans.prefixNoHintRecovery : data.plans.prefixFinalRecovery);
  }
  writeFileSync(output(name + '.json'), JSON.stringify(data) + '\n', { flag:'wx' });
}

// 预占前拦截的请求不能计入尝试、成本或未决预占。复算当时是否足额，核对其确为下一笔。
function validateStop(stop, rows, order, attempts, budget) {
  assert.deepEqual(Object.keys(stop).sort(), ['attempt','caseId','maxOutputTokens','phase','reason','requestBytes']);
  assert.match(stop.attempt, hash);
  assert(!attempts.has(stop.attempt));
  const last = rows.at(-1);
  assert(!last.calls.at(-1).unknown);
  if (stop.caseId === last.id) {
    assert(last.status !== 'SUCCEEDED');
    const prior = last.ledger.at(-1).phase;
    assert(prior === 'ACTION' ? ['ACTION','FINAL'].includes(stop.phase)
      : prior === 'FINAL' && stop.phase === 'FINAL_REPAIR');
  } else {
    assert.deepEqual(order[rows.length], ['prefixNoHintRecovery', stop.caseId]);
    assert.equal(stop.phase, 'ACTION');
  }
  const check = () => reserve({ count:budget.count, spent:budget.spent + budget.held },
    stop.requestBytes, stop.maxOutputTokens, prefixLimits);
  if (stop.reason === 'BUDGET') assert.throws(check, /P0 study budget exhausted/);
  else {
    assert.equal(stop.reason, 'TLS_PREFLIGHT');
    check();
  }
}

export function audit({ plans, rows, stop }) {
  const recovery = Object.hasOwn(plans, 'prefixFinalRecovery');
  const noHint = Object.hasOwn(plans, 'prefixNoHintRecovery');
  const schedule = Object.entries(noHint ? noHintBatches : recovery ? recoveryBatches : prefixBatches);
  const executed = schedule.slice(0, Object.keys(plans).length);
  // 原无提示批次在首题首次 ACTION 中断，反例没有出站。补跑重新按原顺序核对。
  const order = executed.flatMap(([batch, plan]) =>
    (noHint && batch === 'prefixNoHint' ? plan.cases.slice(0, 1) : plan.cases).map(id => [batch, id]));
  assert.deepEqual(Object.keys(plans), executed.map(([key]) => key));
  assert.deepEqual(rows.map(r => [r.batch, r.id]), order.slice(0, rows.length));
  assert(rows.length && rows.at(-1).batch === executed.at(-1)[0]);
  const budget = { count:0, spent:0, unknown:0, held:0 };
  const attempts = new Set(), inputs = new Map(), templates = new Map();
  let start = 0;
  for (const [batch, spec] of executed) {
    const plan = plans[batch];
    const ref = spec.study === 'A' ? plans.prefixLegacy : plans.prefixHint;
    assert.equal(plan.protocol, protocol('protocol'));
    const resumed = recovery && !['prefixLegacy','prefixFinal'].includes(batch);
    assert.equal(plan.recovery, resumed ? protocol('recovery') : undefined);
    assert.equal(plan.noHintRecovery, batch === 'prefixNoHintRecovery' ? protocol('no-hint-recovery') : undefined);
    assert.equal(plan.real, true);
    assert.equal(plan.model, model);
    assert.equal(plan.thinking, 'disabled');
    assert.deepEqual(plan.limits, prefixLimits);
    assert.deepEqual(plan.run, spec.cases);
    assert(plan.arm === spec.arm && plan.variant === spec.variant && plan.study === spec.study);
    assert(Date.parse(plan.started) > start);
    start = Date.parse(plan.started);
    for (const field of ['fixture','config','source', ...(spec.study === 'A' ? ['driver'] : [])]) {
      assert.match(plan[field], hash);
      assert.equal(plan[field], ['source','config'].includes(field) ? plans.prefixLegacy[field] : ref[field]);
    }
    const layout = spec.variant === 'FINAL_PREFIX' ? spec.variant : 'LEGACY';
    for (const row of rows.filter(r => r.batch === batch)) {
      const input = [row.question,row.answer,row.history,row.expected,row.secondAnswer,row.secondValue,row.plan];
      if (inputs.has(row.id)) assert.deepEqual(input, inputs.get(row.id));
      inputs.set(row.id, input);
      // B 的 Worker 中断后可能仍处于 ACCEPTED。须有未确认回执或后续请求被拦，且没有提交。
      const blocked = stop && row === rows.at(-1) && stop.caseId === row.id;
      const interrupted = spec.study === 'B' && row.status === 'ACCEPTED' && (row.calls.at(-1)?.unknown || blocked);
      assert(interrupted || ['SUCCEEDED','FAILED'].includes(row.status));
      if (interrupted) assert(!row.next && !row.feedback && !row.action && !row.committedReferences);
      if (row.status === 'FAILED') assert(row.error);
      if (batch === 'prefixNoHintRecovery' && row.error === 'MODEL_HTTP_502') {
        assert(blocked || row.calls.at(-1)?.unknown, 'Missing gate stop or upstream failure');
      }
      if (spec.study === 'A') {
        assert.deepEqual([row.topic,row.change,row.expected,row.secondValue], ['ORDER','CORRECTION','DEDUP_AFTER','BEFORE']);
        // Worker 中断时可能停在 ACCEPTED。保留原状态，按未提交的最后一轮验证。
        const rounds = row.rounds.map(step => step.status === 'ACCEPTED' && step.error === 'UNFINISHED'
          ? { ...step, status:'FAILED' } : step);
        validateDialogue({ ...row, rounds }, 'tuned');
      } else {
        validateMemory(row);
        assert.equal(row.lookupHint, row.targetPair && plan.variant === 'HINT');
      }
      const calls = row.calls;
      assert(calls.length && row.answerSources.length === calls.length);
      if (recovery && batch === 'prefixFinal') {
        assert.equal(budget.count, 13);
        assert.equal(calls.length, 1);
        const [prior] = calls;
        assert.equal(prior.attempt, recoveryAttempt);
        assert.equal(prior.unknown, 'TRANSPORT');
        assert.equal(prior.transportCode, 'SELF_SIGNED_CERT_IN_CHAIN');
      }
      if (noHint && batch === 'prefixNoHint') {
        assert.equal(budget.count, 32);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].attempt, noHintAttempt);
        assert.equal(calls[0].unknown, 'TRANSPORT');
        assert.equal(calls[0].phase, 'ACTION');
        assert.equal(row.status, 'ACCEPTED');
      }
      assert.equal(new Set(row.rejections.map(r => r.call)).size, row.rejections.length);
      for (const r of row.rejections) {
        assert(Number.isInteger(r.call) && r.call >= 1 && r.call <= calls.length);
        assert(['action','validation'].includes(r.kind));
        assert(calls[r.call - 1].phase.startsWith(r.kind === 'action' ? 'ACTION' : 'FINAL'));
      }
      for (const step of row.rounds ?? [row]) {
        for (const entry of step.ledger) {
          const key = spec.study + '/' + layout;
          if (!templates.has(key)) templates.set(key, entry.template);
          assert.equal(entry.template, templates.get(key));
        }
      }
      assert.deepEqual(traceCalls(row, calls, layout), calls);
      for (const [i, c] of calls.entries()) {
        assert(!attempts.has(c.attempt));
        attempts.add(c.attempt);
        assert.match(c.request, hash);
        assert.equal(row.answerSources[i], c.phase.startsWith('FINAL'));
        assert.match(c.trace.tools.sha, hash);
        assert(c.trace.bytes <= c.bytes);
        assert.equal(c.trace.parts.reduce((n, p) => {
          assert.match(p.sha, hash);
          assert(Number.isSafeInteger(p.bytes) && p.bytes > 0);
          return n + p.bytes;
        }, 0), c.trace.bytes);
        const held = reserve({ count:budget.count, spent:budget.spent + budget.held }, c.bytes, c.maxOutput, prefixLimits);
        budget.count++;
        if (c.unknown) {
          assert(interrupted || row.status === 'FAILED');
          assert.equal(c, calls.at(-1));
          assert((recovery && batch === 'prefixFinal') || (noHint && batch === 'prefixNoHint') ||
            row === rows.at(-1), 'Request after unknown usage');
          assert([c.input,c.output,c.total,c.cached,c.uncached].every(v => v === undefined));
          budget.held += held;
          budget.unknown++;
        } else budget.spent += settle(c);
      }
    }
  }
  if (stop !== undefined) {
    assert(noHint);
    validateStop(stop, rows, order, attempts, budget);
  } else if (executed.length !== schedule.length || rows.length !== order.length) assert(rows.at(-1).calls.at(-1).unknown);
  return budget;
}

export function report(data, reviews) {
  const budget = audit(data);
  const result = { budget, agreement:{}, ...(data.stop && { stop:data.stop }) };
  for (const study of ['A','B']) {
    const rows = data.rows.filter(r => noHintBatches[r.batch].study === study);
    if (!rows.length) continue;
    const labels = reviews[study].map(list => list.map(({ direction, ...review }) => {
      if (study === 'B') assert(['LOSS','DUPLICATE','ORDER','OTHER'].includes(direction));
      return review;
    }));
    const scores = reviewScores({ study, rows }, labels);
    result.agreement[study] = scores.agreement;
    if (study === 'B') {
      const [left, right] = reviews.B;
      result.agreement.B.direction = left.filter(a => right.some(b => b.card === a.card && b.direction === a.direction)).length;
    }
    const groups = Map.groupBy(rows, r => r.batch);
    if (groups.has('prefixFinalRecovery')) {
      groups.set('prefixFinalAll', [...groups.get('prefixFinal'), ...groups.get('prefixFinalRecovery')]);
    }
    for (const [name, group] of groups) {
      const quality = scores.calculate(group);
      if (study === 'B') {
        const positive = group.find(r => r.targetPair);
        const card = cardsFor({rows:[positive]})[0]?.card;
        const undecided = positive.calls.length === 1 && positive.calls[0].unknown && !positive.asked;
        quality.undecided = Number(Boolean(undecided));
        quality.missing = Number(!undecided && !positive.asked);
        quality.incomplete = Number(positive.asked && !positive.relation);
        // 即使没有查到历史，当前回答也可能触发正确的风险追问。取齐后命中另计。
        quality.riskQuestion = Number(Boolean(card && quality.effectivePositive &&
          reviews.B.every(list => list.find(r => r.card === card).direction === 'LOSS')));
        quality.targeted = Number(Boolean(positive.relation && quality.effectiveWithPair && quality.riskQuestion));
      }
      const calls = group.flatMap(row => row.calls);
      const outcomes = group.map(row => row.status === 'ACCEPTED' ? { ...row, status:'FAILED' } : row);
      result[name] = { quality, reviewers:scores.reviewers(group), rejections:group.flatMap(row => row.rejections).length,
        repairs:calls.filter(c => c.phase.endsWith('_REPAIR')).length,
        cache:cacheStats(outcomes, quality.faithful) };
    }
  }
  return result;
}

function combine(base, delta) {
  assert(!base.stop);
  if (base.plans.prefixFinalRecovery) assert.deepEqual(Object.keys(delta.plans), ['prefixNoHintRecovery']);
  else assert(delta.plans.prefixFinalRecovery && !delta.plans.prefixNoHintRecovery && !delta.stop);
  for (const key of Object.keys(delta.plans)) assert(!Object.hasOwn(base.plans, key));
  return { plans:{ ...base.plans, ...delta.plans }, rows:[...base.rows, ...delta.rows],
    ...(delta.stop !== undefined && { stop:delta.stop }) };
}

function mergeReviews(prior, next) {
  const reviews = {};
  for (const study of ['A','B']) {
    const before = prior[study] ?? [[],[]], after = next[study] ?? [[],[]];
    assert(before.length === 2 && after.length === 2);
    reviews[study] = before.map((list, i) => [...list, ...after[i]]);
  }
  return reviews;
}

export function archived(local = false, through = 'no-hint') {
  const path = name => local ? output(name) : join(home, name);
  let data, reviews;
  for (const name of ['runs', 'recovery', 'no-hint']) {
    const reviewFile = name === 'runs' ? 'reviews.json' : 'reviews-' + name + '.json';
    const present = existsSync(path(name + (local ? '.json' : '.json.gz')));
    assert.equal(present, existsSync(path(reviewFile)));
    assert(present || name !== 'runs');
    if (!present) continue;
    if (name === 'no-hint') assert(data.plans.prefixFinalRecovery);
    const part = local ? read(path(name + '.json')) : snapshot(name);
    const labels = read(path(reviewFile));
    if (local && existsSync(join(home, name + '.json.gz'))) {
      assert.deepEqual(part, snapshot(name));
      assert.deepEqual(labels, read(join(home, reviewFile)));
    }
    data = data ? combine(data, part) : part;
    reviews = reviews ? mergeReviews(reviews, labels) : labels;
    if (name === through) break;
  }
  return { data, reviews };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, ...extra] = process.argv.slice(2);
  assert(!extra.length);
  const command = /^--(collect|cards)(?:-(recovery|no-hint))?$/.exec(flag);
  const name = command?.[2] ?? 'runs';
  if (command?.[1] === 'collect') collect(name);
  else if (command?.[1] === 'cards') {
    const data = read(output(name + '.json'));
    const base = name === 'runs' ? { rows:[] } : previous(name);
    audit(name === 'runs' ? data : combine(base, data));
    const prior = new Set(cardsFor(base).map(r => r.card));
    console.log(JSON.stringify(cardsFor(data).filter(r => !prior.has(r.card)), null, 2));
  } else {
    assert(['--local','--check'].includes(flag));
    const { data, reviews } = archived(flag === '--local');
    console.log(JSON.stringify(report(data, reviews)));
  }
}
