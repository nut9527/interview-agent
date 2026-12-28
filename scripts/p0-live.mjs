// 只有 --real 才读项目凭据。--probe 使用本地协议替身，旧组模拟拒绝，新组验证完整调用链。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { Agent, request as httpsRequest } from 'node:https';
import { connect } from 'node:tls';
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { budgetProxy } from './closeout-budget.mjs';
import { capture, findExecutable, parseEnv, PROJECT_ROOT as root } from './dev.mjs';
import { replayProvider, replayRequestGate } from './generate-branch-replay.mjs';
import { acceptance, batches as original, retest, studyLimits, model, limit, reserve, settle, sha } from './eval/interview/p0/p0-design.mjs';
import { fidelity, fidelityLimits, fidelitySource } from './eval/interview/p0/p0-design.mjs';
import { parseRejection } from './behavior-diagnostics.mjs';
import { fingerprint, noHintAttempt, noHintBatches, prefixBatches, prefixLimits, recoveryAttempt, recoveryBatches,
  recoveryBudget, traceCalls } from './eval/interview/p0/p0-prefix.mjs';
import { pairBatches, pairLimits, retryBatches, retryLimits, sessionBatch, sessionGate, sessionLimits, sessionStop,
  fixLimits, groundedLimits, v3Batches, v3Limits } from './eval/interview/p0/p0-session-budget.mjs';
import { pairRun } from './eval/interview/p0/p0-pair-run.mjs';

const [flag, name, ...extra] = process.argv.slice(2);
const real = flag === '--real';
const pairRetry = Object.hasOwn(retryBatches, name);
const pairV3 = Object.hasOwn(v3Batches, name);
const paired = pairV3 || pairRetry || Object.hasOwn(pairBatches, name);
const sessionV3 = name === 'sessionV3';
if (sessionV3) assert.equal(flag, '--probe', 'sessionV3 is an offline probe only');
const v3Grounded = name === 'v3Grounded';
const v3Fix = name === 'v3Fix' || v3Grounded;
const fixName = v3Grounded ? 'v3-grounded' : 'v3-fix';
const sessionTrial = name === 'sessionTrial' || paired || sessionV3 || v3Fix;
// 这些布局仅对本地协议替身开放，不加入任何真实批次或恢复序列。
const probeLayouts = { prefixRound:'ROUND_PREFIX', prefixRules:'RULES_PREFIX', prefixFact:'FACT_PREFIX' };
const roundProbe = Object.hasOwn(probeLayouts, name);
if (roundProbe) assert.equal(flag, '--probe', name + ' is an offline probe only');
const factProbe = name === 'prefixFact';
const rulesProbe = name === 'pairFinal' || name === 'pairFinalRetry' || name === 'v3Final' ? null
  : sessionTrial ? { session:true, singleRepair:pairRetry, sessionV3:sessionV3 || pairV3 || v3Fix, v3Fix }
  : name === 'prefixRules' || factProbe ? { factProbe } : null;
const v2 = Object.hasOwn(retest, name);
const multi = Object.hasOwn(acceptance, name);
const resumeB = name === 'prefixNoHintRecovery';
const recovery = real && extra.length === 2 && extra[0] === '--resume-after'
  && (resumeB ? extra[1] === noHintAttempt : extra[1] === recoveryAttempt && Object.keys(recoveryBatches).slice(2).includes(name));
const prefix = sessionTrial || roundProbe || recovery || Object.hasOwn(prefixBatches, name);
const faith = prefix || Object.hasOwn(fidelity, name);
const batches = v3Fix ? { [name]:v3Batches.v3Session } : pairV3 ? v3Batches : pairRetry ? retryBatches : paired ? pairBatches
  : sessionV3 ? { sessionV3:{ ...sessionBatch, variant:'SESSION_PREFIX_V3' } } : sessionTrial ? { sessionTrial:sessionBatch }
  : roundProbe ? { [name]:{ ...prefixBatches.prefixFinal, variant:probeLayouts[name] } }
  : recovery ? (resumeB ? noHintBatches : recoveryBatches)
  : prefix ? prefixBatches : faith ? fidelity : multi ? acceptance : v2 ? retest : original;
