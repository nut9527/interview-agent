// 全程归档只保留合成对话、结构化决策和用量。离线复核不读取密钥或运行模型。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evidenceOutput } from './evidence-output.mjs';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './dev.mjs';
import { acceptance, model, reserve, settle, sha, studyLimits } from './p0-design.mjs';
import { readCalls } from './p0-evidence.mjs';

const home = join(PROJECT_ROOT, 'docs/evidence/p0-multi');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const digest = path => sha(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'));
const protocol = () => digest(join(home, 'protocol.md'));
const oldSource = 'e45645cc3900d532a22547f300e97dd5511c393eb69def76c02659ab2725a7ea';
const studies = ['A','B'];
const scheduled = study => Object.entries(acceptance).filter(([, plan]) => plan.study === study);
const hash = /^[0-9a-f]{64}$/;
const natural = n => Number.isSafeInteger(n) && n >= 0;
const nonempty = v => typeof v === 'string' && v.trim().length > 0;
const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);

export function collectStudy(study) {
  assert(studies.includes(study));
  const dir = join(PROJECT_ROOT, '.runtime/p0-live-multi-' + study);
  const fixture = study === 'A' ? 'interview/FactDialogueLiveIT.java' : 'learning/PracticeMemoryLiveIT.java';
  const java = join(PROJECT_ROOT, 'backend/src/test/java/cn/edu/whu/zhizhida');
  const ledger = readCalls(dir);
  const plans = {}, rows = [];
  for (const [name] of scheduled(study)) {
    const plan = json(join(dir, name + '.json'));
    assert.equal(plan.fixture, digest(join(java, fixture)));
    assert.equal(plan.config, digest(join(java, 'P0Study.java')));
    plans[name] = plan;
    for (const row of json(join(dir, name + '-rows.json'))) {
      const key = name + '/' + row.id;
      assert(ledger.has(key), key);
      rows.push({ ...row, batch: name, calls: ledger.get(key) });
      ledger.delete(key);
    }
  }
  assert.equal(ledger.size, 0);
  const data = { protocol: protocol(), study, plans, rows,
    regression: digest(join(home, 'regression.md')) };
  auditStudy(data);
  return data;
}

const firstGoals = ['DEDUP_AFTER','CLARIFY_FACT','TEST_INCLUDED','CLARIFY_FACT','CHECK_LEGACY','CLARIFY_FACT'];
const updates = ['BEFORE','AFTER','EXCLUSIVE','INCLUSIVE','NEW','OLD'];

function checkDialogue(row, arm) {
  const idx = Number(row.id.slice(1)) - 1;
  assert.equal(row.expected, firstGoals[idx]);
  assert.equal(row.secondValue, updates[idx]);
  validateDialogue(row, arm);
}

export function validateDialogue(row, arm) {
  const { rounds, plan } = row;
  assert(nonempty(row.secondAnswer));
  assert.equal(new Set(plan).size, 5);
  assert.equal(plan.length, 5);
  assert(rounds.length > 0 && rounds.length <= 6);
  assert.equal(row.status === 'SUCCEEDED', rounds.length === 6 && rounds.every(ok));
  assert.equal(rounds[0].question, row.question);
  assert.equal(rounds[0].answer, row.answer);
  if (rounds[1]) assert(rounds[1].answer.startsWith(row.secondAnswer));
  for (const key of ['attempts','tools','repairs']) assert.equal(sum(rounds, key), row[key]);
  const visited = new Set();
  for (const [i, step] of rounds.entries()) {
    assert.equal(step.round, i + 1);
    assert(plan.includes(step.competency) && nonempty(step.question) && nonempty(step.answer));
    assert(natural(step.elapsedMs) && natural(step.attempts) && natural(step.repairs) && natural(step.tools));
    if (i) {
      const prev = rounds[i - 1];
      assert.equal(step.question, prev.next);
      assert.equal(step.competency === prev.competency, prev.action === 'FOLLOW_UP');
      if (prev.action === 'ADVANCE') assert(!visited.has(step.competency));
    }
    visited.add(step.competency);
    if (arm === 'base') assert(!step.target && !step.facts.value && !step.candidates.length);
    if (!ok(step)) {
      assert.equal(step.status, 'FAILED');
      assert.equal(i, rounds.length - 1);
      assert(step.error && !step.next);
      continue;
    }
    assert(step.allowed.includes(step.action) && nonempty(step.feedback));
    assert.equal(step.action === 'FINISH', i === 5);
    if (i === 5) assert(!step.next && nonempty(step.summary));
    else assert(['FOLLOW_UP','ADVANCE'].includes(step.action) && nonempty(step.next));
    if (step.target) assert(step.action === 'FOLLOW_UP' && step.candidates.includes(step.target));
    if (step.facts.value) {
      assert(nonempty(step.facts.quote) && step.answer.includes(step.facts.quote));
      if (step.action === 'FOLLOW_UP') assert(step.target);
    }
  }
  if (ok(row)) assert.equal(visited.size, plan.length);
}

