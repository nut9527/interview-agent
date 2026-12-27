// 只有 --real 才读项目凭据，--probe 仅返回模拟的协议拒绝，用于检查装配及失败样本保存。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { budgetProxy } from './closeout-budget.mjs';
import { capture, findExecutable, parseEnv, PROJECT_ROOT as root } from './dev.mjs';
import { replayProvider, replayRequestGate } from './generate-branch-replay.mjs';
import { acceptance, batches as original, retest, studyLimits, model, limit, reserve, settle, sha } from './p0-design.mjs';
import { fidelity, fidelityLimits, fidelitySource } from './p0-design.mjs';
import { parseRejection } from './behavior-diagnostics.mjs';

const [flag, name, ...extra] = process.argv.slice(2);
const real = flag === '--real';
const v2 = Object.hasOwn(retest, name);
const multi = Object.hasOwn(acceptance, name);
const faith = Object.hasOwn(fidelity, name);
const batches = faith ? fidelity : multi ? acceptance : v2 ? retest : original;
assert(!extra.length && (real || flag === '--probe') && Object.hasOwn(batches, name),
  'node --experimental-strip-types scripts/p0-live.mjs --probe|--real ' + Object.keys(batches).join('|'));
const { study, arm, cases, baseline } = batches[name];
const limits = faith ? fidelityLimits[batches[name].regression ? batches[name].version : study]
  : multi ? studyLimits[study] : undefined;
const runtime = join(root, '.runtime');
mkdirSync(runtime, { recursive: true });
assert.equal(realpathSync(runtime), join(realpathSync(root), '.runtime'));
const folder = faith ? 'p0-live-faith-' + study + '-' + batches[name].version
  : multi ? 'p0-live-multi-' + study : v2 ? 'p0-live-v2' : 'p0-live-v1';
const dir = real ? join(runtime, folder) : mkdtempSync(join(runtime, 'p0-live-probe-'));
if (real) mkdirSync(dir, { recursive: true });
assert.equal(realpathSync(dir), dir);
const file = key => join(dir, key);
const lines = key => readFileSync(file(key), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const project = baseline ? join(runtime, faith ? 'p0-origin-f1cb3bd'
  : multi ? 'p0-origin-33d68d3' : 'p0-origin-32622fa') : root;
assert.equal(realpathSync(join(project, 'backend')), join(project, 'backend'));
const stage = baseline ? join(project, '.runtime', real ? folder : relative(runtime, dir)) : dir;
mkdirSync(stage, {recursive:true});
assert.equal(realpathSync(stage), stage);
const lock = openSync(file('active'), 'wx');
const token = randomUUID();
const password = randomUUID();
const budget = { spent: 0, count: 0 };
const usage = 'usage.jsonl';
const progress = join(relative(dir, stage), 'progress.jsonl');
const run = real || study === 'B' ? cases : cases.slice(0, 1);
let key, log, proxy, halted = false;
const env = { ...process.env, TEMP: dir, TMP: dir, MYSQL_PASSWORD: password };
const tag = 'zhizhida.p0=' + randomUUID();
async function docker(...args) {
  const { code, output } = await capture(findExecutable('docker'), args, { env, timeout: 45000 });
  assert.equal(code, 0, 'Docker ' + args[0] + ' failed');
  return output.trim();
}
async function services() {
  const start = ['run', '-d', '--rm', '--pull=never', '--label', tag];
  const db = await docker(...start, '-p', '127.0.0.1::3306', '--tmpfs', '/var/lib/mysql',
    '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=yes', '-e', 'MYSQL_DATABASE=zhizhida_test',
    '-e', 'MYSQL_PASSWORD', '-e', 'MYSQL_USER=it_user', 'mysql:8.4');
  const redis = await docker(...start, '-p', '127.0.0.1::6379', '--tmpfs', '/data', 'redis:7.4.2');
  async function port(id, p) {
    const match = /^127\.0\.0\.1:(\d+)$/.exec(await docker('port', id, String(p)));
    assert(match);
    return match[1];
  }
  const mysqlPort = await port(db, 3306), redisPort = await port(redis, 6379);
  await docker('exec', db, 'sh', '-c', 'for i in $(seq 1 36); do MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -u it_user zhizhida_test -e "SELECT 1" && exit 0; sleep 1; done; exit 1');
  Object.assign(env, {
    IT_DATABASE_URL: 'jdbc:mysql://127.0.0.1:' + mysqlPort + '/zhizhida_test?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC',
    IT_DATABASE_USERNAME: 'it_user', IT_DATABASE_PASSWORD: password, REDIS_RATE_PORT: redisPort,
    REDIS_RATE_HOST: '127.0.0.1', REDIS_CACHE_HOST: '127.0.0.1', REDIS_CACHE_PORT: redisPort,
    REDIS_RATE_PASSWORD: '', REDIS_CACHE_PASSWORD: '', REDIS_PASSWORD: '',
  });
}

function append(event) {
  writeFileSync(log, JSON.stringify({ name, ...event }) + '\n');
  fsyncSync(log);
}
const guidance = [];
const answerSources = [];
const lookupHints = [];
async function send(body) {
  if (faith) {
    const content = JSON.parse(body.toString('utf8')).messages.at(-1)?.content;
    if (faith && study === 'B' && batches[name].regression) lookupHints.push(typeof content === 'string' && content.includes('"pairedLookup"'));
    answerSources.push(typeof content === 'string' && content.includes('answerSources='));
  }
  if (multi && study === 'B') {
    // 只记录末条控制消息中服务端给出的任务类别，含修复请求。
    const content = JSON.parse(body.toString('utf8')).messages.at(-1)?.content ?? '';
    guidance.push(!content.includes('只约束 FOLLOW_UP 的 nextQuestion') ? 'NONE'
      : content.includes('复练已说明') ? 'SKIP_KNOWN'
      : content.includes('不选边') ? 'CHECK_CONFLICT'
      : content.includes('没有可直接沿用的成对明细') ? 'CURRENT_ONLY' : 'OTHER');
  }
  if (!real) return { status: 200, body: Buffer.from(JSON.stringify({
    model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })) };
  const response = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(23500),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body,
  });
  const data = Buffer.from(await response.arrayBuffer());
  assert(data.length <= 1048576);
  if (response.ok) assert.equal(JSON.parse(data).model, model);
  return { status: response.status, body: data };
}