assert((!extra.length || recovery || paired) && (real || flag === '--probe') && Object.hasOwn(batches, name),
  'node --experimental-strip-types scripts/p0-live.mjs --probe|--real ' + Object.keys(batches).join('|'));
const { study, arm, cases, baseline } = batches[name];
const limits = v3Fix ? (v3Grounded ? groundedLimits : fixLimits) : pairV3 ? v3Limits : pairRetry ? retryLimits : paired ? pairLimits : sessionTrial ? sessionLimits : prefix ? prefixLimits : faith ? fidelityLimits[batches[name].regression ? batches[name].version : study]
  : multi ? studyLimits[study] : undefined;
const runtime = join(root, '.runtime');
mkdirSync(runtime, { recursive: true });
assert.equal(realpathSync(runtime), join(realpathSync(root), '.runtime'));
if (real && v3Grounded) (await import('./eval/interview/p0/p0-v3-fix-study.mjs')).verifyFixOpening();
const folder = v3Fix ? 'p0-live-' + fixName : sessionTrial ? 'p0-live-session' : prefix ? 'p0-live-prefix' : faith ? 'p0-live-faith-' + study + '-' + batches[name].version
  : multi ? 'p0-live-multi-' + study : v2 ? 'p0-live-v2' : 'p0-live-v1';