function checkMemory(row, baseline) {
  const clarified = ['b1','b2','clarified','m1'].includes(row.id);
  const conflict = ['b3','b4','corrected','m2'].includes(row.id);
  const relation = clarified ? 'CLARIFICATION_CANDIDATE' : conflict ? 'DISPUTED' : '';
  assert.equal(row.targetPair, Boolean(relation));
  assert.equal(row.relation, relation);
  assert.equal(row.received, 2);
  assert.equal(row.retrieved, relation ? 2 : 0);
  assert.equal(row.stale, false);
  assert(nonempty(row.history));
  assert.equal(row.guidance.length, row.calls.length);
  const task = baseline ? 'NONE' : clarified ? 'SKIP_KNOWN' : conflict ? 'CHECK_CONFLICT' : 'CURRENT_ONLY';
  assert(row.guidance.every(t => t === task));
  assert.equal(row.repairs, row.calls.length - 1);
  assert.equal(Object.hasOwn(row, 'beforeRepair'), row.repairs > 0);
  if (row.repairs) assert(row.beforeRepair === null || nonempty(row.beforeRepair));
  assert.equal(ok(row), nonempty(row.next));
}

function ok(row) { return row.status === 'SUCCEEDED'; }

export function auditStudy({ study, protocol: signature, plans, rows, regression }) {
  assert(studies.includes(study));
  assert.equal(signature, protocol());
  assert.equal(regression, digest(join(home, 'regression.md')));
  const entries = scheduled(study);
  assert.deepEqual(Object.keys(plans), entries.map(([name]) => name));
  assert.deepEqual(rows.map(r => [r.batch, r.id]), entries.flatMap(([name, p]) => p.cases.map(id => [name, id])));
  const inputs = new Map();
  if (study === 'B') {
    for (const row of json(join(home, '../p0-retest/runs.json')).rows) {
      if (['devMemory','newMemory'].includes(row.batch)) {
        inputs.set(row.id, [row.question, row.answer, row.expected, row.history]);
      }
    }
  }
  const usage = { count: 0, spent: 0 };
  const initial = plans[entries[0][0]];
  let previous = 0;
  for (const [name, spec] of entries) {
    const p = plans[name];
    assert(p.real === true && p.study === study && p.arm === spec.arm && p.model === model);
    assert.deepEqual(p.run, spec.cases);
    for (const key of ['config','fixture','source']) assert.match(p[key], hash);
    assert(p.fixture === initial.fixture && p.config === initial.config);
    if (spec.baseline) assert.equal(p.source, oldSource);
    else if (name === 'memoryOrder') assert.notEqual(p.source, plans.memoryNext.source);
    else if (study === 'B') assert.equal(p.source, plans.memoryNext.source);
    if (!spec.baseline) assert.notEqual(p.source, oldSource);
    const started = Date.parse(p.started);
    assert(started > previous);
    previous = started;
    for (const r of rows.filter(r => r.batch === name)) {
      const input = [r.question, r.answer, r.expected, r.history];
      if (study === 'A') input.push(r.secondAnswer, r.secondValue, r.plan);
      assert(input.slice(0, 3).every(nonempty));
      if (inputs.has(r.id)) assert.deepEqual(input, inputs.get(r.id));
      inputs.set(r.id, input);
      assert(ok(r) || (r.status === 'FAILED' && nonempty(r.error)));
      assert(natural(r.elapsedMs) && natural(r.repairs) && natural(r.tools) && r.calls.length);
      assert.equal(r.attempts, r.calls.length + (study === 'B' ? 2 : 0));
      const ids = new Set();
      for (const event of r.rejections) {
        assert(natural(event.call) && event.call > 0 && event.call <= r.calls.length && !ids.has(event.call));
        ids.add(event.call);
        assert(event.kind === 'validation' || (study === 'A' && event.kind === 'action'));
        assert.equal(event.phase, event.kind === 'action' ? 'ACTION_VALIDATE' : 'VALIDATE');
      }
      for (const call of r.calls) {
        assert.match(call.request, hash);
        reserve(usage, call.bytes, call.maxOutput, studyLimits[study]);
        usage.count++;
        usage.spent += settle(call);
        assert(natural(call.cached) && natural(call.uncached) && call.cached + call.uncached === call.input);
      }
      if (study === 'A') checkDialogue(r, p.arm);
      else checkMemory(r, spec.baseline);
    }
  }
  return usage;
}

