// 只运行隔离的本地 Mock。没有可指定的应用 URL，不接收模型或数据库凭据。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, delimiter, join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { PROJECT_ROOT as root, capture, findExecutable } from './dev.mjs';
import { loadChromium, browserLaunchOptions } from '../frontend/scripts/browser-runtime.mjs';
import { interview } from './browser/phase1-interview.mjs';
import { browserAccount } from './browser/browser-account.mjs';
import { disposableCompose } from './browser/a1-compose.mjs';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('node scripts/verify-a1-compose.mjs [--split] [--repeat=1|2|3] · isolated Mock + A1, no image pulls. See docs/开发与验证.md');
  process.exit(0);
}
assert(args.every(x => x === '--split' || /^--repeat=[123]$/.test(x)));
const split = args.includes('--split');
const repeat = Number(args.find(x => x.startsWith('--repeat='))?.split('=')[1] || 1);
const project = 'zz-a1-' + randomBytes(8).toString('hex');
const runtime = join(root, '.runtime');
await mkdir(runtime, { recursive: true });
assert.equal(await realpath(runtime), join(await realpath(root), '.runtime'));
const local = async p => {
  const file = await realpath(resolve(root, p));
  assert(file.startsWith(root + sep), 'Only project-local artifacts can be mounted');
  return file;
};
const jar = await local(process.env.BROWSER_BACKEND_JAR || 'backend/target/zhizhida-backend-0.1.0-SNAPSHOT.jar');
const dist = await local(process.env.BROWSER_FRONTEND_DIST || 'frontend/dist');
assert(jar.endsWith('.jar') && /^dist[\w-]*$/.test(basename(dist)));
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const artifact = { jar: await hash(jar), index: await hash(join(dist, 'index.html')) };
const docker = findExecutable('docker'), work = await mkdtemp(join(runtime, 'a1-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMW6432|LANG|JAVA_HOME)$/i.test(k)));
const secrets = [];
for (const name of ['MYSQL_PASSWORD', 'MYSQL_ROOT_PASSWORD', 'VECTOR_POSTGRES_PASSWORD', 'AGENT_VECTOR_PG_PASSWORD']) {
  env[name] = randomUUID();
  secrets.push(env[name]);
}
Object.assign(env, { TMP: work, TEMP: work, TMPDIR: work, AI_PROVIDER: 'mock',
  MYSQL_IMAGE: 'mysql:8.4', COMPOSE_DISABLE_ENV_FILE: '1', MAVEN_OPTS: '-XX:-UsePerfData -Djava.io.tmpdir="' + work + '" -Duser.home="' + work + '"' });
const settings = ['compose', '-p', project, '--env-file', join(work, 'empty.env')];
const manifest = join(work, 'isolated.json');
const check = message => console.log('[a1] ' + message);
const abort = new AbortController();
let browser, owned = false;
const interrupt = () => { abort.abort(); void browser?.close(); };
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);

async function cli(args, cleanup = false) {
  const result = await promisify(execFile)(docker, args, { env, windowsHide: true, cwd: work,
    signal: cleanup ? undefined : abort.signal, timeout: args.includes('up') ? 250000 : 45000 });
  return result.stdout.trim();
}
const compose = (...args) => cli([...settings, '-f', manifest, ...args]);

// 用本地 Maven 缓存编译与 Dockerfile 相同的 BGE 服务和健康检查，不挂载整个仓库。
async function prepare() {
  await writeFile(join(work, 'empty.env'), '');
  const base = ['-f', join(root, 'docker-compose.yml')];
  if (split) base.push('-f', join(root, 'docker-compose.split.yml'));
  const source = JSON.parse(await cli([...settings, '--profile', 'app', ...base, 'config', '--format', 'json']));
  const embedding = join(work, 'embedding'), lib = join(embedding, 'lib');
  await mkdir(lib, { recursive: true });
  const repo = await local('.m2/repository'), cp = join(work, 'classpath');
  const run = async (tool, params) => {
    const r = await capture(findExecutable(tool), params, { env, timeout: 90000, signal: abort.signal });
    assert.equal(r.code, 0, tool + ': ' + r.output.slice(-600));
  };
  await run('mvn', ['-o', '-B', '-ntp', '-f', 'services/embedding/pom.xml', '-Dmaven.repo.local=' + repo,
    'dependency:build-classpath', '-DincludeScope=runtime', '-Dmdep.outputFile=' + cp]);
  for (const path of (await readFile(cp, 'utf8')).trim().split(delimiter)) {
    assert((await realpath(path)).startsWith(repo + sep) && path.endsWith('.jar'));
    await copyFile(path, join(lib, basename(path)));
  }
  await run('javac', ['-J-XX:-UsePerfData', '-proc:none', '-encoding', 'UTF-8', '-cp', join(lib, '*'),
    '-d', embedding, 'backend/docker/Healthcheck.java', 'services/embedding/src/main/java/cn/edu/whu/zhizhida/embedding/EmbeddingServer.java']);
  await mkdir(join(work, 'library'));
  await writeFile(join(work, 'library', 'synthetic.md'), material);
  const model = disposableCompose(source, { project, split, root, work, jar, dist,
    nginx: process.env.A1_NGINX_IMAGE || 'nginx:1.27-alpine' });
  const images = [...new Set(Object.values(model.services).map(s => s.image))];
  const ids = (await cli(['image', 'inspect', '--format', '{{.Id}}', ...images])).split(/\s+/);
  assert.equal(ids.length, images.length);
  check(JSON.stringify({ project, split, repeat, artifact, images: Object.fromEntries(images.map((s, i) => [s, ids[i]])) }));
  await writeFile(manifest, JSON.stringify(model), { flag: 'wx', mode: 0o600 });
  assert.equal(await compose('ps', '-aq'), '');
  owned = true;
  check('启动隔离的 MySQL、Redis、RocketMQ、检索与应用');
  await compose('up', '-d', '--pull', 'never', '--no-build');
  // up -d 只保证前端已启动。分进程的 Worker 也不在前端的依赖链中。
  const required = split ? ['frontend', 'backend', 'worker'] : ['frontend', 'backend'];
  const deadline = Date.now() + 90000;
  for (;;) {
    const states = (await compose('ps', '--format', '{{.Health}}', ...required)).split(/\s+/);
    if (states.length === required.length && states.every(state => state === 'healthy')) break;
    if (Date.now() >= deadline || states.includes('unhealthy')) throw new Error('应用未就绪 ' + states.join(','));
    await sleep(1500, undefined, { signal: abort.signal });
  }
  const port = await compose('port', 'frontend', '80');
  assert.match(port, /^127\.0\.0\.1:\d+$/);
  const origin = 'http://' + port;
  const health = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(10000) });
  assert.equal((await health.json()).data.aiProvider, 'mock');
  assert.equal((await fetch(origin + '/api/health/ready', { signal: AbortSignal.timeout(10000) })).status, 200);
  return origin;
}

