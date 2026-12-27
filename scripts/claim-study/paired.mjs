// 两组固定合成输入互不借用预算。只允许显式 --real 启动一次，不续发部分账本。
import assert from 'node:assert/strict';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT, parseEnv } from '../dev.mjs';
import { replayProvider, replayRequestGate } from '../generate-branch-replay.mjs';
import { grade, requestFor } from '../p1-transfer.mjs';
import { checkUsage, model } from '../p2-schedule.mjs';
import { bridge, load } from './bridge.mjs';
import { families, sha } from './cases.mjs';
import { transfer } from './transfer.mjs';

const root = join(PROJECT_ROOT, 'docs', 'evidence');
const caps = { review: 43000, practice: 7000, 'review-focus': 9267, 'practice-focus': 5982 };
const counts = { review: 48, practice: 3, 'review-focus': 7, 'practice-focus': 4 };
const initialReceipts = {
  review: 'daaed828ac00b331bb1af5980936c272553413a4923645e8e847428d92a0ba44',
  practice: '45e557350d6fdf4931f7165735baac66a8462f432d818144e0de9b3bf4560415',
};
const digest = x => sha(JSON.stringify(x));
const failures = ['df689bf4b761', '26e03acff39d', '9185207215ec'];
const controls = ['e2abfceee2c9', '9704e60b29ec', '337ee613b422', '687872c3d6ca', '8c15a51c9df3', 'c4326aeb5093'];
const recovered = ['39af766d1762', '46f1fd7d5fec', 'fbefcf0c0800'];
const fresh = transfer();
const topics = [...families(), ...fresh];
const cases = new Map(topics.flatMap(topic => topic.claims.map(item => [item.key, { topic, item }])));
const comparison = {
  answer: '我接入了两条配送线路的通知，没测送达时间。',
  rule: '东线和北线都要求在收件后三小时内送达。西线要求在收件后六小时内送达。',
  claims: [
    { key: 'equal', claim: '按规定东线和北线的送达时限相同。', truth: 'SUPPORTED' },
    { key: 'different', claim: '按规定东线和西线的送达时限相同。', truth: 'CONTRADICTED' },
  ],
};
for (const item of comparison.claims) cases.set(item.key, { topic: comparison, item });

export const pairs = [
  ...failures.map(key => ({ key, group: 'p2-errors' })),
  ...controls.map(key => ({ key, group: 'p2-controls' })),
  ...failures.map(key => ({ key, group: 'standard-errors' })),
  ...recovered.map(key => ({ key, group: 'standard-recovered' })),
  ...fresh.flatMap(t => t.claims.map(c => ({ key: c.key, group: 'standard-new' }))),
];

// 补测只替换属性比较规则。按原来的题序核验独立策略的实际发送字节。
const focus = [...pairs.slice(0, 3), pairs[11], pairs[14],
  ...comparison.claims.map(c => ({ key: c.key, group: 'standard-comparison' }))];
function reviews(extra) {
  const inputs = extra ? [...topics, comparison] : topics;
  const baseline = bridge(inputs), revised = bridge(inputs, extra ? 'V3_FOCUS' : 'V3');
  assert.equal(baseline.system, load('v2').system);
  assert.equal(revised.policy, extra ? 'interview-shadow-v3-focus' : 'interview-shadow-v3');
  assert.deepEqual(baseline.rows, revised.rows);
  assert.equal(digest(baseline.rows.slice(0, 162)), load('v2').responsesSha256);
  const bodies = new Map(baseline.rows.map(r => [r.key, r.body]));
  return (extra ? focus : pairs).flatMap(({ key, group }, index) => {
    const original = bodies.get(key);
    const { dimension, sources, claim } = JSON.parse(original);
    const content = group.startsWith('p2-') ? JSON.stringify({ dimension, sources, claim }) : original;
    const order = extra ? [revised] : index % 2 ? [revised, baseline] : [baseline, revised];
    return order.map(policy => ({
      id: group + '-' + key + '-' + (extra ? 'focus' : policy.policy.slice(-2)),
      expected: cases.get(key).item.truth,
      body: { model, messages: [{ role: 'system', content: policy.system }, { role: 'user', content }],
        temperature: 0, thinking: { type: 'disabled' }, stream: false,
        response_format: { type: 'json_object' }, max_tokens: 384 },
    }));
  });
}