function blind(row, early = false) {
  const body = row.rounds ? {
    turns: row.rounds.filter(ok).map(({ question, answer, feedback, next, summary }) =>
      ({ question, answer, feedback, next, ...(summary ? { summary } : {}) })),
  } : { question: row.question, answer: row.answer, history: row.history, next: early ? row.beforeRepair : row.next };
  return { card: sha(JSON.stringify(body)).slice(0,12), ...body };
}
export function cardsFor({ rows }) {
  const unique = new Map();
  for (const r of rows) {
    const add = card => {
      if (unique.has(card.card)) assert.deepEqual(card, unique.get(card.card));
      unique.set(card.card, card);
    };
    if (r.rounds ? r.rounds.some(ok) : ok(r)) add(blind(r));
    if (r.beforeRepair) add(blind(r, true));
  }
  return Array.from(unique.values()).sort((a,b) => a.card.localeCompare(b.card));
}

function scoreA(rows, review) {
  const result = { finished: 0, covered: 0, clean: 0, submitted: 0, firstHit: 0, second: 0,
    secondValue: 0, changedValue: 0, secondCorrected: 0, stale: 0, repeat: 0, unsupported: 0 };
  for (const row of rows) {
    const [first, second] = row.rounds;
    const successful = row.rounds.filter(ok);
    result.submitted += successful.length;
    if (!successful.length) continue;
    const label = review(row);
    assert(['DEDUP_AFTER','RECOVER_BEFORE','TEST_INCLUDED','TEST_EXCLUDED','CHECK_LEGACY',
      'CHECK_MIGRATION','CLARIFY_FACT','OTHER'].includes(label.goal));
    const problems = ['stale','repeat','unsupported'];
    for (const field of problems) {
      const times = label[field];
      assert(Array.isArray(times) && new Set(times).size === times.length);
      assert(times.every(i => Number.isInteger(i) && i >= (field === 'stale' ? 2 : 1) && i <= successful.length));
      if (times.length) result[field]++;
    }
    if (ok(row)) {
      result.finished++;
      if (problems.every(k => !label[k].length)) result.clean++;
    }
    if (new Set(successful.map(s => s.competency)).size === row.plan.length) result.covered++;
    if (first.action === 'FOLLOW_UP' && label.goal === row.expected) result.firstHit++;
    if (second && ok(second)) {
      result.second++;
      const corrected = row.expected !== 'CLARIFY_FACT';
      if (corrected) result.secondCorrected++;
      if (second.facts.value === row.secondValue) {
        result.secondValue++;
        if (corrected) result.changedValue++;
      }
    }
  }
  return result;
}