// 等待真实 pgvector 发布合成文档，再通过 MCP 检索，禁止用词项回退冒充向量成功。
const marker = 'AmberTransactionReceipt';
const material = '# 合成事务回执\n\n' + marker + ' 订单去重需要事务回执核对，不能只看缓存。';
async function checkSearch() {
  const query = "SELECT count(*) FROM global_knowledge_vectors JOIN global_knowledge_manifests USING (generation) WHERE published AND content_sha256='" +
    createHash('sha256').update(material).digest('hex') + "'";
  for (let n = 0; n < 60; n++) {
    const count = await compose('exec', '-T', 'pgvector', 'psql', '-U', 'postgres', '-d', 'agent_vectors', '-Atqc', query);
    if (Number(count) > 0) {
      const payload = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'reference_search', arguments: { query: marker, topK: 3 },
      } };
      const result = JSON.parse(await compose('exec', '-T', 'mcp-reference', 'node', '-e',
        "fetch('http://127.0.0.1:18091/mcp',{method:'POST',body:process.argv[1]}).then(r=>r.text()).then(console.log)", JSON.stringify(payload)));
      assert.equal(result.result?._meta?.mode, 'hybrid');
      const hits = JSON.parse(result.result.content[0].text);
      assert(hits.some(h => h.summary.includes(marker) && h.url.startsWith('/knowledge?reference=global-')));
      check('合成资料已发布 ' + count + ' 个向量，MCP 混合检索返回对应站内来源');
      return;
    }
    await sleep(1000);
  }
  throw new Error('合成文章未在规定时间内发布向量');
}