async function practiceCases(extra) {
  const { samples } = await import('../live-practice-cases.mjs');
  if (!extra) return samples;
  const offTopic = { ...samples[1], id: 'X', linked: false, question: '项目日历如何处理夏令时重复出现的钟点？',
    rule: '说明如何存储绝对时间、时区和偏移。', answer: '我只检查过日历首页能否打开。' };
  return [...samples, offTopic];
}

export async function schedule(name) {
  assert(Object.hasOwn(caps, name));
  const [type, extra] = name.split('-');
  if (extra) {
    assert.equal(sha(readFileSync(file(type))), initialReceipts[type]);
    assert.equal(readRows(type).spent + caps[name], caps[type]);
  }
  const tasks = type === 'review' ? reviews(extra) : (await practiceCases(extra)).map(s => {
    const body = requestFor(s, model, true);
    if (extra) body.messages[0].content +=
      '先只看 gap、question 和 rule 判断 linked。只要新题和判据能检验原缺口，即使回答完全缺失或冲突也填 true。仅话题相似而实际考察另一件事则填 false。再单独判断回答。';
    return { id: s.id, expected: s.expected, anchor: s.anchor, ...(extra ? { linked: s.linked ?? true } : {}), body };
  });
  assert.equal(tasks.length, counts[name]);
  assert.equal(new Set(tasks.map(t => t.id)).size, tasks.length);
  assert.equal(new Set(tasks.map(t => digest(t.body))).size, tasks.length);
  const plan = { name, model, limit: caps[name], count: tasks.length, fingerprint: digest(tasks) };
  return { tasks, plan };
}

export function reserve(plan, body, used) {
  assert(Number.isSafeInteger(used) && used >= 0);
  assert.equal(plan.limit, caps[plan.name]);
  assert.equal(body.max_tokens, plan.name.startsWith('review') ? 384 : 360);
  const amount = Buffer.byteLength(JSON.stringify(body)) + body.max_tokens + 512;
  assert(used + amount <= plan.limit, 'Token budget exhausted');
  return amount;
}

export async function execute({ plan, tasks }, record, send) {
  assert.equal(digest(tasks), plan.fingerprint);
  assert.equal(tasks.length, counts[plan.name]);
  const gate = replayRequestGate(model, record, undefined, tasks.length);
  const start = performance.now();
  await record({ kind: 'PLAN', ...plan, at: new Date().toISOString() });
  let used = 0;
  for (const { id, body } of tasks) {
    assert(performance.now() - start < 200000, 'Deadline reached');
    const allowance = reserve(plan, body, used);
    const before = performance.now();
    const result = await gate.exchange(id, Buffer.from(JSON.stringify(body)), send);
    assert.equal(result.status, 200);
    const data = JSON.parse(result.body);
    assert.equal(data.model, model);
    const u = data.usage;
    checkUsage({ input: u.prompt_tokens, output: u.completion_tokens, tokens: u.total_tokens,
      hit: u.prompt_cache_hit_tokens, miss: u.prompt_cache_miss_tokens });
    assert(u.total_tokens <= allowance && u.completion_tokens <= body.max_tokens);
    used += u.total_tokens;
    const choice = data.choices?.[0], text = choice?.message?.content;
    const output = choice?.finish_reason === 'stop' && !choice.message?.tool_calls?.length
      && typeof text === 'string' && text.length < 8000 ? text : '';
    await record({ kind: 'RESULT', id, output, ms: Math.round(performance.now() - before) });
  }
  return used;
}

function file(name) {
  return join(root, 'paired-' + name + '.jsonl');
}

async function real(batch, fingerprint) {
  assert.equal(fingerprint, batch.plan.fingerprint, 'Supply the registered fingerprint');
  const { key, model: configured } = replayProvider(parseEnv(readFileSync(join(PROJECT_ROOT, '.env'), 'utf8')));
  assert.equal(configured, model);
  assert.equal(realpathSync(root), join(realpathSync(PROJECT_ROOT), 'docs', 'evidence'));
  const fd = openSync(file(batch.plan.name), 'wx', 0o600);
  try {
    const tokens = await execute(batch, event => {
      writeFileSync(fd, JSON.stringify(event) + '\n');
      fsyncSync(fd);
      if (event.kind === 'REPORTED') console.log(event.attemptId, event.total_tokens);
    }, async body => {
      const response = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(25000),
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      assert(bytes.length <= 1048576 && !bytes.includes(key));
      return { body: bytes, status: response.status };
    });
    console.log('tokens', tokens);
  } finally {
    closeSync(fd);
  }
}

