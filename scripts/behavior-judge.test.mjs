import assert from 'node:assert/strict';
import test from 'node:test';
import { auditBehavior, judgeBehavior } from './behavior-judge.mjs';

const sample = n => ({
  label: 'hidden-label-' + n, version: 'hidden-arm', action: 'hidden-action',
  expectedGap: 'hidden-expected', relationMatch: false, review: { note: 'hidden-score' },
  history: [{ question: '原问题', answer: '记不清了', evaluation: 'hidden-result' }],
  status: 'SUCCEEDED', material: '资料' + n, resume: '项目经历',
  question: '由谁完成？', answer: '这个也不确定。', next: '第' + n + '个问题？',
});
const rows = Array.from({ length: 7 }, (_, n) => sample(n));
const usage = { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 };
const readCards = body => JSON.parse(body.messages[1].content).cards;
const answer = content => ({ choices: [{ message: { content } }], usage });
const rating = ({ id, next }) => ({
  id, aligned: true, single: true, grounded: true, repeat: false, note: next,
});
function reply(body, edit = () => {}) {
  const reviews = readCards(body).map(rating).reverse();
  edit(reviews);
  return answer(JSON.stringify({ reviews }));
}

test('only public fields go into fresh contexts, no same-material pairs, output order uses blind IDs', async () => {
  const data = [...rows, { ...sample(1), version: 'hidden-B', next: '另一种问法？' },
    { ...sample(9), status: 'FAILED' }, { ...sample(10), next: null }];
  const seen = [], saved = [];
  const request = async body => {
    seen.push(body);
    return reply(body);
  };
  const result = await judgeBehavior(data, { request, concurrency: 2, onAttempt: e => saved.push(e) });
  assert.ok(seen.length >= 3);
  for (const body of seen) {
    assert.doesNotMatch(JSON.stringify(body), /hidden|relationMatch|FAILED|SUCCEEDED/);
    assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
    const cards = readCards(body);
    assert.ok(cards.length <= 3);
    assert.equal(new Set(cards.map(c => c.material)).size, cards.length);
    for (const card of cards) {
      assert.deepEqual(Object.keys(card).sort(), ['answer','history','id','material','next','question','resume']);
      assert.deepEqual(card.history, [{ question: '原问题', answer: '记不清了' }]);
    }
  }
  assert.equal(result.mapping.length, 8);
  assert.notDeepEqual(result.mapping.map(r => r.index), [0,1,2,3,4,5,6,7]);
  assert.equal(result.summary.skipped, 2);
  assert.equal(result.summary.questionPass, 8);
  assert.equal(result.summary.tokens, seen.length * 125);
  assert.deepEqual(result.ledger, saved);
  assert.deepEqual(result, auditBehavior(data, { ledger: JSON.parse(JSON.stringify(saved)) }));
  assert.deepEqual(result.rows.map(r => r.review?.note),
    [...data.slice(0, 8).map(r => r.next), undefined, undefined]);
  assert.equal(data[0].review.note, 'hidden-score');
});

test('a known-cost malformed response retries only to its cap, with both calls charged', async () => {
  for (const bad of [
    rs => { rs.pop(); }, rs => { rs[0].id = rs[1].id; }, rs => { rs[0].id = 'bogus'; },
    rs => { rs[0].single = 'true'; }, rs => { rs[0].repeat = true; }, rs => { rs[0].note = ''; },
  ]) {
    const r = await judgeBehavior(rows.slice(0, 2), { request: body => reply(body, bad) });
    assert.deepEqual(r.ledger.map(e => e.status), ['INVALID_REVIEW', 'INVALID_REVIEW']);
    assert.equal(r.summary.calls, 2);
    assert.equal(r.summary.retries, 1);
    assert.equal(r.summary.tokens, 250);
    assert.equal(r.summary.exhausted, 2);
    assert.equal(r.summary.reviewed, 0);
    assert.equal(r.summary.pending, 2);
    assert.equal(r.summary.questionPass, 0);
  }
});

test('restore only pending batches and reevaluate by matching IDs even after invalid JSON', async () => {
  const data = rows.slice(0, 3);
  let calls = 0;
  const opts = { seed: 'replicate-b', batchSize: 1, request(body) {
    calls++;
    if (calls === 2) return answer('malformed JSON');
    return reply(body, rs => {
      if (rs[0].note === data[0].next) Object.assign(rs[0], { repeat: true, aligned: false });
    });
  } };
  const r = await judgeBehavior(data, opts);
  assert.equal(r.summary.questionPass, 2);
  assert.equal(r.summary.repeat, 1);
  assert.equal(r.summary.tokens, 4 * 125);
  assert.equal(r.summary.unknownUsage, 0);
  const resumed = await judgeBehavior(data, { ...opts, ledger: r.ledger.slice(0, 2) });
  assert.equal(calls, 6);
  assert.deepEqual(resumed.rows, r.rows);
  assert.deepEqual(resumed.summary, r.summary);
  assert.deepEqual(await judgeBehavior(data, { ...opts, ledger: r.ledger }), r);
  assert.equal(calls, 6);
});

