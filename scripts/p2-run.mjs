// 仅 --real 允许访问官方接口。每一波内先预留全部在途用量，结清后才发下一波。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridge, load } from './claim-study/bridge.mjs';
import { families, sha } from './claim-study/cases.mjs';
import { parseEnv, PROJECT_ROOT } from './dev.mjs';
import { replayProvider, replayRequestGate } from './generate-branch-replay.mjs';
import { archive, cap, cells, checkUsage, design, model, plan, report } from './p2-schedule.mjs';

const tasks = cells.flatMap(c => c.tasks);
const journal = join(PROJECT_ROOT, '.runtime', 'p2-schedule.jsonl');
const frozen = 'e81eeb23e5ec8bf0075aa65b1fc152c9ea8d4bb365c8b7f44d2bfe36e2f58d3e';
function preflight() {
  assert.equal(design.schedule, frozen);
  const original = bridge(families());
  assert.equal(original.policy, design.policy);
  assert.equal(sha(original.system), design.prompt);
  assert.equal(sha(JSON.stringify(original.rows)), load('v2').responsesSha256);
  const bodies = new Map(original.rows.map(r => [r.key, JSON.parse(r.body)]));
  for (const task of tasks) {
    const request = JSON.parse(task.body);
    assert.equal(request.messages[0].content, original.system);
    assert.deepEqual(JSON.parse(request.messages[1].content), bodies.get(task.item.key));
  }
}

export function reserve(spent, wave) {
  assert(Number.isSafeInteger(spent) && spent >= 0 && [1, 2].includes(wave.length));
  const amounts = wave.map(({ body }) => {
    const output = JSON.parse(body).max_tokens;
    assert.equal(output, 384);
    return Buffer.byteLength(body) + 512 + output;
  });
  assert(spent + amounts.reduce((n, x) => n + x, 0) <= cap, 'P2 budget exhausted');
  return amounts;
}

// 在途请求即使有一个失败也等同波其余请求结清。未知回执不以零补齐，不重发。
export async function execute(record, send, now = () => Math.round(performance.now())) {
  const origin = now();
  const gates = [0, 1].map(() => replayRequestGate(model, record, undefined, plan.length));
  let spent = 0;
  await record({ kind: 'PLAN', design, at: new Date().toISOString() });
  for (const { width, tasks } of cells) {
    for (let i = 0; i < tasks.length; i += width) {
      assert(now() - origin < 210000, 'Batch deadline reached');
      const wave = tasks.slice(i, i + width);
      const amounts = reserve(spent, wave);
      const results = await Promise.allSettled(wave.map(async ({ body, item, fingerprint }, lane) => {
        const key = item.key;
        let start, end;
        const response = await gates[lane].exchange(key, Buffer.from(body), async bytes => {
          start = now() - origin;
          const result = await send(bytes);
          end = now() - origin;
          return result;
        });
        assert.equal(response.status, 200);
        const data = JSON.parse(response.body);
        assert.equal(data.model, model);
        const u = data.usage;
        const row = { key, fingerprint, start, end, input: u.prompt_tokens, output: u.completion_tokens,
          tokens: u.total_tokens, hit: u.prompt_cache_hit_tokens, miss: u.prompt_cache_miss_tokens };
        checkUsage(row);
        assert(row.tokens <= amounts[lane]);
        const choice = data.choices?.[0];
        const text = choice?.message?.content;
        row.verdict = choice?.finish_reason === 'stop' && !choice.message?.tool_calls?.length
          && typeof text === 'string' && text.length <= 8000 ? text : '';
        await record({ kind: 'RESULT', row });
        return row.tokens;
      }));
      const failure = results.find(r => r.status === 'rejected');
      if (failure) throw failure.reason;
      spent += results.reduce((n, r) => n + r.value, 0);
    }
  }
  return spent;
}

async function real() {
  preflight();
  const { key, model: configured } = replayProvider(parseEnv(readFileSync(join(PROJECT_ROOT, '.env'), 'utf8')));
  assert.equal(configured, model);
  const dir = join(PROJECT_ROOT, '.runtime');
  assert.equal(realpathSync(dir), join(realpathSync(PROJECT_ROOT), '.runtime'));
  const fd = openSync(journal, 'wx', 0o600);
  const record = event => {
    writeFileSync(fd, JSON.stringify(event) + '\n');
    fsyncSync(fd);
    if (event.kind === 'REPORTED') console.log(event.attemptId, event.total_tokens);
  };
  try {
    const used = await execute(record, async body => {
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(25000),
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      });
      const bytes = Buffer.from(await res.arrayBuffer());
      assert(bytes.length <= 1048576 && !bytes.includes(key));
      return { status: res.status, body: bytes };
    });
    console.log('P2 tokens', used);
  } finally {
    closeSync(fd);
  }
}

export function reconcile(events) {
  assert.deepEqual(events[0], { kind: 'PLAN', design, at: new Date(events[0].at).toISOString() });
  assert.equal(events.length, 1 + 3 * tasks.length);
  const reservations = events.filter(e => e.kind === 'RESERVED');
  assert.deepEqual(reservations.map(e => e.attemptId), plan.map(p => p.key));
  const replies = events.filter(e => e.kind === 'RESULT');
  assert.equal(replies.length, tasks.length);
  const rows = tasks.map(({ body, item, fingerprint }, i) => {
    const key = item.key;
    const row = replies.find(e => e.row.key === key)?.row;
    assert(row && row.fingerprint === fingerprint);
    const start = reservations[i];
    assert.deepEqual(start, { kind: 'RESERVED', attemptId: key, requestSha256: fingerprint,
      requestBytes: Buffer.byteLength(body), maxOutputTokens: 384 });
    const receipt = events.find(e => e.kind === 'REPORTED' && e.attemptId === key);
    assert.deepEqual(receipt, { kind: 'REPORTED', attemptId: key, httpStatus: 200,
      prompt_tokens: row.input, completion_tokens: row.output, total_tokens: row.tokens,
      prompt_cache_hit_tokens: row.hit, prompt_cache_miss_tokens: row.miss });
    assert(events.indexOf(receipt) > events.indexOf(start));
    checkUsage(row);
    return row;
  });
  return rows;
}

function validate(rows) {
  const checked = bridge(tasks.map(({ topic, item }, i) => ({
    answer: topic.answer, rule: topic.rule, claims: [{ ...item, verdict: rows[i].verdict || 'null' }],
  })));
  return rows.map((row, i) => {
    assert.equal(checked.rows[i].key, row.key);
    return { ...row, status: checked.rows[i].validated?.status ?? 'INVALID' };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [arg] = process.argv.slice(2);
  assert.equal(process.argv.length, 3, 'Use --preflight, --check-java, --archive or --real');
  if (arg === '--real') {
    await real().catch(error => {
      console.error('本批停止。先核对本地账本，禁止自动重发。', error.name, error.code ?? '');
      process.exitCode = 1;
    });
  } else {
    preflight();
    if (arg === '--preflight') console.log(design);
    else if (arg === '--archive') {
      const events = readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse);
      const rows = reconcile(events);
      const data = { design, at: events[0].at, rows: validate(rows) };
      console.log(report(data).all);
      writeFileSync(evidenceOutput('p2-calls.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    } else {
      assert.equal(arg, '--check-java');
      const data = JSON.parse(readFileSync(archive, 'utf8'));
      assert.deepEqual(validate(data.rows), data.rows);
      console.log(report(data).quality);
    }
  }
}
