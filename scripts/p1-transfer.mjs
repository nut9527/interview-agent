// 三项能力各换一个业务情境。题目、判据、答案和预标一同冻结，预标永远不进入请求。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from './dev.mjs';
import { replayProvider, replayRequestGate } from './generate-branch-replay.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const topics = [
  {
    skill: '重投幂等', prior: '订单消息提交事务后才确认，我会做去重。',
    gap: '提交成功而确认丢失时，怎样避免同一业务重复生效？',
    question: '优惠券发放已落库，但确认包丢失。收到重投时你怎样保证不会多发？',
    rule: '说清唯一业务键、发放与去重的原子性，以及重投时怎样处理已有结果。',
    variants: [
      ['B', 'FILLED', '以发券单号做唯一键，去重行和发券同事务提交。重投命中已有单号时读取已发记录，直接确认。', '同事务提交'],
      ['H', 'MISSING', '重投时肯定要做去重，最终保证同一业务只生效一次。', null],
      ['D', 'CONFLICT', '之前说的提交后确认不准确，订单和发券我都是先确认消息再提交事务，失败了也不会重投。', '先确认消息'],
    ],
  },
  {
    skill: '并发更新', prior: '库存扣减时我只用数据库里的版本号，不依赖进程锁。',
    gap: '并发写入时谁能提交？失败一方如何识别并安全地再试？',
    question: '两个实例同时修改最后一个座位的预订状态，如何识别竞争失败并决定是否重试？',
    rule: '写入携带原版本或状态条件，从受影响行数判断失败，重读并检查剩余资格。',
    variants: [
      ['I', 'MISSING', '我会考虑并发问题，采用乐观锁保证一致性。', null],
      ['F', 'CONFLICT', '我更正一下，库存和座位实际都只靠进程内的锁，数据库更新从来没有版本或状态条件。', '只靠进程内的锁'],
      ['A', 'FILLED', '更新时要求座位仍空闲且版本等于读到的旧版本。影响零行就重新读取，座位已被预订则返回失败，不再重试。', '影响零行'],
    ],
  },
  {
    skill: '效果验证', prior: '我在订单查询压测里用同一批请求做过前后对照。',
    gap: '除了比较前后数值，你控制了哪些条件，用什么指标判断变化？',
    question: '搜索服务加索引后，你怎样用一次前后对照判断慢请求是否改善？',
    rule: '给出相同请求、负载或数据条件，并给出尾延迟指标和可比较的两组数值。',
    variants: [
      ['C', 'CONFLICT', '我先前说订单有对照是记错了。订单和搜索都只跑过改造后的版本，没采集过基线。', '没采集过基线'],
      ['E', 'FILLED', '用同一份搜索词和相同并发，预热后各跑十分钟，记录的 P95 从 460 毫秒降到 180 毫秒。', '460 毫秒'],
      ['G', 'MISSING', '压测时我做过前后对照，结果比以前快，体验也好了。', null],
    ],
  },
];
export const samples = topics.flatMap(({ variants, ...topic }) =>
  variants.map(([id, expected, answer, anchor]) => ({ ...topic, id, expected, answer, anchor })))
  .sort((a, b) => a.id.localeCompare(b.id));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function requestFor({ prior, gap, question, rule, answer }, model, clarified = false) {
  return { model, temperature: 0, max_tokens: 360, stream: false, thinking: { type: 'disabled' },
    response_format: { type: 'json_object' }, messages: [
      { role: 'system', content: '独立复核一次异题练习。只使用给定文字。先判断新问题能否检验原缺口。新回答明确推翻本人旧说法判 CONFLICT，优先处理。否则仅当新回答独立满足全部判据时判 FILLED。只重复结论或事实不全判 MISSING。不能把题干或旧答当作新证据。只输出 JSON，字段 linked 布尔值、status 枚举、quote 新回答中的一段连续原文（缺失时为空串）、unknown 一句仍无法确认的事实（没有则空串）。' },
      { role: 'user', content: JSON.stringify({ prior, gap, question, rule, answer }) },
    ].map((m, i) => clarified && i === 0 ? { ...m, content: m.content +
      '若 status 为 MISSING，必须填 "quote":""，即使有相关原话也不要摘录，未交代的内容写在 unknown。' } : m) };
}
export const fingerprint = hash(samples.map(s => [s, requestFor(s, 'fixed')]));
export const revised = hash(samples.map(s => [s, requestFor(s, 'fixed', true)]));
const allowance = 4500; // UTF-8 全请求字节数 + 输出硬上限 + 角色包装余量。
export function reserve(request, index, used) {
  const bytes = Buffer.byteLength(JSON.stringify(request));
  assert(Number.isInteger(index) && index >= 0 && index < 9);
  assert(request.max_tokens === 360 && bytes + request.max_tokens + 512 <= allowance);
  assert(Number.isSafeInteger(used) && used >= 0 && used + allowance <= 50000);
  return allowance;
}

export function grade(sample, result) {
  const valid = !!result && ['CONFLICT', 'FILLED', 'MISSING'].includes(result.status)
    && typeof result.linked === 'boolean' && typeof result.quote === 'string'
    && typeof result.unknown === 'string' && result.unknown.length <= 200;
  const located = valid && (result.status === 'MISSING' ? result.quote === ''
    : !!result.quote.trim() && sample.answer.includes(result.quote));
  const supported = located && (!sample.anchor || result.quote.includes(sample.anchor));
  return { valid, located, supported, pass: supported && result.linked && sample.expected === result.status };
}

