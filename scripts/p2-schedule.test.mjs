import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha } from './claim-study/cases.mjs';
import { archive, cells, checkUsage, design, model, plan, report } from './p2-schedule.mjs';
import { matched } from './p2-history.mjs';
import { execute, reconcile, reserve } from './p2-run.mjs';

const response = (usage = {}) => ({ status: 200, body: Buffer.from(JSON.stringify({
  model, usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600,
    prompt_cache_hit_tokens: 128, prompt_cache_miss_tokens: 372, ...usage },
  choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
})) });

test('two mirrored blocks have disjoint sources and requests, matched class counts and the same unlabelled protocol', () => {
  assert.equal(design.schedule, 'e81eeb23e5ec8bf0075aa65b1fc152c9ea8d4bb365c8b7f44d2bfe36e2f58d3e');
  assert.deepEqual(cells.slice(0, 4).map(c => c.name), cells.slice(4).reverse().map(c => c.name));
  assert.equal(new Set(plan.map(t => t.family)).size, 16);
  assert.equal(new Set(plan.map(t => t.fingerprint)).size, 48);
  for (const { name, tasks, width } of cells) {
    const [a, b] = [...new Set(tasks.map(t => t.topic.id))];
    assert.equal(Number(name.at(-1)), width);
    assert.deepEqual(tasks.map(t => t.topic.id), name.startsWith('mixed') ? [a,b,a,b,a,b] : [a,a,a,b,b,b]);
    for (const id of [a, b]) {
      const group = tasks.filter(t => t.topic.id === id);
      assert.equal(new Set(group.map(t => t.item.truth)).size, 3);
      for (const { body, item, topic } of group) {
        const req = JSON.parse(body);
        const payload = JSON.parse(req.messages[1].content);
        assert.equal(req.messages.length, 2);
        assert.deepEqual(Object.keys(payload), ['dimension', 'sources', 'claim']);
        assert.deepEqual(payload.sources.map(s => s.excerpt), [topic.answer, topic.rule]);
        assert.equal(payload.claim, item.claim);
        assert(!body.includes(item.key));
      }
    }
  }
});

test('prepaid upper bound includes both in-flight bodies, wrappers and outputs', () => {
  const wave = cells[1].tasks.slice(0, 2);
  const [a, b] = reserve(0, wave);
  assert.equal(b, Buffer.byteLength(wave[1].body) + 384 + 512);
  reserve(50000 - a - b, wave);
  assert.throws(() => reserve(50001 - a - b, wave));
  assert.throws(() => reserve(-1, wave));
});

test('out-of-order receipts are joined by id and kept in dispatch order, not completion order', async () => {
  const events = [];
  let count = 0, active = 0, peak = 0, clock = 0;
  const total = await execute(e => events.push(e), async () => {
    peak = Math.max(peak, ++active);
    if (++count === 7) await new Promise(resolve => setImmediate(resolve));
    active--;
    return response();
  }, () => clock++);
  assert.equal(peak, 2);
  assert.equal(total, 28800);
  assert.equal(events.filter(e => e.kind === 'REPORTED')[6].attemptId, plan[7].key);
  const rows = reconcile(events).map((r, i) => ({ ...r, status: plan[i].truth }));
  const summary = report({ design, rows });
  assert.equal(summary.all.tokens, total);
  assert.equal(summary.quality.hits, 48);
  assert.equal(summary.all.sameSourceStartMs.n, 32);
  assert.equal(summary.all.overlaps, 4);
  for (const c of summary.byCondition) {
    assert.equal(c.latencyMs.n, 12);
    assert.equal(c.first.calls, 4);
    assert.equal(c.next.calls, 8);
  }
  assert.throws(() => reconcile(events.slice(0, -1)));
  const bad = structuredClone(events);
  bad.find(e => e.kind === 'REPORTED').total_tokens++;
  assert.throws(() => reconcile(bad));
  assert.throws(() => report({ design, rows: rows.toReversed() }));
  rows[1].start = rows[0].start;
  assert.throws(() => report({ design, rows }), /Wave/);
});

