// 仅用新建的临时 Docker 数据库、真实应用与 Chromium，不读取开发密钥或本机 date/。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startBrowserStack } from './browser-stack.mjs';
import { PROJECT_ROOT, assertPortFree, capture, findExecutable } from './dev.mjs';
import { referenceServer } from '../services/mcp-reference/server.mjs';
import { loadChromium, browserLaunchOptions } from '../frontend/scripts/browser-runtime.mjs';
import { command } from './global-library.mjs';

const selection = process.argv.slice(2);
const groups = ['interview', 'training', 'knowledge', 'isolation'];
if (selection.includes('--help')) {
  console.log('node scripts/verify-phase1-browser.mjs [interview|training|knowledge|isolation ...]\n' +
    'Requires a built backend JAR, frontend dist, Playwright Chromium, local mysql:8.4 and redis:7.4.2 Docker images.');
  process.exit(0);
}
assert(selection.every(s => groups.includes(s)), 'Unknown test group');
const chosen = selection.length ? groups.filter(g => selection.includes(g)) : groups;
const docker = findExecutable('docker');
const runtime = join(PROJECT_ROOT, '.runtime');
await mkdir(runtime, { recursive: true });
assert.equal(await realpath(runtime), join(await realpath(PROJECT_ROOT), '.runtime'));
for (const port of [13308, 16379, 18080, 15173]) await assertPortFree(port);
const dir = await mkdtemp(join(runtime, 'phase1-browser-'));
const tag = 'zhizhida.phase1=' + randomUUID();
const libraryRoot = join(dir, 'library'), control = join(dir, 'control');
const env = { ...process.env, MYSQL_PASSWORD: randomUUID(), TMP: dir, TEMP: dir, TMPDIR: dir };
const signal = new AbortController();
const cancel = () => signal.abort();
const checks = [];
const check = name => { checks.push(name); console.log('[passed] ' + name); };
let browser, stack, server;
const secrets = [env.MYSQL_PASSWORD, 'VioletPersonalEvidence', 'TopazWithdrawnEvidence'];
const reservation = createServer();
async function run(args, cleaning = false) {
  const res = await capture(docker, args, { env, timeout: 45000, signal: cleaning ? undefined : signal.signal });
  assert.equal(res.code, 0, 'Docker ' + args[0] + ' failed: ' + res.output.replaceAll(env.MYSQL_PASSWORD, '***').slice(-400));
  return res.output.trim();
}
async function startDatabase() {
  const args = ['run', '--pull=never', '--label', tag, '-d'];
  const id = await run([...args, '--tmpfs', '/var/lib/mysql:rw', '-p', '127.0.0.1:13308:3306',
    '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=yes', '-e', 'MYSQL_USER=it_user', '-e', 'MYSQL_PASSWORD',
    '-e', 'MYSQL_DATABASE=browser_e2e', 'mysql:8.4']);
  assert.match(id, /^[a-f0-9]{64}$/);
  await run([...args, '--tmpfs', '/data:rw', '-p', '127.0.0.1:16379:6379', 'redis:7.4.2',
    'redis-server', '--appendonly', 'no', '--maxmemory-policy', 'noeviction']);
  await run(['exec', id, 'sh', '-c',
    'for i in $(seq 1 35); do MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -u it_user browser_e2e -e "SELECT 1" && exit 0; sleep 1; done; exit 1']);
}
async function startApp() {
  await mkdir(libraryRoot);
  await mkdir(control);
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const publicPort = reservation.address().port;
  server = referenceServer('http://127.0.0.1:' + publicPort + '/internal/public-rag/search');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const mcp = 'http://127.0.0.1:' + server.address().port + '/mcp';
  await new Promise(resolve => reservation.close(resolve));
  const phaseOne = { libraryRoot, control, publicPort, mcp, password: env.MYSQL_PASSWORD };
  stack = await startBrowserStack({ phaseOne, signal: signal.signal });
  for (let i = 0; i < 60; i++) {
    const state = await command('status', control).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (state?.documents === 35 && state.complete && !state.lastFailure) return mcp;
    await sleep(500);
  }
  throw new Error('Initial global library did not become ready');
}