// 仅保留合成记忆题修复前可解析的下一问，禁止归档模型原始响应或工具参数。
const questions = new Map();
function rememberQuestion({ attemptId, choices }) {
  let next;
  try { next = JSON.parse(choices[0]?.content)?.result?.nextQuestion; } catch { return; }
  if (typeof next === 'object') next = next?.content ?? next?.question;
  if (typeof next === 'string' && next.length <= 600) questions.set(sha(attemptId), next);
}
const gate = replayRequestGate(model, event => {
  const active = lines(progress).at(-1);
  assert(active?.kind === 'BEGIN' && run.includes(active.id));
  const { kind, attemptId, ...info } = event;
  if (kind === 'RESERVED') {
    reserve(budget, info.requestBytes, info.maxOutputTokens, limits);
    budget.count++;
  } else if (kind === 'REPORTED') {
    budget.spent += info.total_tokens;
  } else halted = true;
  append({ kind, caseId: active.id, attempt: sha(attemptId), ...info });
  console.log(name, active.id, kind, budget.count, budget.spent);
}, multi && study === 'B' ? rememberQuestion : null, limits?.limit ?? limit);

async function execute() {
  if (real) {
    const settings = replayProvider(parseEnv(readFileSync(join(root, '.env'), 'utf8')));
    assert.equal(settings.model, model);
    key = settings.key;
  }
  const path = file(usage);
  if (existsSync(path)) {
    assert.equal(realpathSync(path), path);
    const records = lines(usage);
    assert(records.length % 2 === 0);
    for (let i = 0; i < records.length; i += 2) {
      const a = records[i], b = records[i + 1];
      assert(a.kind === 'RESERVED' && b.kind === 'REPORTED' && a.attempt === b.attempt && a.name !== name,
        'Previous usage unresolved or batch already sent');
      reserve(budget, a.requestBytes, a.maxOutputTokens, limits);
      budget.count++;
      budget.spent += settle({ input: b.prompt_tokens, output: b.completion_tokens,
        total: b.total_tokens, bytes: a.requestBytes, maxOutput: a.maxOutputTokens });
    }
  }
  await services();
  log = openSync(path, 'a', 0o600);
  const history = file(progress);
  if (!existsSync(history)) writeFileSync(history, '', { flag: 'wx' });
  assert.equal(realpathSync(history), history);
  const offset = lines(progress).length;
  proxy = await budgetProxy({ async exchange(...args) {
    assert(!halted);
    try { return await gate.exchange(...args); }
    catch (error) { halted = true; throw error; }
  } }, token, send);
  const test = study === 'B' ? 'PracticeMemoryLiveIT' : faith ? 'FidelityDialogueLiveIT'
    : multi ? 'FactDialogueLiveIT' : 'FactPlanningLiveIT';
  const java = join(project, 'backend', 'src', 'test', 'java', 'cn', 'edu', 'whu', 'zhizhida');
  const digest = source => sha(readFileSync(join(java, source + '.java'), 'utf8').replaceAll('\r\n', '\n'));
  const plan = { study, arm, model, run, real, started: new Date().toISOString(),
    fixture: digest((study === 'A' ? 'interview/' : 'learning/') + test), config: digest('P0Study') };
  if (faith && study === 'A') plan.driver = digest('interview/FactDialogueLiveIT');
  if (multi || faith) {
    const main = join(project, 'backend/src/main/java');
    const files = readdirSync(main, { recursive: true }).filter(f => f.endsWith('.java'))
      .map(f => f.replaceAll('\\', '/')).sort();
    plan.source = sha(JSON.stringify(files.map(f => [f, sha(readFileSync(join(main, f), 'utf8').replaceAll('\r\n', '\n'))])));
    if (baseline) assert.equal(plan.source, faith ? fidelitySource : 'e45645cc3900d532a22547f300e97dd5511c393eb69def76c02659ab2725a7ea');
    if (faith && !baseline) assert.notEqual(plan.source, fidelitySource);
  }
  writeFileSync(file(name + '.json'), JSON.stringify(plan), { flag: 'wx' });
  Object.assign(env, { RUN_REAL_AGENT_EVAL: 'true', P0_DIR: stage, P0_STUDY: study, P0_ARM: arm,
    P0_PROXY: proxy.url, P0_TOKEN: token, P0_CASES: run.join(','),
    DEEPSEEK_API_KEY: token, AI_API_KEY: token, DEEPSEEK_BASE_URL: proxy.url,
    JAVA_TOOL_OPTIONS: '-XX:-UsePerfData -XX:ActiveProcessorCount=4 -XX:TieredStopAtLevel=1 -Dfile.encoding=UTF-8 "-Duser.home=' + dir + '" "-Djava.io.tmpdir=' + dir + '"' });
  let partial = '';
  const rejections = [];
  const result = await capture(findExecutable('mvn'), ['-o', '-B', '-ntp', '-Djacoco.skip=true',
    '-Dmaven.repo.local=' + join(root, '.m2', 'repository'),
    '-Dit.test=' + test, 'test-compile', 'failsafe:integration-test', 'failsafe:verify'],
    { cwd: join(project, 'backend'), env, timeout: faith || (multi && study === 'A') ? 270000 : 230000,
      onOutput: data => {
        const parts = (partial + data).split(/\r?\n/);
        partial = parts.pop();
        for (const line of parts) {
          if (/Compiling \d+ source|\[INFO\] Running cn/.test(line)) console.log('Maven', name, 'in progress');
          const rejection = parseRejection(line);
          if (rejection) rejections.push(rejection);
        }
      } });
  if (result.code !== 0) writeFileSync(file(name + '.log'), result.output, { flag: 'wx' });
  assert.equal(result.code, 0, 'Inspect local Maven output in ' + name + '.log');
  const events = lines(progress).slice(offset);
  assert.deepEqual(events.map(e => e.kind + ':' + e.id), run.flatMap(id => ['BEGIN:' + id, 'RESULT:' + id]));
  const rows = events.filter(e => e.kind === 'RESULT').map(e => ({ id: e.id, ...e.row }));
  if (v2 || multi || faith) {
    const calls = lines(usage).filter(e => e.name === name && e.kind === 'RESERVED');
    for (const row of rows) {
      const ids = calls.filter(c => c.caseId === row.id).map(c => c.attempt);
      row.rejections = rejections.filter(r => ids.includes(r.attemptId))
        .map(({attemptId, ...reason}) => ({call:ids.indexOf(attemptId) + 1, ...reason}));
      if (faith && study === 'B' && batches[name].regression) row.lookupHint = lookupHints.splice(0, ids.length)[0];
      if (faith) row.answerSources = answerSources.splice(0, ids.length);
      if (multi && study === 'B') {
        row.guidance = guidance.splice(0, ids.length);
        if (row.repairs) row.beforeRepair = questions.get(ids[0]) ?? null;
      }
    }
  }
  writeFileSync(file(name + '-rows.json'), JSON.stringify(rows, null, 2), { flag: 'wx' });
  for (const row of rows) console.log(row.id, row.status, row.error || '');
  assert(!halted && run.every(id => lines(usage).some(e => e.name === name && e.caseId === id && e.kind === 'REPORTED')),
    'Inspect missing or unconfirmed usage before proceeding');
}

console.log('Local evidence:', dir);
try {
  await execute();
} finally {
  await proxy?.close();
  if (log !== undefined) closeSync(log);
  closeSync(lock);
  unlinkSync(file('active'));
  const owned = (await docker('ps', '--no-trunc', '-q', '--filter', 'label=' + tag)).split(/\s+/).filter(Boolean);
  assert(owned.every(id => /^[a-f0-9]{64}$/.test(id)));
  if (owned.length) await docker('stop', '-t', '5', ...owned);
}