test('unknown usage blocks new requests and is recorded without transport error details', async () => {
  for (const fail of [
    () => { throw new Error('private transport details'); },
    () => ({ choices: [] }),
    body => ({ ...reply(body), usage: { ...usage, total_tokens: 127 } }),
  ]) {
    const ledger = [];
    let calls = 0;
    const opts = { request: body => { calls++; return fail(body); }, onAttempt: e => ledger.push(e) };
    await assert.rejects(judgeBehavior(rows, opts), { code: 'UNKNOWN_USAGE' });
    await assert.rejects(judgeBehavior(rows, { ...opts, ledger }), { code: 'UNKNOWN_USAGE' });
    assert.equal(calls, 1);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].usage, null);
    assert.equal(auditBehavior(rows, { ledger }).summary.unknownUsage, 1);
    assert.doesNotMatch(JSON.stringify(ledger), /private transport/);
  }
});

test('stop on journal failure and still account for in-flight requests on missing usage', async () => {
  let calls = 0;
  await assert.rejects(judgeBehavior(rows, { request: body => { calls++; return reply(body); },
    onAttempt() { throw new Error('local file details'); } }), /Unable to persist/);
  assert.equal(calls, 1);
  const ledger = [];
  await assert.rejects(judgeBehavior(rows, { batchSize: 1, concurrency: 2,
    request: body => (++calls === 2 ? null : reply(body)), onAttempt: e => ledger.push(e) }),
  { code: 'UNKNOWN_USAGE' });
  assert.equal(ledger.length, 2);
  const stats = auditBehavior(rows, { batchSize: 1, ledger }).summary;
  assert.equal(stats.unknownUsage, 1);
  assert.equal(stats.reviewed, 1);
  assert.equal(stats.tokens, 125);
});

test('tampered prompts, mapping, request order, failed tokens and duplicate attempts cannot be replayed', async () => {
  const result = await judgeBehavior(rows, { request: reply });
  const { ledger } = result;
  assert.throws(() => auditBehavior(rows, { seed: 'a different seed', ledger }), /changed/);
  assert.throws(() => auditBehavior([...rows].reverse(), { ledger }), /changed/);
  assert.throws(() => auditBehavior([{ ...rows[0], next: 'tampered' }, ...rows.slice(1)], { ledger }), /changed/);
  assert.throws(() => auditBehavior(rows, { ledger: [...ledger, ledger[0]] }), /attempt/);
  const bad = structuredClone(ledger);
  bad[0].usage.input++;
  assert.throws(() => auditBehavior(rows, { ledger: bad }), /token/);
  assert.throws(() => auditBehavior(rows, { ledger: [{ ...ledger[0], response: 'broken' }] }), /status/);
  assert.throws(() => auditBehavior(rows, { ledger: [{ ...ledger[0], ids: [] }] }), /changed/);
  assert.equal(auditBehavior([], {}).summary.eligible, 0);
});

test('cache receipt validity is independent of token usage and review quality', async () => {
  const splits = [
    [60,40,'REPORTED'], [0,100,'REPORTED'], [100,0,'REPORTED'],
    [undefined,undefined,'MISSING'], [null,100,'MISSING'], [0,undefined,'MISSING'],
    [-1,undefined,'INVALID'], ['0',100,'INVALID'], [1.5,98.5,'INVALID'], [10,89,'INVALID'],
  ];
  const inputs = splits.map((_,i) => sample(i));
  let calls = 0;
  const result = await judgeBehavior(inputs, { batchSize:1, request(body) {
    const [hit,miss] = splits[calls++];
    return { ...reply(body), usage:{...usage,prompt_cache_hit_tokens:hit,prompt_cache_miss_tokens:miss} };
  } });
  assert.equal(calls,splits.length);
  assert.equal(result.summary.reviewed,calls);
  assert.equal(result.summary.tokens,calls*125);
  assert.deepEqual(result.ledger.map(e=>e.usage.cacheStatus),splits.map(s=>s[2]));
  assert.equal(result.summary.cacheHit,160);
  assert.equal(result.summary.cacheMiss,140);
  assert.equal(result.summary.cacheReported,3);
  assert.equal(result.summary.cacheMissing,3);
  assert.equal(result.summary.cacheInvalid,4);
  assert.equal(result.summary.cacheUnclassifiedInput,700);
  for (const {usage:u} of result.ledger.slice(3)) assert(!('hit' in u || 'miss' in u));
  const ledger=structuredClone(result.ledger);
  ledger[0].usage.miss++;
  assert.throws(()=>auditBehavior(inputs,{batchSize:1,ledger}),/cached token/);
  ledger[0].usage.cacheStatus='INVALID';
  assert.throws(()=>auditBehavior(inputs,{batchSize:1,ledger}),/cache status/);
});

test('record each paid retry separately, preserve legacy summaries and classify mixed ledgers', async () => {
  const inputs=rows.slice(0,1);
  let hit=0;
  const result=await judgeBehavior(inputs,{request(body) {
    const response = hit ? reply(body) : answer('invalid');
    const usageFields = { ...usage, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: 100-hit };
    hit=80;
    return {...response,usage:usageFields};
  }});
  assert.equal(result.summary.retries,1);
  assert.equal(result.summary.cacheHit,80);
  assert.equal(result.summary.cacheMiss,120);
  assert.equal(result.summary.cacheReported,2);
  const ledger=structuredClone(result.ledger);
  ledger[0].usage={input:100,output:25,tokens:125};
  const mixed=auditBehavior(inputs,{ledger}).summary;
  assert.equal(mixed.cacheUnclassifiedInput,100);
  assert.equal(mixed.cacheMissing,1);
  assert.equal(mixed.cacheHit,80);
  ledger[1].usage={...ledger[0].usage};
  const legacy=auditBehavior(inputs,{ledger}).summary;
  assert.equal(legacy.tokens,250);
  assert(!('cacheHit' in legacy));
});