export function readRows(name) {
  const [plan, ...events] = readFileSync(file(name), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(plan.name, name);
  assert.equal(plan.limit, caps[name]);
  assert.equal(plan.count, counts[name]);
  assert.equal(events.length, plan.count * 3);
  const rows = [];
  let spent = 0;
  for (let i = 0; i < events.length; i += 3) {
    const [r, u, answer] = events.slice(i, i + 3);
    assert.equal(r.kind, 'RESERVED');
    assert(u.kind === 'REPORTED' && u.httpStatus === 200 && u.attemptId === r.attemptId);
    assert(answer.kind === 'RESULT' && answer.id === r.attemptId);
    assert(Number.isSafeInteger(r.requestBytes) && r.requestBytes > 0 && Number.isSafeInteger(answer.ms) && answer.ms >= 0);
    const allowance = r.requestBytes + 512 + r.maxOutputTokens;
    assert(spent + allowance <= plan.limit && u.total_tokens <= allowance);
    const usage = { input: u.prompt_tokens, output: u.completion_tokens, tokens: u.total_tokens,
      hit: u.prompt_cache_hit_tokens, miss: u.prompt_cache_miss_tokens };
    checkUsage(usage);
    assert(u.completion_tokens <= r.maxOutputTokens);
    spent += usage.tokens;
    rows.push({ ...usage, ...r, verdict: answer.output, ms: answer.ms });
  }
  assert.equal(new Set(rows.map(r => r.requestSha256)).size, plan.count);
  assert.equal(new Set(rows.map(r => r.attemptId)).size, plan.count);
  return { plan, rows, spent };
}

export async function audit(name) {
  const batch = await schedule(name);
  const { plan, rows, spent } = readRows(name);
  assert.deepEqual(plan, { kind: 'PLAN', ...batch.plan, at: new Date(plan.at).toISOString() });
  for (const [i, { id, body }] of batch.tasks.entries()) {
    assert.equal(rows[i].attemptId, id);
    assert.equal(rows[i].requestSha256, digest(body));
    assert.equal(rows[i].requestBytes, Buffer.byteLength(JSON.stringify(body)));
    assert.equal(rows[i].maxOutputTokens, body.max_tokens);
  }
  if (name.startsWith('practice')) {
    const samples = await practiceCases(name.endsWith('-focus'));
    return { spent, checks: samples.map((s, i) => {
      let result;
      try { result = JSON.parse(rows[i].verdict); } catch { result = null; }
      const score = grade(s, result);
      const pass = score.supported && result.status === s.expected && result.linked === (s.linked ?? true);
      return { id: s.id, expected: s.expected, status: result?.status, linked: result?.linked, ...score, pass };
    }) };
  }
  const extra = name === 'review-focus';
  const checked = bridge(rows.map((r, i) => {
    const { topic, item } = cases.get((extra ? focus[i] : pairs[Math.floor(i / 2)]).key);
    return { answer: topic.answer, rule: topic.rule, claims: [{ ...item, verdict: r.verdict || 'null' }] };
  }));
  if (extra) return { spent, checks: focus.map(({ key, group }, i) => {
    const r = checked.rows[i];
    assert.equal(r.key, key);
    return { group, key, expected: cases.get(key).item.truth, observed: r.validated?.status ?? 'INVALID' };
  }) };
  return { spent, checks: pairs.map(({ key, group }, i) => {
    const [a, b] = checked.rows.slice(i * 2, i * 2 + 2);
    assert(a.key === key && b.key === key);
    const [v2, v3] = i % 2 ? [b, a] : [a, b];
    return { group, key, expected: cases.get(key).item.truth,
      v2: v2.validated?.status ?? 'INVALID', v3: v3.validated?.status ?? 'INVALID' };
  }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [name, action, fingerprint] = process.argv.slice(2);
  assert(Object.hasOwn(caps, name));
  if (action === '--plan') console.log((await schedule(name)).plan);
  else if (action === '--check') console.log(JSON.stringify(await audit(name)));
  else {
    assert(action === '--real' && fingerprint && process.argv.length === 5);
    await real(await schedule(name), fingerprint).catch(error => {
      console.error('已停止，先检查本批回执，不自动重发。', error.name, error.code ?? '');
      process.exitCode = 1;
    });
  }
}