test('stop after unknown or conflicting usage and wait for the already dispatched peer', async () => {
  for (const fail of [() => { throw new Error('network'); }, () => ({ status: 503, body: Buffer.from('') }),
    () => response({ total_tokens: 900 }), () => response({ prompt_cache_miss_tokens: 500 }),
    () => response({ prompt_cache_hit_tokens: undefined })]) {
    let sent = 0;
    const events = [];
    await assert.rejects(execute(row => events.push(row), async () => {
      if (++sent === 7) return fail();
      return response();
    }));
    assert.equal(sent, 8);
    assert.equal(events.filter(e => e.kind === 'RESULT').length, 7);
  }
  assert.throws(() => checkUsage({ input: 1, output: 1, tokens: 2, hit: -1, miss: 2 }));
});

test('a reservation write failure stops dispatch; a deadline cannot start another wave', async () => {
  let count = 0;
  await assert.rejects(execute(e => { if (e.kind === 'RESERVED') throw Error('disk'); },
    () => { count++; return response(); }), /disk/);
  assert.equal(count, 0);
  await assert.rejects(execute(() => {}, () => { count++; return response(); },
    () => count * 211000), /deadline/);
  assert.equal(count, 1);
});

test('frozen receipts, quoted sources, budget, timing and classifications can be rechecked offline', () => {
  const raw = readFileSync(archive, 'utf8').replaceAll('\r\n', '\n');
  assert.equal(sha(raw), '704e67a62004676c694b58b0edf2499896039991a7ea2218c60c5263c64f60b4');
  const data = JSON.parse(raw);
  const { all, quality, byCondition } = report(data);
  let spent = 0, index = 0;
  for (const { width, tasks } of cells) {
    for (let i = 0; i < tasks.length; i += width) {
      const wave = tasks.slice(i, i + width);
      const amounts = reserve(spent, wave);
      for (const [lane, task] of wave.entries()) {
        const row = data.rows[index++];
        assert(row.tokens <= amounts[lane]);
        spent += row.tokens;
        const verdict = JSON.parse(row.verdict);
        assert.equal(verdict.status, row.status);
        const { sources } = JSON.parse(JSON.parse(task.body).messages[1].content);
        assert(verdict.citations.length || row.status === 'INSUFFICIENT');
        for (const { sourceId, quote } of verdict.citations) {
          const source = sources.find(s => s.sourceId === sourceId);
          assert(source && quote.trim() && source.excerpt.split(quote).length === 2);
        }
      }
    }
  }
  assert.equal(spent, all.tokens);
  assert.deepEqual([all.input, all.hit, all.miss, all.output, spent], [24731, 10496, 14235, 3673, 28404]);
  assert.deepEqual([quality.hits, quality.falseAlerts, quality.invalid], [45, 1, 0]);
  assert.deepEqual(byCondition.map(c => [c.name, c.hitPct, c.latencyMs.p95, c.overlaps]), [
    ['grouped-1', 45.83, 1062, 0], ['mixed-2', 41.50, 1095, 0],
    ['grouped-2', 37.11, 1215, 4], ['mixed-1', 45.35, 1151, 0],
  ]);
  assert.throws(() => report({ ...data, rows: data.rows.slice(1) }));
});

test('paired subset exposes both new errors and recoveries and keeps pending sources separate', async () => {
  const { historical, current, changed, byPriorResponse } = await matched();
  assert.deepEqual([historical.n, historical.input, historical.hit, historical.correct], [48, 24731, 5888, 45]);
  assert.equal(current.correct, 45);
  assert.equal(changed.length, 6);
  assert.equal(changed.filter(c => c.before === c.truth).length, 3);
  assert.deepEqual(Object.values(byPriorResponse).map(r => [r.n, r.hit]), [[16, 2048], [2, 256], [30, 8192]]);
});