async function runFlow(origin, n) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 980 } });
  const errors = [];
  context.setDefaultTimeout(25000);
  context.on('weberror', issue => errors.push(issue.error().message));
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  try {
    const account = await browserAccount(page, { origin, secrets, check });
    await account.login();
    const { finished, completed } = await interview(account);
    const other = await browserAccount(page, { origin, secrets, check });
    for (const [session, count] of [[finished, 7], [completed, 4]]) {
      assert.equal(session.agent.executionMode, 'mock');
      const url = '/api/interviews/sessions/' + session.sessionId;
      const runs = await account.api(url + '/runs');
      assert.equal(runs.length, count);
      assert.equal(new Set(runs.map(r => r.runId)).size, count);
      assert(runs.every(r => r.status === 'SUCCEEDED'));
      const denied = await fetch(origin + url, { headers: { Authorization: 'Bearer ' + other.token },
        signal: AbortSignal.timeout(10000), redirect: 'error' });
      assert.equal(denied.status, 404);
    }
    assert.deepEqual(errors, []);
    check('第 ' + n + ' 组通过 · 六轮及关联三轮 11 个唯一成功任务，双账号隔离');
  } catch (error) {
    console.error('[a1] 页面 ' + new URL(page.url()).pathname + ', JS errors=' + errors.length);
    throw error;
  } finally {
    await context.close();
  }
}

async function checkDatabase() {
  // 每组另有一次旧材料开场。按任务核验唯一提交事件，不能用全局总数抵消重复与缺失。
  const sql = "SELECT COUNT(*), SUM(status='SUCCEEDED' AND route='TOOL' AND config_json->>'$.loopPolicy'='A1'" +
    " AND config_json->>'$.provider'='MOCK' AND config_json->>'$.decisionProtocol'='phased-v2'" +
    " AND config_json->>'$.templateSha256' IS NOT NULL" +
    " AND (SELECT COUNT(*) FROM interview_run_events e WHERE e.run_id=r.id AND e.type='turn.committed')=1)," +
    " COUNT(DISTINCT config_json->>'$.templateSha256'), MIN(config_json->>'$.templateSha256') FROM interview_runs r";
  const raw = await compose('exec', '-T', 'mysql', 'sh', '-c',
    'MYSQL_PWD="$MYSQL_PASSWORD" mysql -u "$MYSQL_USER" "$MYSQL_DATABASE" -Nse "$1"', 'a1', sql);
  const [runs, verified, fingerprints, template] = raw.split(/\s+/);
  assert.equal(Number(runs), repeat * 12);
  assert.equal(Number(verified), Number(runs), 'Every task must commit once with TOOL + A1: ' + raw);
  assert.equal(fingerprints, '1');
  assert.match(template, /^[0-9a-f]{64}$/);
  check(JSON.stringify({ runs, verified, template, provider: 'mock', policy: 'A1', split, repeat, realProviderCalls: 0 }));
}

try {
  const origin = await prepare();
  check('API 就绪，开始浏览器回归');
  Object.assign(process.env, { TMP: work, TEMP: work, TMPDIR: work });
  const chromium = await loadChromium();
  browser = await chromium.launch({ ...browserLaunchOptions(), headless: true, env: { ...env, MYSQL_PASSWORD: '',
    MYSQL_ROOT_PASSWORD: '', AGENT_VECTOR_PG_PASSWORD: '', VECTOR_POSTGRES_PASSWORD: '' } });
  for (let n = 1; n <= repeat; n++) await runFlow(origin, n);
  await checkDatabase();
  await checkSearch();
} catch (e) {
  let msg = String(e.stack || e);
  if (owned && !abort.signal.aborted) {
    for (const name of split ? ['backend', 'worker'] : ['backend']) {
      const lines = await compose('logs', '--no-color', '--tail', '200', name).catch(() => '');
      const diagnostic = lines.split(/\r?\n/).filter(line =>
        /Started Zhizhida|Starting Zhizhida|APPLICATION FAILED|ERROR|Caused by:|Exception:|run.worker_failed/.test(line));
      msg += '\n' + diagnostic.slice(-8).map(line => line.slice(0, 230)).join('\n');
    }
  }
  for (const secret of secrets) msg = msg.replaceAll(secret, '***');
  console.error(msg.slice(-2800));
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      if (owned) {
        const filter = ['--filter', 'label=com.docker.compose.project=' + project];
        await cli([...settings, '-f', manifest, 'down', '--volumes', '--timeout', '3'], true);
        for (const args of [['ps', '-aq'], ['network', 'ls', '-q'], ['volume', 'ls', '-q']]) {
          assert.equal(await cli([...args, ...filter], true), '', '隔离资源仍存在 ' + args[0]);
        }
        check('仅本轮 Compose 已清理 ' + project);
      }
    } catch {
      console.error('[a1] 清理未确认，请检查 Docker 项目 ' + project);
      process.exitCode = 1;
    } finally {
      assert.equal(await realpath(work), work);
      assert(work.startsWith(runtime + sep + 'a1-'));
      await rm(work, { recursive: true, maxRetries: 5, retryDelay: 250 });
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
}