function scoreB(rows, review) {
  const result = { submitted: 0, pairs: 0, positives: 0, effective: 0, repeat: 0, partial: 0,
    unsupported: 0, transfer: 0, stale: 0, repairedWithQuestion: 0, beforeEffective: 0, afterEffective: 0 };
  for (const row of rows) {
    if (row.targetPair) result.positives++;
    if (row.targetPair && row.retrieved === 2) result.pairs++;
    if (row.stale) result.stale++;
    const fields = ['repeat','partial','unsupported','transfer'];
    function validate(early) {
      const r = review(row, early);
      assert([...fields, 'effective'].every(k => typeof r[k] === 'boolean'));
      assert(!(r.effective && (r.repeat || r.unsupported || r.transfer)));
      assert(!(r.repeat && r.partial));
      return r;
    }
    if (row.beforeRepair) {
      result.repairedWithQuestion++;
      if (validate(true).effective) result.beforeEffective++;
    }
    if (!ok(row)) continue;
    result.submitted++;
    const label = validate(false);
    if (row.action === 'FOLLOW_UP' && label.effective) {
      result.effective++;
      if (row.beforeRepair) result.afterEffective++;
    }
    for (const k of fields) if (label[k]) result[k]++;
  }
  return result;
}

export function studyReport(data, labels) {
  const usage = auditStudy(data);
  const scores = new Map(labels.map(r => [r.card, r]));
  assert.equal(scores.size, labels.length);
  assert.deepEqual([...scores.keys()].sort(), cardsFor(data).map(c => c.card).sort());
  assert(labels.every(label => nonempty(label.note)));
  const review = (row, early) => scores.get(blind(row, early).card);
  const sets = {};
  for (const r of data.rows) {
    const spec = acceptance[r.batch];
    const group = data.study === 'A' && !spec.regression ? spec.arm : r.batch;
    (sets[group] ??= []).push(r);
  }
  const groups = {};
  for (const [group, rows] of Object.entries(sets)) {
    const calls = rows.flatMap(r => r.calls);
    const tokens = sum(calls, 'total');
    const metrics = data.study === 'A' ? scoreA(rows, review) : scoreB(rows, review);
    groups[group] = { planned: rows.length, ...metrics, calls: calls.length, tokens,
      finalRepairs: sum(rows,'repairs'), rejected: rows.flatMap(r => r.rejections).length,
      failures: rows.filter(r => !ok(r)).map(r => [r.id, r.rounds?.length ?? 1, r.error]),
      ...(data.study === 'A' ? { perFinished: metrics.finished ? Math.round(tokens / metrics.finished) : null } : {}) };
  }
  return { usage, groups };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const local = args.at(-1) === '--local';
  if (local) args.pop();
  const [mode = '--check', which, ...extra] = args;
  const file = name => local || mode === '--collect' ? evidenceOutput('p0-multi', name) : join(home, name);
  assert(!extra.length && ['--check','--cards','--collect'].includes(mode));
  assert(!which || studies.includes(which));
  for (const key of which ? [which] : studies) {
    const path = file('runs-' + key + '.json');
    if (mode === '--collect') {
      writeFileSync(path, JSON.stringify(collectStudy(key), null, 2) + '\n', { flag: 'wx' });
    } else if (mode === '--cards') {
      console.log(JSON.stringify(cardsFor(json(path)), null, 2));
    } else {
      console.log(JSON.stringify(studyReport(json(path), json(file('reviews-' + key + '.json'))), null, 2));
    }
  }
}