async function account(page, mcp) {
  const { origin } = stack;
  const username = 'qa_' + randomUUID().replaceAll('-', '').slice(0, 14), password = randomUUID();
  let token;
  const api = async (path, method = 'GET', body) => {
    assert(path.startsWith('/api/'));
    const response = await fetch(origin + path, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    assert(response.ok && result.success, method + ' ' + path.split('?')[0] + ' ' + response.status + ' ' + result.message);
    return result.data;
  };
  secrets.push(password);
  token = (await api('/api/auth/register', 'POST', { username, password, displayName: username })).token;
  assert(token);
  secrets.push(token);
  const login = async () => {
    await page.goto(origin + '/login');
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL('**/interview');
    await page.getByRole('button', { name: '账号菜单' }).filter({ hasText: username }).waitFor();
    const uiToken = await page.evaluate(() => localStorage.getItem('token'));
    assert(uiToken);
    secrets.push(uiToken);
  };
  const logout = async () => {
    await page.getByRole('button', { name: '账号菜单' }).click();
    await page.getByText('退出登录', { exact: true }).click();
    await page.waitForURL('**/login');
  };
  return { username, token, page, origin, api, login, logout, libraryRoot, control, mcp, check };
}

process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
const failed = [];
try {
  console.log('[phase1] Starting disposable Docker MySQL and Redis');
  await startDatabase();
  const mcp = await startApp();
  const chromium = await loadChromium();
  const browserEnv = { ...stack.environment };
  delete browserEnv.SPRING_DATASOURCE_PASSWORD;
  delete browserEnv.MYSQL_PWD;
  browser = await chromium.launch({ ...browserLaunchOptions(), headless: true, env: browserEnv });
  console.log('[phase1] Chromium ' + browser.version() + ' · Mock · empty shared directory');
  for (const name of chosen) {
    signal.signal.throwIfAborted();
    console.log('[phase1] ' + name);
    const errors = [];
    const context = await browser.newContext({ viewport: { width: 1360, height: 980 } });
    context.setDefaultTimeout(12000);
    context.on('weberror', issue => errors.push(issue.error().message));
    const page = await context.newPage();
    try {
      const current = await account(page, mcp);
      await current.login();
      if (name === 'isolation') {
        current.other = await account(page, mcp);
        current.privateMarker = 'Cobalt' + randomUUID().replace(/[^a-z]/g, '') + 'Quasar';
        secrets.push(current.privateMarker);
      }
      const module = await import('./phase1-' + name + '.mjs');
      await module[name](current);
      assert.deepEqual(errors, [], 'Browser runtime error: ' + errors.join(', '));
    } catch (error) {
      failed.push(name);
      let diagnostic = String(error.stack || error);
      for (const secret of secrets) {
        if (secret) diagnostic = diagnostic.replaceAll(secret, '***');
      }
      console.error('[failed] ' + name, diagnostic.slice(0, 1300));
      console.error('[phase1] page=' + new URL(page.url()).pathname + ' errors=' + errors.length);
    } finally {
      await context.close();
    }
  }
  const logs = await Promise.all(['backend.log', 'frontend.log'].map(file => readFile(join(stack.dir, file), 'utf8')));
  assert(!logs.some(log => secrets.some(secret => log.includes(secret))), 'A test credential or private marker appeared in logs');
  assert(!logs.some(log => log.split(/\r?\n/).some(line => /\b(WARN|ERROR)\b/.test(line) &&
    (line.includes(PROJECT_ROOT) || line.includes(PROJECT_ROOT.replaceAll('\\', '/'))))),
    'An application warning or error contained the project path');
  check('日志抽查 · 前后端未出现测试密钥或私有标记，告警和错误行未出现项目路径');
  console.log(JSON.stringify({ groups: chosen, checks: checks.length, failed }));
  if (failed.length) process.exitCode = 1;
} finally {
  try {
    try { await browser?.close(); } finally { await stack?.cleanup(); }
  } finally {
    if (reservation.listening) reservation.close();
    if (server?.listening) server.close();
    try {
      const owned = (await run(['ps', '-aq', '--no-trunc', '--filter', 'label=' + tag], true)).split(/\s+/).filter(Boolean);
      assert(owned.every(id => /^[a-f0-9]{64}$/.test(id)));
      if (owned.length) await run(['rm', '--force', '--volumes', ...owned], true);
    } finally {
      assert.equal(await realpath(dir), dir);
      assert(dir.startsWith(runtime + sep + 'phase1-browser-'));
      await rm(dir, { recursive: true, maxRetries: 5, retryDelay: 250 });
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  }
}
