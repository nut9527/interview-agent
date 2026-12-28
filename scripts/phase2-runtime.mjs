// 只接入本轮 Docker 数据库。真实密钥留在进程内，Java 仅持有本地计量代理的一次性凭据。
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile, rm, open, appendFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { PROJECT_ROOT as root, parseEnv, findExecutable, capture, assertPortFree, stopChild, waitForHttp, acceptsBackend } from './dev.mjs';
import { browserEnvironment } from './browser/browser-stack.mjs';
import { budgetProxy } from './closeout-budget.mjs';
import { replayProvider, replayRequestGate } from './generate-branch-replay.mjs';

export const sha = text => createHash('sha256').update(text).digest('hex');
export const origin = 'http://127.0.0.1:18080';
export async function withStack(limit, action, { slots = 4, onRecord, beforeSend, promptLayout, alternate = false } = {}) {
  assert(Number.isInteger(slots) && slots >= 1 && slots <= 20);
  const { key, model } = replayProvider(parseEnv(await readFile(join(root, '.env'), 'utf8')));
  const jar = await realpath(resolve(root, process.env.PHASE2_JAR || 'backend/target/zhizhida-backend-0.1.0-SNAPSHOT.jar'));
  const actual = await realpath(root);
  assert(jar.startsWith(actual + sep) && jar.endsWith('.jar'));
  const parent = join(root, '.runtime');
  await mkdir(parent, { recursive: true });
  assert.equal(await realpath(parent), join(actual, '.runtime'));
  const docker = findExecutable('docker'), mysql = findExecutable('mysql');
  const [sqlPort,redisPort,httpPort]=alternate ? [13309,16380,18081] : [13308,16379,18080];
  const endpoint = 'http://127.0.0.1:' + httpPort;
  for (const port of [sqlPort,redisPort,httpPort]) await assertPortFree(port);
  const dir = await mkdtemp(join(parent, 'phase2-'));
  console.log('Temporary evidence:', dir);
  const tmp = join(dir, 'tmp');
  await mkdir(tmp);
  await writeFile(join(dir, 'empty.properties'), '');
  const password = randomUUID(), local = randomUUID(), tag = 'zhizhida.phase2=' + randomUUID();
  const env = browserEnvironment(process.env, { dir, password });
  if (promptLayout) {
    assert(['legacy','rules','prefix','recovery','hybrid','quality','scoped','scoped_prefix'].includes(promptLayout));
    env.INTERVIEW_RUNS_PROMPT_LAYOUT=promptLayout.toUpperCase();
  }
  if (alternate) {
    env.SPRING_DATASOURCE_URL=env.SPRING_DATASOURCE_URL.replace(':13308/', ':'+sqlPort+'/');
    env.REDIS_PORT=env.REDIS_RATE_PORT=String(redisPort);
    env.SERVER_PORT=String(httpPort);
  }
  const db = { ...env, MYSQL_PASSWORD: password };
  const seen = new Set(), calls = new Map();
  let stopped = false, proxy, java, log;
  const abort = () => { stopped = true; };
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  const record = async (file, data) => {
    await appendFile(join(dir, file + '.jsonl'), JSON.stringify(data) + '\n');
    if (onRecord && (file === 'usage' || file === 'manifest')) await onRecord(file, data);
  };
  const gate = { async exchange(id, body, send) {
    assert(!stopped && seen.size < limit && !seen.has(id), 'Attempt budget exhausted');
    seen.add(id);
    const request = JSON.parse(body);
    beforeSend?.(request, model);
    const at = Date.now();
    const entry = { id, toolsOffered: (request.tools ?? []).map(t => t.function.name),
      received: request.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id),
      systemSha: sha(request.messages[0].content) };
    const actions = request.messages.filter(m => m.role === 'user')
      .map(m => /"allowedActions"\s*:\s*(\[(?:\s*"(?:ADVANCE|FOLLOW_UP|FINISH)"\s*,?)+\])/.exec(m.content)?.[1])
      .find(Boolean);
    if (actions) entry.allowed = JSON.parse(actions);
    // 合成输入在内存中只用于检查摘要是否确实可见，不存储提示词。
    const messages = JSON.stringify(request.messages);
    calls.set(id, { entry, messages });
    const guard = replayRequestGate(model, async row => {
      if (row.kind === 'UNKNOWN') stopped = true;
      if (row.kind === 'REPORTED') Object.assign(entry, { input: row.prompt_tokens, output: row.completion_tokens,
        tokens: row.total_tokens, cache: row.prompt_cache_hit_tokens, ms: Date.now() - at });
      await record('usage', row);
    }, async row => {
      const first = row.choices[0];
      entry.toolsRequested = first.toolCalls.map(({id, name}) => ({id, name}));
      try { const choice = JSON.parse(first.content); entry.phase = choice?.phase; } catch { /* tool call */ }
      await record('candidates', row);
    }, 1);
    try { return await guard.exchange(id, body, send); }
    catch (e) { stopped = true; console.error('Model gate stopped', e.name, e.cause?.code || ''); throw e; }
  } };
  async function dc(args) {
    const result = await capture(docker, args, { env: { ...process.env, TEMP: tmp, TMP: tmp, MYSQL_PASSWORD: password }, timeout: 55000 });
    assert.equal(result.code, 0, 'Docker ' + args[0] + ' failed');
    return result.output.trim();
  }
  function sql(query) {
    return new Promise((ok, fail) => {
      const child = execFile(mysql, ['--no-defaults', '--protocol=TCP', '-h127.0.0.1', '-P'+sqlPort, '-uit_user',
        '--default-character-set=utf8mb4', '--batch', '--skip-column-names', '--raw', 'browser_e2e'],
      { cwd: dir, env: db, timeout: 12000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out, stderr) => {
        if (err) fail(new Error('Local SQL check failed ' + (stderr.match(/ERROR \d+/)?.[0] ?? '')));
        else ok(out.trim());
      });
      child.stdin.on('error', () => {});
      child.stdin.end(query + ';\n');
    });
  }
  try {
    const opt = ['run', '-d', '--pull=never', '--label', tag];
    const id = await dc([...opt, '--tmpfs', '/var/lib/mysql:rw', '-p', '127.0.0.1:'+sqlPort+':3306',
      '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=yes', '-e', 'MYSQL_USER=it_user', '-e', 'MYSQL_PASSWORD',
      '-e', 'MYSQL_DATABASE=browser_e2e', 'mysql:8.4']);
    assert.match(id, /^[a-f0-9]{64}$/);
    await dc([...opt, '--tmpfs', '/data:rw', '-p', '127.0.0.1:'+redisPort+':6379', 'redis:7.4.2',
      'redis-server', '--appendonly', 'no', '--maxmemory-policy', 'noeviction']);
    await dc(['exec', id, 'sh', '-c', 'for i in $(seq 1 45); do MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -u it_user browser_e2e -e "SELECT 1" && exit 0; sleep 1; done; exit 1']);
    assert.equal(await sql('SELECT 1'), '1');
    proxy = await budgetProxy(gate, local, async body => {
      const res = await fetch('https://api.deepseek.com/chat/completions', { method: 'POST', redirect: 'error',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(32000) });
      const data = Buffer.from(await res.arrayBuffer());
      assert(data.length <= 1048576);
      return { status: res.status, body: data };
    });
    Object.assign(env, { AI_PROVIDER: 'deepseek', DEEPSEEK_MODEL: model, AI_API_KEY: local, DEEPSEEK_API_KEY: local,
      DEEPSEEK_BASE_URL: proxy.url, DEEPSEEK_THINKING: 'disabled', SPRING_DATASOURCE_USERNAME: 'it_user',
      INTERVIEW_RUNS_MAX_ACTIVE: String(slots), AI_MAX_CONCURRENT_CALLS: String(slots),
      INTERVIEW_RUNS_LOOP_POLICY: 'A1', INTERVIEW_ADAPTIVE_ROUTING_ENABLED: 'true',
      INTERVIEW_RUNS_CLAIM_BINDING_ENABLED: 'true', INTERVIEW_MATERIAL_ANALYSIS_ENABLED: 'false',
      INTERVIEW_SHADOW_REVIEW_ENABLED: 'false', QUOTA_REGISTER_PER_MINUTE: '50', DEMO_ENABLED: 'false' });
    log = await open(join(dir, 'backend.log'), 'wx');
    java = spawn(findExecutable('java'), ['-XX:-UsePerfData', '-Djava.io.tmpdir=' + tmp, '-jar', jar],
      { cwd: dir, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', log.fd, log.fd] });
    await waitForHttp(endpoint + '/api/health/ready', acceptsBackend,
      { timeout: 65000, alive: () => !stopped && java.exitCode === null });
    console.log('Ready', model, 'A1, max requests', limit);
    await record('manifest', { model, limit, jarSha256: sha(await readFile(jar)), at: new Date().toISOString() });
    await action({ dir, sql, calls, record, endpoint, live: () => !stopped && seen.size < limit });
    assert(!stopped, 'Run aborted or unknown usage');
  } finally {
    try {
      if (java) await stopChild(java);
      await log?.close();
      await proxy?.close();
    } finally {
      const owned = (await dc(['ps', '-aq', '--no-trunc', '--filter', 'label=' + tag])).split(/\s+/).filter(Boolean);
      assert(owned.every(i => /^[a-f0-9]{64}$/.test(i)));
      if (owned.length) await dc(['rm', '--force', '--volumes', ...owned]);
      assert.equal(await realpath(tmp), tmp);
      await rm(tmp, { recursive: true, maxRetries: 4, retryDelay: 250 });
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
      console.log('Requests', seen.size, 'reported tokens', [...calls.values()].reduce((n, c) => n + (c.entry.tokens ?? 0), 0));
    }
  }
}
