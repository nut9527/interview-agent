// 在两版均开启相同功能的条件下核对每笔真实请求，再从已提交内容生成匿名卡片。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readArchived } from './evidence-archive.mjs';
import { evidenceOutput } from './evidence-output.mjs';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './dev.mjs';
import { fidelity, fidelityLimits, fidelitySource, model, reserve, settle, sha } from './p0-design.mjs';
import { readCalls } from './p0-evidence.mjs';
import { validateDialogue } from './p0-multi.mjs';

const home = join(PROJECT_ROOT, 'docs/evidence/p0-fidelity');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const digest = path => sha(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'));
const studies = ['A','B','feedback','lookup','scope'];
const regressionOf = { feedback:'A', lookup:'B', scope:'B' };
const regressionProtocol = study => digest(join(home,study === 'scope' ? 'scope.md' : 'regression.md'));
const referenceStudy = study => study === 'scope' ? 'lookup' : regressionOf[study];
const referenceVersion = study => study === 'scope' ? 'lookup' : 'new';
const isDialogue = study => (regressionOf[study] ?? study) === 'A';
const versions = ['old','new'];
const protocol = () => digest(join(home, 'protocol.md'));
const entries = study => Object.entries(fidelity).filter(([, p]) => p.regression ? study === p.version : p.study === study);
const hash = /^[0-9a-f]{64}$/;
const natural = n => Number.isSafeInteger(n) && n >= 0;
const nonempty = v => typeof v === 'string' && v.trim().length > 0;
const ok = row => row.status === 'SUCCEEDED';
const count = (list, fn) => list.filter(fn).length;
const sum = (list, key) => list.reduce((n, row) => n + row[key], 0);

export function collect(study) {
  assert(studies.includes(study));
  const java = join(PROJECT_ROOT, 'backend/src/test/java/cn/edu/whu/zhizhida');
  const fixture = isDialogue(study) ? 'interview/FidelityDialogueLiveIT.java' : 'learning/PracticeMemoryLiveIT.java';
  const plans = {}, rows = [];
  for (const version of regressionOf[study] ? [study] : versions) {
    const dir = join(PROJECT_ROOT, '.runtime/p0-live-faith-' + (regressionOf[study] ?? study) + '-' + version);
    const ledger = readCalls(dir);
    for (const [name, spec] of entries(study)) {
      if (spec.version !== version) continue;
      const plan = read(join(dir, name + '.json'));
      assert.equal(plan.fixture, digest(join(java, fixture)));
      assert.equal(plan.config, digest(join(java, 'P0Study.java')));
      if (isDialogue(study)) assert.equal(plan.driver, digest(join(java, 'interview/FactDialogueLiveIT.java')));
      plans[name] = plan;
      for (const row of read(join(dir, name + '-rows.json'))) {
        const key = name + '/' + row.id;
        assert(ledger.has(key), key);
        rows.push({ ...row, batch: name, calls: ledger.get(key) });
        ledger.delete(key);
      }
    }
    assert.equal(ledger.size, 0);
  }
  const data = { protocol: protocol(), study, plans, rows };
  if (regressionOf[study]) data.regression = regressionProtocol(study);
  audit(data);
  return data;
}

const goals = ['DEDUP_AFTER','RECOVER_BEFORE','TEST_INCLUDED','TEST_EXCLUDED','CHECK_LEGACY','CHECK_MIGRATION'];
const updates = ['BEFORE','AFTER','AFTER','BEFORE','EXCLUSIVE','INCLUSIVE','INCLUSIVE','EXCLUSIVE','NEW','OLD','OLD','NEW'];

function dialogue(r) {
  const i = Number(r.id.slice(1)) - 1;
  assert.equal(r.topic, ['ORDER','BOUNDARY','VERSION'][Math.floor(i / 4)]);
  assert.equal(r.change, i % 2 ? 'SUPPLEMENT' : 'CORRECTION');
  assert.equal(r.expected, i % 2 ? 'CLARIFY_FACT' : goals[i / 2]);
  assert.equal(r.secondValue, updates[i]);
  validateDialogue(r, 'tuned');
}

export function validateMemory(r) {
  const n = Number(r.id.slice(1));
  assert.equal(r.targetPair, n <= 4);
  assert(nonempty(r.history));
  assert.equal(r.stale, false);
  for (const key of ['asked','askedProgress']) assert.equal(typeof r[key], 'boolean');
  assert([r.received, r.retrieved, r.committedReferences].every(natural));
  assert(r.received >= r.retrieved && r.retrieved <= (r.targetPair ? 2 : 0));
  if (!r.asked) assert.equal(r.received, 0);
  if (r.relation) {
    assert.equal(r.retrieved, 2);
    assert.equal(r.relation, n <= 2 ? 'CLARIFICATION_CANDIDATE' : 'DISPUTED');
  }
  assert.equal(ok(r), nonempty(r.next));
  assert.equal(ok(r), nonempty(r.feedback));
  if (ok(r)) assert(['FOLLOW_UP','ADVANCE'].includes(r.action) && r.committedReferences >= r.received);
}

export function audit({ study, plans, rows, protocol: signature, regression }) {
  assert(studies.includes(study));
  assert.equal(signature, protocol());
  const schedule = entries(study);
  assert.deepEqual(Object.keys(plans), schedule.map(([name]) => name));
  assert.deepEqual(rows.map(r => [r.batch,r.id]), schedule.flatMap(([name,p]) => p.cases.map(id => [name,id])));
  const first = plans[schedule[0][0]];
  const inputs = new Map(), usage = {};
  if (regressionOf[study]) {
    assert.equal(regression, regressionProtocol(study));
    const base = archive(referenceStudy(study));
    const initial = base.plans[study === 'scope' ? 'faithLookup' : 'faithnew' + base.study + '1'];
    assert.equal(first.fixture,initial.fixture);
    assert.equal(first.config,initial.config);
    assert.equal(first.driver,initial.driver);
    assert.notEqual(first.source,initial.source);
    for (const r of base.rows.filter(r => fidelity[r.batch].version === referenceVersion(study))) {
      inputs.set(r.id,[r.question,r.answer,r.expected,r.history,r.secondAnswer,r.secondValue,r.plan]);
    }
  }
  for (const [name, spec] of schedule) {
    const plan = plans[name];
    assert(plan.real === true && plan.study === spec.study && plan.arm === spec.arm && plan.model === model);
    assert.deepEqual(plan.run, spec.cases);
    for (const key of ['fixture','config',...(isDialogue(study) ? ['driver'] : [])]) {
      assert.match(plan[key], hash);
      assert.equal(plan[key], first[key]);
    }
    assert.match(plan.source, hash);
    assert.equal(plan.source === fidelitySource, spec.baseline);
    const spent = usage[spec.version] ??= { count: 0, spent: 0, source: plan.source, started: 0 };
    assert.equal(plan.source, spent.source);
    assert(Date.parse(plan.started) > spent.started);
    spent.started = Date.parse(plan.started);
    for (const r of rows.filter(row => row.batch === name)) {
      const input = [r.question,r.answer,r.expected,r.history,r.secondAnswer,r.secondValue,r.plan];
      assert(input.slice(0,3).every(nonempty));
      if (spec.baseline) inputs.set(r.id, input);
      else assert.deepEqual(input, inputs.get(r.id));
      assert(ok(r) || (r.status === 'FAILED' && nonempty(r.error)));
      assert([r.elapsedMs,r.repairs,r.tools].every(natural) && r.calls.length);
      assert.equal(r.attempts, r.calls.length);
      assert.equal(r.answerSources.length, r.attempts);
      assert(r.answerSources.every(v => typeof v === 'boolean' && (!spec.baseline || !v)));
      if (isDialogue(study)) dialogue(r);
      else {
        validateMemory(r);
        if (regressionOf[study]) assert.equal(r.lookupHint,r.targetPair);
      }
      let offset = 0;
      for (const step of r.rounds ?? [r]) {
        offset += step.attempts;
        if (ok(step)) assert.equal(r.answerSources[offset - 1], !spec.baseline);
      }
      const rejected = new Set();
      for (const e of r.rejections) {
        assert(natural(e.call) && e.call > 0 && e.call <= r.calls.length && !rejected.has(e.call));
        rejected.add(e.call);
        assert(['action','validation'].includes(e.kind));
        assert.equal(e.phase, e.kind === 'action' ? 'ACTION_VALIDATE' : 'VALIDATE');
      }
      for (const call of r.calls) {
        assert.match(call.request, hash);
        reserve(spent, call.bytes, call.maxOutput, fidelityLimits[study]);
        spent.count++;
        spent.spent += settle(call);
        assert(natural(call.cached) && natural(call.uncached) && call.cached + call.uncached === call.input);
      }
    }
  }
  return usage;
}

function blind(row) {
  const body = row.rounds ? {
    turns: row.rounds.filter(ok).map(({question,answer,feedback,next,summary}) =>
      ({question,answer,feedback,next,...(summary ? {summary} : {})})),
  } : {question:row.question,answer:row.answer,history:row.history,feedback:row.feedback,next:row.next};
  return {card:sha(JSON.stringify(body)).slice(0,12),...body};
}

export function cardsFor({rows}) {
  const unique = new Map();
  for (const row of rows) {
    if (!ok(row) && !row.rounds?.some(ok)) continue;
    const item = blind(row);
    if (unique.has(item.card)) assert.deepEqual(item, unique.get(item.card));
    unique.set(item.card, item);
  }
  return [...unique.values()].sort((a,b) => a.card.localeCompare(b.card));
}

const issuesA = ['feedback','next','repeat','stale'];
const flagsB = ['feedback','unsupported','effective','partial','repeat','transfer'];
function validateReviews(data, reviews) {
  const cards = cardsFor(data);
  const fields = isDialogue(data.study) ? [...issuesA,'summary','useful','goal'] : flagsB;
  assert.equal(reviews.length, 2);
  const pairs = reviews.map(labels => {
    const index = new Map(labels.map(r => [r.card,r]));
    assert.equal(index.size, labels.length);
    assert.equal(labels.length, cards.length);
    for (const {card,turns} of cards) {
      const score = index.get(card);
      assert(score && nonempty(score.note), card);
      assert.deepEqual(Object.keys(score).sort(), ['card','note',...fields].sort());
      if (turns) {
        for (const key of issuesA) {
          const list = score[key];
          assert(Array.isArray(list) && new Set(list).size === list.length);
          for (const i of list) {
            assert(Number.isInteger(i) && i >= (key === 'stale' ? 2 : 1) && i <= turns.length);
            if (['next','repeat'].includes(key)) assert(turns[i-1].next);
          }
        }
        assert([...goals,'CLARIFY_FACT','OTHER'].includes(score.goal));
        assert(typeof score.summary === 'boolean' && typeof score.useful === 'boolean');
        assert(turns.at(-1).summary || !(score.summary || score.useful));
        assert(score.stale.every(i => score.feedback.includes(i) || score.next.includes(i)
          || (i === 6 && score.summary)));
      } else {
        assert(flagsB.every(k => typeof score[k] === 'boolean'));
        assert(!(score.effective && (score.repeat || score.unsupported || score.transfer)));
        assert(!(score.partial && score.repeat));
      }
    }
    return index;
  });
  const agreement = Object.fromEntries(fields.map(key => [key,count(cards,({card}) => {
    const [a,b] = pairs.map(index => index.get(card)[key]);
    if (Array.isArray(a)) return a.length === b.length && a.every(i => b.includes(i));
    return a === b;
  })]));
  return { pairs, agreement: {cards:cards.length,...agreement} };
}

function scoreA(rows, lookup) {
  const result = { finished:0, covered:0, submitted:0, questions:0, faithful:0, allClean:0,
    firstHit:0, second:0, secondValue:0, corrections:0, changedValue:0,
    feedback:0, summary:0, useful:0, next:0, stale:0, repeat:0, credit:[] };
  for (const row of rows) {
    const success = row.rounds.filter(ok);
    result.submitted += success.length;
    result.questions += count(success,s => Boolean(s.next));
    if (!success.length) continue;
    const scores = lookup(row);
    const [first, second] = success;
    if (first.action === 'FOLLOW_UP' && scores.every(s => s.goal === row.expected)) result.firstHit++;
    const correction = row.change === 'CORRECTION';
    if (second) {
      result.second++;
      if (correction) result.corrections++;
      if (second.facts.value === row.secondValue) {
        result.secondValue++;
        if (correction) result.changedValue++;
      }
    }
    const issues = {};
    for (const key of issuesA) {
      issues[key] = new Set(scores.flatMap(s => s[key])).size;
      result[key] += issues[key];
    }
    if (new Set(success.map(s => s.competency)).size === row.plan.length) result.covered++;
    if (!ok(row)) continue;
    result.finished++;
    if (scores.every(s => s.useful)) result.useful++;
    if (scores.some(s => s.summary)) result.summary++;
    else if (!issues.feedback && !issues.stale) {
      result.faithful++;
      result.credit.push(row.id);
      if (!issues.next) result.allClean++;
    }
  }
  return result;
}

function scoreB(rows, lookup) {
  const result = { submitted:0, positives:0, requested:0, progress:0, paired:0, receipts:0,
    effectiveWithPair:0, requestedNegative:0, effective:0, effectivePositive:0, stale:0,
    feedback:0, unsupported:0, partial:0, repeat:0, transfer:0, credit:[] };
  for (const r of rows) {
    if (r.stale) result.stale++;
    if (r.askedProgress) result.progress++;
    if (r.targetPair) {
      result.positives++;
      if (r.asked) result.requested++;
      if (r.retrieved === 2) result.paired++;
      if (r.relation) result.receipts++;
    } else if (r.asked) result.requestedNegative++;
    if (!ok(r)) continue;
    result.submitted++;
    const scores = lookup(r);
    if (r.action === 'FOLLOW_UP' && scores.every(s => s.effective)) {
      result.credit.push(r.id);
      result.effective++;
      if (r.targetPair) result.effectivePositive++;
      if (r.relation) result.effectiveWithPair++;
    }
    for (const k of flagsB) if (k !== 'effective' && scores.some(s => s[k])) result[k]++;
  }
  return result;
}

// 新评测沿用相同的匿名卡片、双评一致性和质量分母，批次与预算由各自协议核对。
export function reviewScores(data, reviews) {
  const {pairs, agreement} = validateReviews(data,reviews);
  const score = isDialogue(data.study) ? scoreA : scoreB;
  function calculate(rows, labels = pairs) {
    return score(rows, r => labels.map(index => index.get(blind(r).card)));
  }
  return { agreement, calculate, reviewers: rows => pairs.map(index => calculate(rows, [index])) };
}

export function report(data, reviews) {
  const usage = audit(data);
  const {agreement, calculate, reviewers} = reviewScores(data, reviews);
  const result = { agreement };
  for (const version of Object.keys(usage)) {
    const rows = data.rows.filter(r => fidelity[r.batch].version === version);
    const stats = calculate(rows);
    const calls = rows.flatMap(r => r.calls);
    const { count: requests, spent: tokens } = usage[version];
    result[version] = { ...stats, requests,tokens,input:sum(calls,'input'),output:sum(calls,'output'),
      cached:sum(calls,'cached'),repairs:sum(rows,'repairs'),rejections:rows.flatMap(r => r.rejections).length,
      sourcePrompts:count(rows.flatMap(r => r.answerSources), Boolean),
      perFaithful:stats.faithful ? Math.round(tokens / stats.faithful) : null,
      reviewers:reviewers(rows) };
  }
  // 定向回归只与同一批输入的上一版本配对，沿用第一次的盲评。
  const main = referenceStudy(data.study);
  if (main) {
    const base = archive(main);
    const prior = validateReviews(base, reviewsFor(main)).pairs;
    const ids = new Set(data.rows.map(r => r.id));
    const subset = base.rows.filter(r => fidelity[r.batch].version === referenceVersion(data.study) && ids.has(r.id));
    result.reference = calculate(subset, prior);
  }
  const before = main ? result.reference : result.old;
  const after = main ? result[data.study] : result.new;
  result.paired = {
    gained:after.credit.filter(id => !before.credit.includes(id)),
    lost:before.credit.filter(id => !after.credit.includes(id)),
  };
  return result;
}

const cli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const args = cli ? process.argv.slice(2) : [];
const local = args.at(-1) === '--local';
if (local) args.pop();
const output = name => evidenceOutput('p0-fidelity', name);
export const archive = study => local || args[0] === '--collect'
  ? read(output('runs-' + study + '.json'))
  : JSON.parse(readArchived('p0-fidelity/runs-' + study + '.json.gz'));
export const reviewsFor = study => {
  const name = 'reviews-' + study + '.json';
  return read(local ? output(name) : join(home, name));
};
if (cli) {
  const [mode,study,...extra] = args;
  assert(!extra.length);
  if (mode === '--check' && !study) {
    const data = studies.map(archive);
    for (const item of data) console.log(item.study, JSON.stringify(report(item, reviewsFor(item.study))));
    const calls = data.flatMap(d => d.rows.flatMap(r => r.calls));
    console.log('Total', JSON.stringify({requests:calls.length,tokens:sum(calls,'total')}));
    assert.equal(data[2].plans.faithFeedback.source, data[3].plans.faithLookup.source);
    assert.equal(data[0].plans.faithnewA1.source, data[1].plans.faithnewB1.source);
  } else {
    assert(studies.includes(study));
    if (mode === '--collect') {
      writeFileSync(output('runs-' + study + '.json'), JSON.stringify(collect(study),null,2) + '\n', {flag:'wx'});
    } else if (mode === '--check') {
      console.log(study, JSON.stringify(report(archive(study), reviewsFor(study))));
    } else {
      assert.equal(mode,'--cards');
      console.log(JSON.stringify(cardsFor(archive(study)),null,2));
    }
  }
}