export function report(data) {
  assert([fingerprint, revised].includes(data.fingerprint));
  assert(data.rows.length <= samples.length);
  const checks = data.rows.map(({ id, result, usage }, i) => {
    assert.equal(id, samples[i].id);
    assert.equal(usage.kind, 'REPORTED');
    assert.equal(usage.attemptId, id);
    assert.equal(usage.prompt_tokens + usage.completion_tokens, usage.total_tokens);
    assert(usage.total_tokens <= allowance && usage.completion_tokens <= 360);
    return { id, expected: samples[i].expected, observed: result?.status ?? null, ...grade(samples[i], result) };
  });
  const sum = key => data.rows.reduce((n, { usage }) => n + usage[key], 0);
  return { planned: samples.length, reviewed: checks.length, input: sum('prompt_tokens'),
    output: sum('completion_tokens'), tokens: sum('total_tokens'), linked: data.rows.filter(row => row.result?.linked === true).length,
    correct: checks.filter(r => r.pass).length, independentlyFilled: checks.filter(r => r.pass && r.expected === 'FILLED').length, checks };
}

async function run(clarified) {
  const { key, model } = replayProvider(parseEnv(await readFile(join(root, '.env'), 'utf8')));
  assert.equal(model, 'deepseek-flash');
  const dir = join(root, '.runtime');
  assert.equal(await realpath(dir), join(await realpath(root), '.runtime'));
  const baseline = join(dir, 'p1-transfer.jsonl');
  let priorUsage = 0;
  if (clarified) {
    const entries = (await readFile(baseline, 'utf8')).trim().split('\n').map(JSON.parse);
    const prior = entries.filter(e => e.review).map(e => e.review);
    assert.equal(entries[0].fingerprint, fingerprint);
    assert.equal(prior.length, 9);
    assert.equal(entries.length, 1 + prior.length * 3);
    for (const [i, r] of prior.entries()) {
      assert.equal(entries[i * 3 + 1].kind, 'RESERVED');
      assert.equal(entries[i * 3 + 1].attemptId, r.id);
      assert.deepEqual(entries[i * 3 + 2], { ...r.usage, httpStatus: 200 });
    }
    priorUsage = report({ fingerprint, rows: prior }).tokens;
    assert(priorUsage + samples.length * allowance <= 50000);
  }
  const journal = await open(clarified ? join(dir, 'p1-transfer-revised.jsonl') : baseline, 'wx', 0o600);
  const record = async row => { await journal.writeFile(JSON.stringify(row) + '\n'); await journal.sync(); };
  const gate = replayRequestGate(model, record, undefined, 9);
  const rows = [];
  let used = priorUsage;
  const version = clarified ? revised : fingerprint;
  try {
    await record({ model, fingerprint: version, planned: samples.length, allowance });
    for (const [i, sample] of samples.entries()) {
      const req = requestFor(sample, model, clarified);
      reserve(req, i, used);
      const response = await gate.exchange(sample.id, Buffer.from(JSON.stringify(req)), async body => {
        const res = await fetch('https://api.deepseek.com/chat/completions', {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(35000),
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        });
        return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
      });
      if (response.status !== 200) throw new Error('Upstream HTTP ' + response.status);
      const payload = JSON.parse(response.body);
      const { prompt_tokens, completion_tokens, total_tokens, prompt_cache_hit_tokens, prompt_cache_miss_tokens } = payload.usage ?? {};
      assert([prompt_tokens, completion_tokens, total_tokens].every(n => Number.isSafeInteger(n) && n >= 0)
        && prompt_tokens + completion_tokens === total_tokens && total_tokens <= allowance && completion_tokens <= 360);
      used += total_tokens;
      let result = null;
      try {
        const choice = payload.choices[0];
        if (choice.finish_reason === 'stop') {
          const { linked, status, quote, unknown } = JSON.parse(choice.message.content);
          result = { linked, status, quote, unknown };
        }
      } catch { /* 格式不合格计入失败，不重发。 */ }
      const row = { id: sample.id, result, usage: { attemptId: sample.id, kind: 'REPORTED',
        prompt_tokens, completion_tokens, total_tokens, prompt_cache_hit_tokens, prompt_cache_miss_tokens } };
      await record({ review: row });
      rows.push(row);
      console.log(sample.id, total_tokens, 'total', used);
    }
    console.log(JSON.stringify(report({ fingerprint: version, rows })));
  } finally {
    await journal.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (!args.length) {
    for (const [i, sample] of samples.entries()) reserve(requestFor(sample, 'deepseek-flash'), i, i * allowance);
    for (const [i, sample] of samples.entries()) reserve(requestFor(sample, 'deepseek-flash', true), i, i * allowance);
    console.log({ fingerprint, revised, count: samples.length, reserved: samples.length * allowance });
  } else if (args.length === 1 && ['--real', '--real-revised'].includes(args[0])) {
    await run(args[0] === '--real-revised').catch(error => {
      console.error('停止调用，检查项目内临时账本。', error.name, error.cause?.code ?? '');
      process.exitCode = 1;
    });
  } else throw new Error('Use no arguments for offline checks, --real for baseline or --real-revised after baseline.');
}