const pair = paired ? pairRun(runtime, real, name, extra) : null;
const dir = pair?.dir ?? (real ? join(runtime, folder) : mkdtempSync(join(runtime, 'p0-live-probe-')));
// 两次独立单场各自使用独占目录，进程异常退出后也不能从零重开。
if (real) mkdirSync(dir, { recursive: !v3Fix });
assert.equal(realpathSync(dir), dir);
const file = key => join(dir, key);
const lines = key => readFileSync(file(key), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const project = baseline ? join(runtime, faith ? 'p0-origin-f1cb3bd'
  : multi ? 'p0-origin-33d68d3' : 'p0-origin-32622fa') : root;
assert.equal(realpathSync(join(project, 'backend')), join(project, 'backend'));
const stage = baseline ? join(project, '.runtime', real ? folder : relative(runtime, dir)) : dir;
mkdirSync(stage, {recursive:true});
assert.equal(realpathSync(stage), stage);
if (sessionTrial) assert.equal(readdirSync(dir).length, 0, 'Session trial already started. No restart allowed.');
const lock = openSync(file('active'), 'wx');
const token = randomUUID();
const password = randomUUID();
const budget = { spent: 0, count: 0, held: 0 };
const usage = 'usage.jsonl';
const progress = join(relative(dir, stage), 'progress.jsonl');
const run = sessionTrial ? cases : prefix && !real ? (study === 'A' ? ['e01','e02','e03'] : ['f01','f02','f03','f04','f05','f06'])
  : real || study === 'B' ? cases : cases.slice(0, 1);
let key, log, traceLog, proxy, halted = false;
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
const host = 'api.deepseek.com';
let verified, blocked;
// 同一解析地址的证书链也可能变化。握手不发送 HTTP，交给 POST 的必须是刚通过校验的原连接。
async function verifiedConnection() {
  const targets = await lookup(host, { all:true });
  const deadline = Date.now() + 7000;
  // 同题对照有时只解析到一个地址。允许在原有时限内重做握手，绝不重发 POST。
  const attempts = (paired || v3Fix) && targets.length ? Math.max(12, targets.length * 3) : targets.length * 3;
  for (let i = 0; i < attempts && Date.now() < deadline; i++) {
    const target = targets[i % targets.length];
    const socket = connect({ host:target.address, port:443, servername:host, rejectUnauthorized:true });
    socket.setTimeout(Math.max(1, Math.min(1800, deadline - Date.now())), () => socket.destroy(new Error('TLS timeout')));
    try {
      await once(socket, 'secureConnect');
      assert(socket.authorized && !socket.destroyed);
      socket.setTimeout(0);
      return socket;
    } catch (error) {
      socket.destroy();
      console.log('TLS preflight rejected', /^[A-Z0-9_]{1,48}$/.test(error.code) ? error.code : 'UNAVAILABLE');
    }
  }
  throw new Error('No verified TLS connection. No request sent.');
}
async function recoveryPost(body, headers, signal) {
  const socket = verified;
  verified = undefined;
  const agent = new Agent({ keepAlive:false });
  agent.createConnection = () => {
    assert(socket.authorized && !socket.destroyed && socket.servername === host);
    return socket;
  };
  try {
    const req = httpsRequest({ hostname:host, servername:host, path:'/chat/completions', method:'POST', agent,
      rejectUnauthorized:true, headers:{ ...headers, 'Content-Length':body.length }, signal });
    const received = once(req, 'response');
    req.end(body);
    const [response] = await received;
    const chunks = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      assert(length <= 1048576);
      chunks.push(chunk);
    }
    return { status:response.statusCode, body:Buffer.concat(chunks) };
  } finally {
    agent.destroy();
    socket.destroy();
  }
}
async function send(body, id) {
  if (faith) {
    const request = JSON.parse(body.toString('utf8'));
    const content = request.messages.at(-1)?.content;
    if (prefix) {
      writeFileSync(traceLog, JSON.stringify({ attempt: sha(id), trace: fingerprint(request) }) + '\n');
      fsyncSync(traceLog);
    }
    if (study === 'B' && (prefix || batches[name].regression)) lookupHints.push(typeof content === 'string' && content.includes('"pairedLookup"'));
    answerSources.push(typeof content === 'string' && content.includes('answerSources='));
    if (prefix && !real) return (await import('./eval/interview/p0/p0-probe.mjs')).probeReply(request, rulesProbe, sessionTrial);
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
  const signal = AbortSignal.timeout(23500);
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  let reply;
  if (recovery || sessionTrial) reply = await recoveryPost(body, headers, signal);
  else {
    const response = await fetch('https://' + host + '/chat/completions', {
      method: 'POST', redirect: 'error', signal, headers, body,
    });
    reply = { status:response.status, body:Buffer.from(await response.arrayBuffer()) };
  }
  assert(reply.body.length <= 1048576);
  if (reply.status >= 200 && reply.status < 300) assert.equal(JSON.parse(reply.body).model, model);
  return reply;
}

// 仅保留合成记忆题修复前可解析的下一问，禁止归档模型原始响应或工具参数。
const questions = new Map();
function rememberQuestion({ attemptId, choices }) {
  let next;
  try { next = JSON.parse(choices[0]?.content)?.result?.nextQuestion; } catch { return; }
  if (typeof next === 'object') next = next?.content ?? next?.question;
  if (typeof next === 'string' && next.length <= 600) questions.set(sha(attemptId), next);
}
let pending;
const gate = sessionTrial ? sessionGate({
  pair:pair?.pair, single:v3Fix ? name : undefined,
  async preflight() { if (real) verified = await verifiedConnection(); },
  append: event => {
    append(event);
    const { count, spent, held } = gate.budget;
    console.log(name, event.caseId, event.kind, count, 'spent', spent, 'held', held,
      'available', limits.cap - spent - held, 'bytes', event.requestBytes ?? '-');
  },
}) : replayRequestGate(model, async event => {
  const active = lines(progress).at(-1);
  assert(active?.kind === 'BEGIN' && run.includes(active.id));
  const { kind, attemptId, ...info } = event;
  if (kind === 'RESERVED') {
    const { requestBytes, maxOutputTokens } = info;
    const planned = { caseId:active.id, attempt:sha(attemptId), requestBytes, maxOutputTokens };
    try {
      reserve({ count:budget.count, spent:budget.spent + budget.held }, requestBytes, maxOutputTokens, limits);
    } catch (error) {
      if (resumeB && error.message === 'P0 study budget exhausted') blocked = { ...planned, reason:'BUDGET' };
      throw error;
    }
    if (recovery) {
      try { verified = await verifiedConnection(); }
      catch (error) {
        if (resumeB) blocked = { ...planned, reason:'TLS_PREFLIGHT' };
        throw error;
      }
    }
    budget.count++;
    pending = info;
  } else if (kind === 'REPORTED') {
    budget.spent += settle({ input: info.prompt_tokens, output: info.completion_tokens, total: info.total_tokens,
      bytes: pending.requestBytes, maxOutput: pending.maxOutputTokens });
  } else halted = true;
  append({ kind, caseId: active.id, attempt: sha(attemptId), ...info });
  console.log(name, active.id, kind, budget.count, budget.spent, 'prior hold', budget.held);
}, multi && study === 'B' ? rememberQuestion : null, limits?.limit ?? limit);

async function execute() {
  if (real) {
    const settings = replayProvider(parseEnv(readFileSync(join(root, '.env'), 'utf8')));
    assert.equal(settings.model, model);
    key = settings.key;
  }
  const path = file(usage);
  if (sessionTrial) {
    log = openSync(path, 'wx', 0o600);
  } else if (recovery) {
    assert.equal(realpathSync(path), path);
    Object.assign(budget, recoveryBudget(readFileSync(path, 'utf8'), name, extra[1]));
  } else if (existsSync(path)) {
    assert.equal(realpathSync(path), path);
    const records = lines(usage);
    assert(records.length % 2 === 0);
    for (let i = 0; i < records.length; i += 2) {
      const a = records[i], b = records[i + 1];
      assert(a.kind === 'RESERVED' && b.kind === 'REPORTED' && a.attempt === b.attempt && a.name !== name
        && a.name === b.name && a.caseId === b.caseId,
        'Previous usage unresolved or batch already sent');
      reserve(budget, a.requestBytes, a.maxOutputTokens, limits);
      budget.count++;
      budget.spent += settle({ input: b.prompt_tokens, output: b.completion_tokens,
        total: b.total_tokens, bytes: a.requestBytes, maxOutput: a.maxOutputTokens });
    }
  }
  await services();
  if (!sessionTrial) log = openSync(path, 'a', 0o600);
  const history = file(progress);
  if (!existsSync(history)) writeFileSync(history, '', { flag: 'wx' });
  assert.equal(realpathSync(history), history);
  const offset = lines(progress).length;
  proxy = await budgetProxy({ async exchange(...args) {
    assert(!halted);
    try {
      if (sessionTrial) {
        const active = lines(progress).at(-1);
        assert(active?.kind === 'BEGIN' && active.id === run[0]);
      }
      return await gate.exchange(...args);
    }
    catch (error) { halted = true; throw error; }
  } }, token, send);
  const test = study === 'B' ? 'PracticeMemoryLiveIT' : faith ? 'FidelityDialogueLiveIT'
    : multi ? 'FactDialogueLiveIT' : 'FactPlanningLiveIT';
  const java = join(project, 'backend', 'src', 'test', 'java', 'cn', 'edu', 'whu', 'zhizhida');
  const digest = source => sha(readFileSync(join(java, source + '.java'), 'utf8').replaceAll('\r\n', '\n'));
  const plan = { study, arm, model, run, real, started: new Date().toISOString(),
    fixture: digest((study === 'A' ? 'interview/' : 'learning/') + test), config: digest('P0Study') };
  if (prefix) {
    plan.variant = batches[name].variant;
    plan.thinking = 'disabled';
    plan.limits = limits;
    plan.protocol = sha(readFileSync(join(root, 'docs/evidence/p0-prefix', v3Fix ? fixName + '.md' : pairV3 ? 'v3-protocol.md' : pairRetry ? 'pair-retry.md' : paired ? 'pair.md' : sessionTrial ? 'session.md' : 'protocol.md'),
      'utf8').replaceAll('\r\n', '\n'));
    if (recovery) plan.recovery = sha(readFileSync(join(root, 'docs/evidence/p0-prefix/recovery.md'), 'utf8').replaceAll('\r\n', '\n'));
    if (resumeB) plan.noHintRecovery = sha(readFileSync(join(root, 'docs/evidence/p0-prefix/no-hint-recovery.md'), 'utf8').replaceAll('\r\n', '\n'));
    if (roundProbe || sessionTrial) {
      // 不改变既有付费组的 P0Study 映射和配置指纹。由账本逐笔核对实际生效的布局。
      delete env.P0_VARIANT;
      env.INTERVIEW_RUNS_PROMPT_LAYOUT = plan.variant;
    } else env.P0_VARIANT = plan.variant;
  }
  if (faith && study === 'A') plan.driver = digest('interview/FactDialogueLiveIT');
  if (multi || faith) {
    const main = join(project, 'backend/src/main/java');
    const files = readdirSync(main, { recursive: true }).filter(f => f.endsWith('.java'))
      .map(f => f.replaceAll('\\', '/')).sort();
    plan.source = sha(JSON.stringify(files.map(f => [f, sha(readFileSync(join(main, f), 'utf8').replaceAll('\r\n', '\n'))])));
    if (baseline) assert.equal(plan.source, faith ? fidelitySource : 'e45645cc3900d532a22547f300e97dd5511c393eb69def76c02659ab2725a7ea');
    if (faith && !baseline) assert.notEqual(plan.source, fidelitySource);
  }
  if (prefix) {
    if (real && !sessionTrial) {
      for (const previous of Object.keys(batches)) {
        if (previous === name) break;
        const prior = JSON.parse(readFileSync(file(previous + '.json'), 'utf8'));
        assert(prior.real && prior.source === plan.source && prior.config === plan.config && prior.protocol === plan.protocol);
        assert.equal(prior.variant, batches[previous].variant);
        if (recovery && previous !== 'prefixLegacy' && previous !== 'prefixFinal') assert.equal(prior.recovery, plan.recovery);
        if (prior.study === study) assert(prior.fixture === plan.fixture && prior.driver === plan.driver);
        const completed = JSON.parse(readFileSync(file(previous + '-rows.json'), 'utf8'));
        const interrupted = resumeB && previous === 'prefixNoHint';
        assert.deepEqual(completed.map(row => row.id), interrupted ? batches[previous].cases.slice(0,1) : batches[previous].cases);
        assert(completed.every(r => r.attempts === lines(usage).filter(e =>
          e.name === previous && e.caseId === r.id && (e.kind === 'REPORTED' ||
            recovery && e.kind === 'UNKNOWN' && e.attempt === (interrupted ? noHintAttempt : recoveryAttempt))).length && r.attempts > 0));
      }
    }
    traceLog = openSync(file(name + '-prefix.jsonl'), 'wx', 0o600);
  }
  pair?.verify(plan);
  writeFileSync(file(name + '.json'), JSON.stringify(plan), { flag: 'wx' });
  Object.assign(env, { RUN_REAL_AGENT_EVAL: 'true', P0_DIR: stage, P0_STUDY: study, P0_ARM: arm,
    P0_PROXY: proxy.url, P0_TOKEN: token, P0_CASES: run.join(','),
    DEEPSEEK_API_KEY: token, AI_API_KEY: token, DEEPSEEK_BASE_URL: proxy.url,
    JAVA_TOOL_OPTIONS: '-XX:-UsePerfData -XX:ActiveProcessorCount=4 -XX:TieredStopAtLevel=1 -Dfile.encoding=UTF-8 "-Duser.home=' + dir + '" "-Djava.io.tmpdir=' + dir + '"' });
  let partial = '';
  const rejections = [];
  const result = await capture(findExecutable('mvn'), ['-o', '-B', '-ntp', '-Djacoco.skip=true',
    '-Dmaven.repo.local=' + join(root, '.m2', 'repository'),
    ...(prefix ? ['-Dzhizhida.build.directory=' + file('build')] : []),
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
    if (sessionTrial && gate.stop) {
      const stop = sessionStop(rows[0], calls, gate.stop);
      writeFileSync(file(name + '-stop.json'), JSON.stringify(stop), { flag:'wx', flush:true });
      console.log('Session stopped', stop.reason, stop.caseId, stop.round, stop.phase, gate.budget);
    }
    if (blocked) {
      // Java 已登记本地尝试，代理没有出站。保留原 progress，单独归档拦截记录。
      const row = rows.find(r => r.id === blocked.caseId);
      assert(row && row.status !== 'SUCCEEDED' && row.ledger.at(-1)?.attempt === blocked.attempt);
      assert(row.attempts === row.ledger.length && !calls.some(c => c.attempt === blocked.attempt));
      const { phase } = row.ledger.pop();
      row.attempts--;
      writeFileSync(file(name + '-stop.json'), JSON.stringify({ ...blocked, phase }), { flag:'wx' });
      console.log('Stopped before dispatch', blocked.reason, blocked.caseId, phase,
        'needed', blocked.requestBytes + 512 + blocked.maxOutputTokens, 'available', limits.cap - budget.spent - budget.held);
    }
    // 停发后测试驱动可能仍完成后续本地题。保留 progress，出站记录只包含实际预占的题。
    if (prefix && halted && study === 'B') {
      const sent = [...new Set(calls.map(c => c.caseId))];
      assert.deepEqual(sent, run.slice(0, sent.length));
      rows.splice(sent.length);
    }
    const traces = prefix ? new Map(lines(name + '-prefix.jsonl').map(r => [r.attempt, r.trace])) : null;
    for (const row of rows) {
      const ids = calls.filter(c => c.caseId === row.id).map(c => c.attempt);
      row.rejections = rejections.filter(r => ids.includes(r.attemptId))
        .map(({attemptId, ...reason}) => ({call:ids.indexOf(attemptId) + 1, ...reason}));
      if (faith && study === 'B' && (prefix || batches[name].regression)) row.lookupHint = lookupHints.splice(0, ids.length)[0];
      if (faith) row.answerSources = answerSources.splice(0, ids.length);
      if (prefix) {
        row.prefix = traceCalls(row, ids.map(attempt => ({ attempt, trace: traces.get(attempt) })),
          study === 'A' ? plan.variant : 'LEGACY');
      }
      if (multi && study === 'B') {
        row.guidance = guidance.splice(0, ids.length);
        if (row.repairs) row.beforeRepair = questions.get(ids[0]) ?? null;
      }
    }
  }
  writeFileSync(file(name + '-rows.json'), JSON.stringify(rows, null, 2), { flag: 'wx' });
  for (const row of rows) console.log(row.id, row.status, row.error || '');
  if (sessionTrial) {
    assert(!gate.stop, 'Session trial stopped: ' + gate.stop?.reason);
    assert(rows[0].status === 'SUCCEEDED' && rows[0].rounds.length === 6, 'Session trial incomplete');
  }
  if (prefix && !real) {
    for (const row of rows) {
      assert.equal(row.status, 'SUCCEEDED');
      if (study === 'A') {
        assert.equal(row.rounds.length, 6);
        if (sessionTrial && rulesProbe?.session) (await import('./eval/interview/p0/p0-probe.mjs')).verifySessionPrefix(row, pairRetry, rulesProbe.sessionV3, v3Fix);
        else if (roundProbe) (await import('./eval/interview/p0/p0-probe.mjs')).verifyRoundPrefix(row, factProbe);
      } else {
        const lookup = plan.variant === 'HINT' && row.targetPair;
        assert.equal(row.lookupHint, lookup);
        assert.equal(row.asked, lookup);
        assert.equal(row.retrieved, lookup ? 2 : 0);
        assert.equal(row.prefix.some(c => c.phase === 'ACTION_TOOL'), lookup);
        assert.equal(row.stale, false);
      }
    }
  }
  assert(!blocked, 'Stopped before dispatch: ' + blocked?.reason);
  assert(!halted && run.every(id => lines(usage).some(e => e.name === name && e.caseId === id && e.kind === 'REPORTED')),
    'Inspect missing or unconfirmed usage before proceeding');
}

console.log('Local evidence:', dir);
try {
  await execute();
} finally {
  await proxy?.close();
  verified?.destroy();
  if (log !== undefined) closeSync(log);
  if (traceLog !== undefined) closeSync(traceLog);
  closeSync(lock);
  unlinkSync(file('active'));
  const owned = (await docker('ps', '--no-trunc', '-q', '--filter', 'label=' + tag)).split(/\s+/).filter(Boolean);
  assert(owned.every(id => /^[a-f0-9]{64}$/.test(id)));
  if (owned.length) await docker('stop', '-t', '5', ...owned);
}
pair?.finish(gate.budget);
