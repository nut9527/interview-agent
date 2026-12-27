// P2 只变发送顺序和并发。沿用 v2 合成来源，在实验请求中把同一来源放在变化的主张前。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { families, sha } from './claim-study/cases.mjs';
import { load } from './claim-study/bridge.mjs';
import { summarize } from './claim-study/report.mjs';

export const model = 'deepseek-flash';
export const cap = 50000;
export const archive = new URL('../docs/evidence/p2-calls.json', import.meta.url);
const v2 = load('v2');
const topics = families();
const digest = obj => sha(JSON.stringify(obj));
const statuses = ['SUPPORTED', 'CONTRADICTED', 'INSUFFICIENT'];

// 可只用 Node 复算。发送前还须由 ClaimStudy.java 对全部 162 条重新绑定核对。
function sources({ answer, rule }) {
  return [
    { sourceId: 'E1', kind: 'ANSWER_SELF_REPORT', version: sha(answer), quote: answer, excerpt: answer },
    { sourceId: 'E2', kind: 'KNOWLEDGE_EXCERPT', version: '1', quote: rule, excerpt: rule },
  ];
}
const dimension = 'TECHNICAL_CORRECTNESS';
assert.equal(digest(topics), v2.topicsSha256);
assert.equal(digest(topics.flatMap(t => t.claims.map(({ key, claim }) => ({
  key, body: JSON.stringify({ dimension, claim, sources: sources(t) }),
})))), v2.responsesSha256);

function request(topic, claim) {
  return JSON.stringify({
    model, messages: [{ role: 'system', content: v2.system },
      { role: 'user', content: JSON.stringify({ dimension, sources: sources(topic), claim }) }],
    temperature: 0, thinking: { type: 'disabled' }, stream: false,
    response_format: { type: 'json_object' }, max_tokens: 384,
  });
}

// 两批各八个情境，按原文总长配对。每个来源只进一个条件，选三种真值各一条。
const blocks = [
  [[4, 6], [1, 2], [7, 8], [3, 5]],
  [[13, 16], [11, 14], [9, 10], [15, 12]],
];
const conditions = ['grouped-1', 'mixed-2', 'grouped-2', 'mixed-1'];
export const cells = blocks.flatMap((pairs, block) => pairs.map((pair, index) => {
  const name = conditions[block ? 3 - index : index];
  const width = Number(name.at(-1));
  const lanes = pair.map((number, side) => {
    const topic = topics[number - 1];
    return statuses.map((_, i) => {
      const truth = statuses[(i + side + 2 * block) % 3];
      const item = topic.claims.filter(c => c.truth === truth)[side];
      const body = request(topic, item.claim);
      return { topic, item, body, fingerprint: sha(body) };
    });
  });
  const tasks = name.startsWith('grouped') ? lanes.flat() : lanes[0].flatMap((a, i) => [a, lanes[1][i]]);
  return { name, width, tasks };
}));

export const plan = cells.flatMap(({ name, width, tasks }, cell) => tasks.map(({ topic, item, fingerprint }, i) => ({
  cell, name, wave: Math.floor(i / width), family: topic.id, key: item.key, fingerprint, truth: item.truth,
})));
assert.equal(plan.length, 48);
for (const field of ['key', 'fingerprint']) assert.equal(new Set(plan.map(x => x[field])).size, plan.length);
export const design = {
  model, policy: v2.policy, prompt: sha(v2.system), topics: v2.topicsSha256,
  schedule: digest(plan), calls: plan.length, cap, warmups: 0, retries: 0,
};

export function checkUsage(u) {
  assert(u && ['input', 'output', 'tokens', 'hit', 'miss'].every(k => Number.isSafeInteger(u[k]) && u[k] >= 0));
  assert(u.input > 0 && u.input + u.output === u.tokens && u.output <= 384);
  assert.equal(u.input, u.hit + u.miss);
}

const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
function times(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const rank = q => sorted.length ? sorted[Math.ceil(q * sorted.length) - 1] : null;
  return { n: sorted.length, p50: rank(.5), p95: rank(.95) };
}
function metrics(rows) {
  const input = sum(rows, 'input'), hit = sum(rows, 'hit');
  const follow = rows.filter(r => r.gap !== null);
  return {
    calls: rows.length, input, hit, miss: sum(rows, 'miss'), hitPct: input ? Math.round(10000 * hit / input) / 100 : null,
    output: sum(rows, 'output'), tokens: sum(rows, 'tokens'),
    correct: rows.filter(r => r.truth === r.status).length, invalid: rows.filter(r => r.status === 'INVALID').length,
    latencyMs: times(rows.map(r => r.end - r.start)),
    sameSourceStartMs: times(follow.map(r => r.gap)), afterPreviousMs: times(follow.map(r => r.after)),
    overlaps: follow.filter(r => r.after < 0).length,
  };
}

export function report(data) {
  assert.deepEqual(data.design, design);
  assert.equal(data.rows.length, plan.length);
  const last = new Map(), rows = [];
  let barrier = 0, previous;
  for (const [i, r] of data.rows.entries()) {
    const task = plan[i];
    assert.equal(r.key, task.key);
    assert.equal(r.fingerprint, task.fingerprint);
    checkUsage(r);
    assert(statuses.includes(r.status) || r.status === 'INVALID');
    assert(Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) && r.end >= r.start && r.start >= 0);
    if (previous?.cell === task.cell && previous.wave === task.wave) assert(r.start >= previous.start);
    else assert(r.start >= barrier, 'Wave started before the last response');
    barrier = Math.max(barrier, r.end);
    const prior = last.get(task.family);
    previous = { ...r, ...task, gap: prior ? r.start - prior.start : null, after: prior ? r.start - prior.end : null };
    last.set(task.family, previous);
    rows.push(previous);
  }
  assert(sum(rows, 'tokens') <= cap);
  const byCondition = conditions.map(name => {
    const group = rows.filter(r => r.name === name);
    const spans = [...new Set(group.map(r => r.cell))].map(cell => {
      const wave = group.filter(r => r.cell === cell);
      return Math.max(...wave.map(r => r.end)) - wave[0].start;
    });
    return { name, ...metrics(group), batchMs: spans,
      first: metrics(group.filter(r => r.gap === null)), next: metrics(group.filter(r => r.gap !== null)) };
  });
  return { all: metrics(rows), quality: summarize(rows, 'status'), byCondition,
    cells: cells.map(({ name }, i) => ({ name, ...metrics(rows.filter(r => r.cell === i)) })),
    errors: rows.filter(r => r.truth !== r.status).map(({ key, truth, status }) => ({ key, truth, status })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length === 3 && process.argv[2] === '--plan') console.log(JSON.stringify({ design, plan }, null, 2));
  else {
    assert.equal(process.argv.length, 2);
    console.log(JSON.stringify(report(JSON.parse(readFileSync(archive, 'utf8'))), null, 2));
  }
}
