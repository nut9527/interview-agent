// 只读合成数据与本机回执，不启动 Java 或网络。完整绑定另由 paired.mjs --check 验证。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { families, sha } from './claim-study/cases.mjs';
import { transfer } from './claim-study/transfer.mjs';
import { audit, execute, pairs, readRows, reserve, schedule } from './claim-study/paired.mjs';
import { summarize } from './claim-study/report.mjs';
import { model } from './p2-schedule.mjs';

const cases = [...families(), ...transfer()];
const protocol = readFileSync(new URL('../docs/evidence/paired-protocol.md', import.meta.url), 'utf8');

test('independent scenarios have distinct claims and one of each class per context', () => {
  assert.equal(sha(JSON.stringify(transfer())), 'f176e6234dfb48d2be271bacbeb2eb553ed9c5c2a031fefde60d8165462ea5d5');
  assert.equal(new Set(cases.flatMap(c => c.claims.map(k => k.key))).size, 171);
  for (const topic of transfer()) {
    assert.deepEqual(topic.claims.map(c => c.truth).sort(), ['CONTRADICTED', 'INSUFFICIENT', 'SUPPORTED']);
    for (const item of topic.claims) assert.equal(item.key, sha(topic.id + '-' + item.claim).slice(0, 12));
  }
  assert.equal(pairs.length, 24);
  assert.equal(new Set(pairs.map(p => p.key)).size, 21);
});

test('both policies receive the same case with alternating order, preserving original source quotes', () => {
  const { rows, spent } = readRows('review');
  assert.equal(spent, 33733);
  const outcomes = pairs.map(({ key, group }, i) => {
    const topic = cases.find(t => t.claims.some(c => c.key === key));
    const truth = topic.claims.find(c => c.key === key).truth;
    const pair = rows.slice(2 * i, 2 * i + 2);
    if (i % 2) pair.reverse();
    const scores = pair.map((r, j) => {
      assert.equal(r.attemptId, group + '-' + key + '-v' + (j + 2));
      const value = JSON.parse(r.verdict);
      assert(value.citations.length || value.status === 'INSUFFICIENT');
      for (const { sourceId, quote } of value.citations) {
        const source = { E1: topic.answer, E2: topic.rule }[sourceId];
        assert(source && quote.trim() && source.split(quote).length === 2);
      }
      return value.status;
    });
    return { group, truth, v2: scores[0], v3: scores[1] };
  });
  for (const [version, hits, falseAlerts, perGroup] of [
    ['v2', 18, 1, [0, 6, 3, 1, 8]], ['v3', 22, 0, [2, 6, 3, 2, 9]],
  ]) {
    const result = summarize(outcomes, version);
    assert.deepEqual([result.hits, result.falseAlerts, result.invalid], [hits, falseAlerts, 0]);
    const groups = Object.values(Object.groupBy(outcomes, r => r.group));
    assert.deepEqual(groups.map(g => summarize(g, version).hits), perGroup);
  }
});

test('practice keeps the first failed link, the corrected link and an unrelated question separate', async () => {
  const original = await audit('practice'), revised = await audit('practice-focus');
  assert.deepEqual(original.checks.map(c => c.pass), [true, false, true]);
  assert.deepEqual(original.checks.map(c => c.status), ['FILLED', 'MISSING', 'CONFLICT']);
  assert.equal(original.checks[1].linked, false);
  assert.deepEqual(revised.checks.map(c => c.linked), [true, true, true, false]);
  assert(revised.checks.every(c => c.pass && c.valid && c.located));
  assert.equal(original.spent + revised.spent, 2535);
});

test('focused review preserves uncertainty with missing facts and discriminates equal and unequal values', () => {
  const { rows, spent } = readRows('review-focus');
  assert.equal(spent, 5535);
  assert.deepEqual(rows.map(r => JSON.parse(r.verdict).status), [
    'INSUFFICIENT', 'SUPPORTED', 'INSUFFICIENT', 'INSUFFICIENT', 'INSUFFICIENT', 'SUPPORTED', 'CONTRADICTED',
  ]);
  assert.equal(rows[2].attemptId, 'p2-errors-9185207215ec-focus');
  assert.equal(rows[3].attemptId, 'standard-errors-9185207215ec-focus');
  for (const [name, digest] of Object.entries({
    'review-focus': 'c35f3f30268623ac32bcca4f5e1aaa87c5d49eae9b97cfb9966952054b5c7811',
    'practice-focus': '22688fef5b633e6eb26021884204c3e4de4637ccc93e41610e7c96a956eeb061',
  })) assert.equal(sha(readFileSync(new URL('../docs/evidence/paired-' + name + '.jsonl', import.meta.url))), digest);
});

test('before dispatch the remaining budget must cover bytes, wrapper allowance and maximum output', async () => {
  const { plan, tasks } = await schedule('practice');
  const { body } = tasks[0];
  const amount = reserve(plan, body, 0);
  assert.equal(amount, Buffer.byteLength(JSON.stringify(body)) + 512 + 360);
  reserve(plan, body, plan.limit - amount);
  assert.throws(() => reserve(plan, body, plan.limit - amount + 1));
  assert.throws(() => reserve({ ...plan, limit: 50000 }, body, 0));
  assert.throws(() => reserve(plan, { ...body, max_tokens: 361 }, 0));
});

test('transport, unconfirmed usage, missing cache split or failed journal prevent further sends', async () => {
  const batch = await schedule('practice');
  const reply = usage => ({ status: 200, body: Buffer.from(JSON.stringify({ model, usage })) });
  for (const fault of [() => { throw Error('offline'); }, () => reply({}),
    () => reply({ prompt_tokens: 300, completion_tokens: 10, total_tokens: 310 })]) {
    let sent = 0;
    await assert.rejects(execute(batch, () => {}, () => { sent++; return fault(); }));
    assert.equal(sent, 1);
  }
  await assert.rejects(execute(batch, e => {
    if (e.kind === 'RESERVED') throw Error('disk');
  }, () => assert.fail('must not send')), /disk/);
});

test('all four pre-registered ledgers reconcile within the two non-transferable limits', () => {
  let total = 0;
  for (const [source, cap] of [['review', 43000], ['practice', 7000]]) {
    const initial = readRows(source), extra = readRows(source + '-focus');
    for (const batch of [initial, extra]) {
      assert(protocol.includes(batch.plan.fingerprint));
      assert.equal(batch.plan.model, model);
      total += batch.spent;
    }
    assert.equal(initial.plan.limit, cap);
    assert.equal(initial.spent + extra.plan.limit, cap);
    assert(initial.spent + extra.spent <= cap);
  }
  assert.equal(total, 41803);
  assert(total <= 50000);
});
