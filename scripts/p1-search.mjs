// 只启动回环 MCP 和测试用 Java 进程，不读取开发配置、模型凭据或本地资料。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { once } from 'node:events';
import { PROJECT_ROOT as root, capture, findExecutable } from './dev.mjs';
import { referenceServer } from '../services/mcp-reference/server.mjs';

async function serve(port) {
  assert(Number.isInteger(port) && port > 0 && port < 65536);
  const server = referenceServer('http://127.0.0.1:' + port + '/internal/public-rag/search');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  console.log(server.address().port);
  process.stdin.on('end', () => server.close()).resume();
}

async function compare() {
  const runtime = join(root, '.runtime');
  await mkdir(runtime, { recursive: true });
  assert.equal(await realpath(runtime), join(await realpath(root), '.runtime'));
  const work = await mkdtemp(join(runtime, 'p1-search-'));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|JAVA_HOME|LANG)$/i.test(key)));
    Object.assign(env, { TMP: work, TEMP: work, TMPDIR: work, AI_PROVIDER: 'mock',
      JAVA_TOOL_OPTIONS: `-XX:-UsePerfData -Djava.io.tmpdir="${work}" -Duser.home="${work}"` });
    const args = ['-o', '-B', '-ntp', '-Djacoco.skip=true', '-Dzhizhida.build.directory=' + work,
      '-Dp1.node=' + process.execPath, '-Dtest=PublicFallbackTest,HybridKnowledgeSearchTest,PublicReferenceSearchTest,P1SearchProbe', 'test'];
    const result = await capture(findExecutable('mvn'), args, { cwd: join(root, 'backend'), env,
      signal: controller.signal, timeout: 295000, onOutput: text => process.stdout.write(text) });
    assert.equal(result.code, 0, 'Public MCP comparison failed');
    assert.equal(result.output.match(/^P1-SEARCH /gm)?.length, 8, 'Incomplete MCP comparison');
  } finally {
    assert.equal(await realpath(work), work);
    assert(work.startsWith(runtime + sep + 'p1-search-'));
    await rm(work, { recursive: true, maxRetries: 5, retryDelay: 250 });
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (process.argv[2] === '--serve' && process.argv.length === 4) await serve(Number(process.argv[3]));
else {
  assert.equal(process.argv.length, 2, 'Usage: node scripts/p1-search.mjs');
  await compare();
}
