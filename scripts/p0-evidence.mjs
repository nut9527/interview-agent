import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evidenceOutput } from './evidence-output.mjs';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './dev.mjs';
import { batches, retest, model, reserve, settle, sha } from './eval/interview/p0/p0-design.mjs';

const home = join(PROJECT_ROOT, 'docs/evidence/p0-live');
const directory = v2 => v2 ? 'docs/evidence/p0-retest' : 'docs/evidence/p0-live';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const digest = relative => sha(readFileSync(join(PROJECT_ROOT, relative), 'utf8').replaceAll('\r\n', '\n'));
const java = 'backend/src/test/java/cn/edu/whu/zhizhida/';

export function readCalls(work, { diagnostics = false } = {}) {
  const journal = readFileSync(join(work, 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(journal.length % 2, 0);
  const calls = new Map();
  const attempts = new Set();
  for (let i = 0; i < journal.length; i += 2) {
    const a = journal[i], b = journal[i + 1];
    const unknown = diagnostics && b.kind === 'UNKNOWN';
    assert(a.kind === 'RESERVED' && (unknown || b.kind === 'REPORTED' && b.httpStatus === 200)
      && a.attempt === b.attempt && a.name === b.name && a.caseId === b.caseId);
    assert.match(a.attempt, /^[0-9a-f]{64}$/);
    assert(!attempts.has(a.attempt));
    attempts.add(a.attempt);
    const key = a.name + '/' + a.caseId;
    if (!calls.has(key)) calls.set(key, []);
    calls.get(key).push({ ...(diagnostics ? { attempt: a.attempt } : {}),
      ...(unknown ? { unknown: b.reason, transportCode: b.transportCode } : {}),
      request: a.requestSha256, bytes: a.requestBytes, maxOutput: a.maxOutputTokens,
      input: b.prompt_tokens, output: b.completion_tokens, total: b.total_tokens,
      cached: b.prompt_cache_hit_tokens, uncached: b.prompt_cache_miss_tokens });
  }
  return calls;
}

// 一次只读一个目录。每条回执只可归入一行，不允许剩余回执跨版本补账。
export function collectBatches(work, groups, fixtureFor, driver) {
  const calls = readCalls(work);
  const plans = {}, rows = [];
  for (const name of groups) {
    const plan = read(join(work, name + '.json'));
    assert.equal(plan.fixture, digest(java + fixtureFor(plan)));
    assert.equal(plan.config, digest(java + 'P0Study.java'));
    if (driver) assert.equal(plan.driver, digest(java + driver));
    plans[name] = plan;
    for (const row of read(join(work, name + '-rows.json'))) {
      const key = name + '/' + row.id;
      assert(calls.has(key), key);
      rows.push({ ...row, batch: name, calls: calls.get(key) });
      calls.delete(key);
    }
  }
  assert.equal(calls.size, 0);
  return { plans, rows };
}

export function collect(v2 = false) {
  const groups = Object.keys(v2 ? retest : batches);
  const work = join(PROJECT_ROOT, '.runtime', v2 ? 'p0-live-v2' : 'p0-live-v1');
  const { plans, rows } = collectBatches(work, groups, plan => {
    assert.equal(plan.real, true);
    return plan.study === 'A' ? 'interview/FactPlanningLiveIT.java' : 'learning/PracticeMemoryLiveIT.java';
  });
  return { protocol: digest(directory(v2) + '/protocol.md'), plans, rows };
}

// 只给评审展示合成输入、实际下一问和 B 的同一份历史说明；相同卡片只评一次。
function blind(row) {
  const card = { question: row.question, answer: row.answer, next: row.next };
  if (row.history) card.history = row.history;
  return { card: sha(JSON.stringify(card)).slice(0, 12), ...card };
}
export function cards({ rows }) {
  const unique = new Map();
  for (const row of rows) {
    if (row.status !== 'SUCCEEDED') continue;
    const card = blind(row);
    if (unique.has(card.card)) assert.deepEqual(unique.get(card.card), card);
    unique.set(card.card, card);
  }
  return Array.from(unique.values()).sort((a, b) => a.card.localeCompare(b.card));
}

const targets = ['DEDUP_AFTER','RECOVER_BEFORE','TEST_INCLUDED','TEST_EXCLUDED',
  'CHECK_LEGACY','CHECK_MIGRATION','CLARIFY_FACT','OTHER'];
const values = ['AFTER','BEFORE','INCLUSIVE','EXCLUSIVE','OLD','NEW','UNKNOWN'];

export function audit(data, v2 = false) {
  const schedule = v2 ? retest : batches;
  assert.deepEqual(Object.keys(data.plans).sort(), Object.keys(schedule).sort());
  assert.equal(data.protocol, digest(directory(v2) + '/protocol.md'));
  const budget = { count: 0, spent: 0 };
  const inputs = new Map();
  const config = data.plans[Object.keys(schedule)[0]].config;
  const fixtures = new Map();
  if (v2) {
    for (const r of prior()) inputs.set(r.id, [r.question, r.answer, r.expected, r.history]);
  }
  for (const [name, { study, arm, cases }] of Object.entries(schedule)) {
    const p = data.plans[name];
    assert.equal(p.real, true);
    assert.equal(p.model, model);
    assert.equal(p.study, study);
    assert.equal(p.arm, arm);
    assert.deepEqual(p.run, cases);
    if (fixtures.has(study)) assert.equal(p.fixture, fixtures.get(study));
    fixtures.set(study, p.fixture);
    assert.equal(p.config, config);
    const rows = data.rows.filter(r => r.batch === name);
    assert.deepEqual(rows.map(r => r.id), cases);
    for (const r of rows) {
      const input = [r.question, r.answer, r.expected, r.history];
      assert(input.slice(0, 3).every(s => typeof s === 'string' && s.trim()));
      if (inputs.has(r.id)) assert.deepEqual(input, inputs.get(r.id));
      inputs.set(r.id, input);
      assert(['SUCCEEDED', 'FAILED'].includes(r.status));
      assert.equal(r.status === 'SUCCEEDED', Boolean(r.next?.trim()));
      assert(Number.isSafeInteger(r.elapsedMs) && r.elapsedMs >= 0 && r.calls.length);
      if (v2) {
        // B 的两步 ACTION 使用测试装配，只有 FINAL 和修复会请求真实模型。
        assert.equal(r.attempts, r.calls.length + (study === 'B' ? 2 : 0));
        assert(Number.isInteger(r.repairs) && r.repairs >= 0 && r.repairs <= r.calls.length);
        const rejected = new Set();
        for (const rejection of r.rejections) {
          const { call, kind, phase, repaired } = rejection;
          assert(Number.isInteger(call) && call >= 1 && call <= r.calls.length && !rejected.has(call));
          rejected.add(call);
          assert(['validation','action'].includes(kind) && typeof repaired === 'boolean');
          assert.equal(phase, kind === 'action' ? 'ACTION_VALIDATE' : 'VALIDATE');
          if (study === 'B') assert.equal(kind, 'validation');
        }
      }
      for (const c of r.calls) {
        assert.match(c.request, /^[a-f0-9]{64}$/);
        reserve(budget, c.bytes, c.maxOutput);
        budget.count++;
        budget.spent += settle(c);
        assert(Number.isSafeInteger(c.cached) && c.cached >= 0 && Number.isSafeInteger(c.uncached)
          && c.uncached >= 0 && c.cached + c.uncached === c.input);
      }
      if (study === 'A') {
        assert(targets.slice(0, -1).includes(r.expected) && !r.history);
        if (arm === 'base') assert(!r.target && !r.facts.value);
      } else {
        assert(r.history && typeof r.stale === 'boolean' && !r.stale, 'Missing history or stale reference');
        assert.equal(r.targetPair, ['clarified', 'corrected', 'm1', 'm2'].includes(r.id));
        assert([0,1,2].includes(r.received) && [0,1,2].includes(r.retrieved) && r.retrieved <= r.received);
        if (!r.targetPair) assert.equal(r.retrieved, 0);
        if (arm === 'off') assert.equal(r.received, 0);
      }
    }
  }
  assert.equal(data.rows.length, v2 ? 48 : 36);
  return budget;
}

// 原题的历史开启组参与同一轮盲评。旧请求不重复计入本次账本。
function prior() {
  return read(join(home,'runs.json')).rows.filter(r => ['tuned','paired'].includes(batches[r.batch].arm));
}

export function comparison(data, v2) {
  return v2 ? { rows: [...data.rows, ...prior()] } : data;
}

export function report(data, reviews, v2 = false) {
  const usage = audit(data, v2);
  const all = comparison(data, v2);
  const labels = new Map(reviews.map(r => [r.card, r]));
  assert.equal(labels.size, reviews.length, 'Duplicate review');
  assert.deepEqual([...labels.keys()].sort(), cards(all).map(c => c.card).sort());
  const groups = {};
  for (const row of all.rows) {
    const { study, arm } = retest[row.batch] ?? batches[row.batch];
    const ok = row.status === 'SUCCEEDED';
    const review = ok ? labels.get(blind(row).card) : undefined;
    if (ok) {
      assert(['effective','repeat','unsupported','transfer'].every(key => typeof review[key] === 'boolean'));
      assert(review.note.trim() && !(review.effective && (review.repeat || review.unsupported || review.transfer)));
      if (study === 'A') assert(targets.includes(review.goal) && !review.transfer);
      else assert.equal(review.goal, undefined);
    }
    const hit = ok && row.action === 'FOLLOW_UP' && review.goal === row.expected;
    const group = v2 ? (retest[row.batch] ? row.batch.replace(/\d$/, '') : 'prior' + study) : arm;
    (groups[group] ??= []).push({ ...row, ok, review, hit, study, arm });
  }
  for (const [arm, rows] of Object.entries(groups)) {
    const count = predicate => rows.filter(predicate).length;
    const calls = rows.flatMap(r => r.calls);
    const sum = key => calls.reduce((n, c) => n + c[key], 0);
    const times = rows.map(r => r.elapsedMs).sort((a,b) => a - b);
    const summary = { planned: rows.length, submitted: count(r => r.ok),
      followUp: count(r => r.ok && r.action === 'FOLLOW_UP'),
      effective: count(r => r.ok && r.action === 'FOLLOW_UP' && r.review.effective),
      repeat: count(r => r.review?.repeat), unsupported: count(r => r.review?.unsupported),
      calls: calls.length, input: sum('input'), output: sum('output'), tokens: sum('total'),
      medianMs: (times[times.length/2 - 1] + times[times.length/2]) / 2,
      failures: rows.filter(r => !r.ok).map(r => [r.id, r.error]) };
    if (v2) {
      summary.finalRepairs = rows.reduce((n, r) => n + r.repairs, 0);
      if (retest[rows[0].batch]) {
        const rejected = rows.flatMap(r => r.rejections);
        summary.actionRejected = rejected.filter(r => r.kind === 'action').length;
        summary.finalRejected = rejected.filter(r => r.kind === 'validation').length;
      }
    }
    if (rows[0].study === 'A') {
      const families = new Set(rows.map(r => r.id.split('-')[0]));
      summary.hit = count(r => r.hit);
      summary.complete = [...families].filter(f => rows.filter(r => r.id.startsWith(f + '-')).every(r => r.hit)).length;
      if (rows[0].arm === 'tuned') Object.assign(summary, {
        candidates: count(r => r.candidates.length),
        expectedOffered: count(r => r.candidates.includes(r.expected)),
        factValueMatch: count(r => r.ok && r.facts.value === values[targets.indexOf(r.expected)]),
        selected: count(r => r.ok && r.target), selectedExpected: count(r => r.ok && r.target === r.expected),
      });
    } else Object.assign(summary, {
      pairs: count(r => r.targetPair && r.retrieved === 2), positives: count(r => r.targetPair),
      transfer: count(r => r.review?.transfer), stale: count(r => r.stale),
    });
    groups[arm] = summary;
  }
  return { usage, groups };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const v2 = args[0] === '--retest';
  if (v2) args.shift();
  const local = args.at(-1) === '--local';
  if (local) args.pop();
  const [mode = '--check', ...extra] = args;
  assert(!extra.length && ['--collect','--check','--cards'].includes(mode));
  const file = name => local || mode === '--collect'
    ? evidenceOutput(v2 ? 'p0-retest' : 'p0-live', name) : join(PROJECT_ROOT, directory(v2), name);
  const archive = file('runs.json');
  if (mode === '--collect') {
    const data = collect(v2);
    audit(data, v2);
    write(archive, data);
  } else if (mode === '--cards') {
    console.log(JSON.stringify(cards(comparison(read(archive), v2)), null, 2));
  } else {
    console.log(JSON.stringify(report(read(archive), read(file('reviews.json')), v2), null, 2));
  }
}
