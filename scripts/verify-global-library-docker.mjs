// 离线验收。date/ 仅读挂载，MySQL、pgvector、BGE 和 MCP 使用独立内部网络，不发布宿主机端口。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PROJECT_ROOT as root, capture, findExecutable } from './dev.mjs';

const images = ['maven:3.9-eclipse-temurin-21',
  process.env.PUBLIC_RAG_NODE_IMAGE || 'public.ecr.aws/docker/library/node:22.14.0-alpine',
  'mysql:8.4', 'pgvector/pgvector:pg17'];
if (process.argv[2] === '--help') {
  console.log('Usage: node scripts/verify-global-library-docker.mjs [--full]\n' +
    'Requires date/ with a local AQS article (override via GLOBAL_VERIFY_QUERY), offline Maven dependencies and local images: ' +
    images.join(', ') + '. Scans the entire library and indexes 8 documents by default, all with --full. ' +
    'Test containers and databases are temporary.');
  process.exit(0);
}
const full = process.argv[2] === '--full';
assert.equal(process.argv.length, full ? 3 : 2, 'Expected no flag or --full');
const limit = full ? 0 : 8;
const docker = findExecutable('docker'), mvn = findExecutable('mvn');
const backend = join(root, 'backend'), repo = join(root, '.m2', 'repository');
const runtime = join(root, '.runtime'), source = join(root, 'date');
assert.equal(await realpath(source), join(await realpath(root), 'date'), 'date must be a local directory');
await mkdir(runtime, { recursive: true });
assert.equal(await realpath(runtime), join(await realpath(root), '.runtime'));
const work = await mkdtemp(join(runtime, 'global-rag-docker-'));
const env = { ...process.env, TEMP: work, TMP: work, TMPDIR: work,
  MAVEN_OPTS: '-Djava.io.tmpdir="' + work + '" -XX:-UsePerfData',
  MYSQL_USER: 'it_user', MYSQL_PASSWORD: randomUUID(), POSTGRES_PASSWORD: randomUUID(),
  PGUSER: 'agent_vectors', PGPASSWORD: randomUUID() };
env.AGENT_VECTOR_PG_PASSWORD = env.PGPASSWORD;
const label = 'zhizhida.global-rag=' + randomUUID();
const network = 'zhizhida-global-rag-' + randomUUID();
const probe = 'cn.edu.whu.zhizhida.knowledge.GlobalLibraryDockerProbe';
const controller = new AbortController();
const interrupt = () => controller.abort();
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

async function run(title, executable, args, cwd = root) {
  for (let n = 1; n <= 2; n++) {
    const heartbeat = setInterval(() => console.log('[global-rag] ' + title + ' running'), 30000);
    if (title) console.log('[global-rag] ' + title + ' (' + n + ')');
    try {
      const { code, output } = await capture(executable, args, { cwd, env, signal: controller.signal, timeout: 300000 });
      if (code === 124) throw new Error(title + ' 命令超时');
      if (code !== 0) throw new Error(title + ': ' + output);
      return output.trim();
    } catch (error) {
      if (n === 2 || !error.message.includes('命令超时')) throw error;
    } finally { clearInterval(heartbeat); }
  }
}

async function classpath(name, prefix) {
  const jars = (await readFile(join(work, name + '.txt'), 'utf8')).trim().split(delimiter);
  const paths = jars.map(file => {
    const path = relative(repo, resolve(backend, file));
    assert(!isAbsolute(path) && !path.startsWith('..') && path.endsWith('.jar'));
    return '/repo/' + path.split(sep).join('/');
  });
  await writeFile(join(work, name + '.args'), '-cp "' + prefix + ':' + paths.join(':') + '"\n');
  return jars;
}

const mount = (source, target) => ['--mount', 'type=bind,source=' + source + ',target=' + target + ',readonly'];
async function start(alias, ...args) {
  const output = await run('Start ' + alias, docker, ['run', '-d', '--pull=never', '--label', label,
    '--network', network, '--network-alias', alias, '--name', network + '-' + alias, ...args]);
  const id = output.match(/^[0-9a-f]{64}$/m)?.[0];
  assert(id, 'Missing container ID for ' + alias);
  return id;
}
const exec = (name, container, ...args) => run(name, docker, ['exec', container, 'timeout', '-k', '3', '290', ...args]);
const local = args => capture(docker, args, { env, timeout: 30000 });

// 用本次随机标签回收，覆盖 docker run 已成功、客户端尚未收到容器 ID 时中断的情形。
async function cleanup() {
  for (const kind of ['container', 'network']) {
    const result = await local([kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '--no-trunc', '-q', '--filter', 'label=' + label]);
    assert.equal(result.code, 0, result.output);
    const ids = result.output.trim().split(/\s+/).filter(Boolean);
    if (!ids.length) continue;
    assert(ids.every(id => /^[a-f0-9]{64}$/.test(id)));
    const removed = await local([kind, 'rm', ...(kind === 'container' ? ['--force', '--volumes'] : []), ...ids]);
    assert.equal(removed.code, 0, removed.output);
  }
}

let java, node, pg, creatingNetwork = false, launch = 0;
const jvm = ['-XX:-UsePerfData', '-XX:ActiveProcessorCount=4', '-Duser.home=/tmp', '-Dfile.encoding=UTF-8'];
const checker = '/check.mjs';
async function launchProbe() {
  launch++;
  await run('Launch global library JVM', docker, ['exec', '-d', java, 'sh', '-c',
    '"$@" >/tmp/global-rag.log 2>&1; echo "$?" > /tmp/global-exit-"$0"', String(launch),
    'java', ...jvm, '-Xmx2g', '@/work/backend.args', probe, 'serve']);
}

async function stopProbe() {
  // 只终止本次 Java 容器内命令行相符的后台探针，保留数据库与嵌入服务。
  await exec('Stop the probe JVM', java, 'sh', '-ec',
    'pid=$(cat /tmp/global.pid); test "$pid" -gt 1; ' +
    'grep -aFq "$1" "/proc/$pid/cmdline"; kill -TERM "$pid"; ' +
    'for i in $(seq 1 30); do test -e "/proc/$pid" || exit 0; sleep 1; done; exit 1', 'stop', probe);
}

async function waitForIndex() {
  let previous, lastOutput = 0;
  let lastProgress = Date.now(), retried = false;
  while (true) {
    const state = JSON.parse(await exec('', node, 'node', checker, 'status'));
    const now = Date.now();
    const status = JSON.stringify(state);
    if (!state.mode) {
      const process = await local(['exec', java, 'test', '!', '-e', '/tmp/global-exit-' + launch]);
      assert.equal(process.code, 0, 'Global library probe terminated unexpectedly');
    }
    if (now - lastOutput >= 30000) {
      console.log('[global-rag] ' + (state.mode ? status : 'Scanning local documents'));
      lastOutput = now;
    }
    if (status !== previous) {
      previous = status;
      lastProgress = now;
      retried = false;
    } else if (now - lastProgress >= 295000) {
      if (retried) throw new Error('Index made no progress for two consecutive five-minute checks: ' + status);
      console.warn('[global-rag] No indexing progress for five minutes, retrying the readiness check');
      lastProgress = now;
      retried = true;
    }
    if (state.failed > 0) throw new Error('Indexing failed: ' + status);
    if (state.mode === 'hybrid' && state.ready >= 1 && (full ? state.pending === 0 : state.ready >= limit)) {
      assert(state.files > 0 && state.documents > 35, 'No local documents imported');
      console.log('[global-rag] Index ready ' + status);
      return state;
    }
    await sleep(3000, undefined, { signal: controller.signal });
  }
}

// 检查已发布代际、实际片段总量与清单，独立于 Java 内存计数。
async function persisted(expected) {
  const sql = "SELECT json_build_object('published',count(*),'planned',sum(chunk_count)," +
    "'generations',md5(string_agg(generation,',' ORDER BY generation))," +
    "'vectors',(SELECT count(*) FROM global_knowledge_vectors JOIN global_knowledge_manifests USING(generation) WHERE published)," +
    "'private',(SELECT count(*) FROM knowledge_vectors)) FROM global_knowledge_manifests WHERE published";
  const output = await exec('Check published pgvector rows', pg, 'sh', '-ec',
    'PGPASSWORD="$AGENT_VECTOR_PG_PASSWORD" exec psql -h 127.0.0.1 -U agent_vectors -d agent_vectors -Atq -v ON_ERROR_STOP=1 -c "$1"',
    'query', sql);
  const stats = JSON.parse(output);
  assert.equal(stats.published, expected.ready);
  assert.equal(stats.vectors, stats.planned);
  assert(stats.vectors >= stats.published);
  assert.equal(stats.private, 0, 'Global indexing wrote to the personal table');
  console.log('[global-rag] Persisted ' + JSON.stringify(stats));
  return stats;
}

try {
  const inspected = await run('Check local images', docker, ['image', 'inspect', '--format', '{{.Id}}', ...images]);
  const [jdk, js, mysqlImage, pgImage] = inspected.split(/\s+/);
  for (const id of [jdk, js, mysqlImage, pgImage]) assert.match(id, /^sha256:[0-9a-f]{64}$/);
  const offline = ['-o', '-B', '-ntp', '-Dmaven.repo.local=' + repo];
  await run('Compile backend and probe', mvn, [...offline, '-Dzhizhida.build.directory=' + join(work, 'backend'),
    '-Djacoco.skip=true', 'test-compile', 'dependency:build-classpath', '-Dmdep.outputFile=' + join(work, 'backend.txt')], backend);
  await run('Resolve BGE dependencies', mvn, [...offline, '-f', 'services/embedding/pom.xml', 'dependency:build-classpath',
    '-Dmdep.outputFile=' + join(work, 'embedding.txt')]);
  await classpath('backend', '/work/backend/test-classes:/work/backend/classes');
  const jars = await classpath('embedding', '/work/embedding');
  await run('Compile embedding server', findExecutable('javac'), ['-J-XX:-UsePerfData', '-proc:none', '-encoding', 'UTF-8',
    '-cp', jars.join(delimiter), '-d', join(work, 'embedding'), 'backend/docker/Healthcheck.java',
    'services/embedding/src/main/java/cn/edu/whu/zhizhida/embedding/EmbeddingServer.java']);

  creatingNetwork = true;
  await run('Create internal network', docker, ['network', 'create', '--internal', '--label', label, network]);
  const mysql = await start('mysql', '--tmpfs', '/var/lib/mysql:rw', '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=yes',
    '-e', 'MYSQL_DATABASE=zhizhida_test', '-e', 'MYSQL_USER', '-e', 'MYSQL_PASSWORD', mysqlImage);
  pg = await start('pgvector', '--tmpfs', '/var/lib/postgresql/data:rw',
    ...mount(join(root, 'services/embedding/init-vectors.sql'), '/docker-entrypoint-initdb.d/01-vectors.sql'),
    ...mount(join(root, 'services/embedding/global-vectors.sql'), '/docker-entrypoint-initdb.d/02-global-vectors.sql'),
    '-e', 'POSTGRES_DB=agent_vectors', '-e', 'POSTGRES_PASSWORD', '-e', 'AGENT_VECTOR_PG_PASSWORD', pgImage);
  java = await start('backend', ...mount(repo, '/repo'), ...mount(work, '/work'), ...mount(source, '/library'),
    '-e', 'MYSQL_USER', '-e', 'MYSQL_PASSWORD', '-e', 'PGUSER', '-e', 'PGPASSWORD', '-e', 'GLOBAL_VERIFY_LIMIT=' + limit,
    '-e', 'DJL_CACHE_DIR=/tmp/djl', '-e', 'ENGINE_CACHE_DIR=/tmp/djl', '--entrypoint', 'java',
    jdk, ...jvm, '-Xmx1g', '-Dembedding.port=18093', '@/work/embedding.args', 'cn.edu.whu.zhizhida.embedding.EmbeddingServer');
  node = await start('mcp-reference', ...mount(join(root, 'services/mcp-reference'), '/app'),
    ...mount(join(root, 'scripts/global-library-docker-check.mjs'), checker),
    '-e', 'GLOBAL_VERIFY_QUERY', '-e', 'PUBLIC_RAG_URL=http://backend:18094/internal/public-rag/search', '-e', 'MCP_BIND_HOST=0.0.0.0',
    '--user', 'node', '--entrypoint', 'node', js, '/app/server.mjs');
  await run('Wait for MySQL', docker, ['exec', mysql, 'sh', '-c', 'i=0; while [ "$i" -lt 90 ]; do i=$((i+1)); ' +
    'MYSQL_PWD="$MYSQL_PASSWORD" mysql --protocol=TCP --host=127.0.0.1 --user="$MYSQL_USER" "$MYSQL_DATABASE" -se "SELECT 1" && exit 0; ' +
    'sleep 1; done; exit 1']);
  await exec('Wait for pgvector', pg, 'sh', '-c', 'for i in $(seq 1 60); do ' +
    'PGPASSWORD="$AGENT_VECTOR_PG_PASSWORD" psql -h 127.0.0.1 -U agent_vectors -d agent_vectors -Atq ' +
    '-c "SELECT count(*) FROM public.global_knowledge_manifests" && exit 0; sleep 1; done; exit 1');
  await exec('Wait for BGE', java, 'sh', '-c',
    'for i in $(seq 1 30); do java -cp /work/embedding Healthcheck http://127.0.0.1:18093/health && exit 0; sleep 1; done; exit 1');
  await launchProbe();
  const first = await waitForIndex();
  assert(first.added > 0 && first.embeddings > 0);
  const snapshot = await persisted(first);
  console.log(await exec('Verify hybrid retrieval, MCP and isolation', node, 'node', checker));
  await stopProbe();
  await launchProbe();
  const second = await waitForIndex();
  assert.equal(second.added, 0);
  assert.equal(second.embeddings, 0);
  assert.equal(second.documents, first.documents);
  assert.equal(second.ready, first.ready);
  assert.deepEqual(await persisted(second), snapshot);
  console.log(await exec('Verify hybrid retrieval after JVM restart', node, 'node', checker));
  console.log('[global-rag] Verified ' + (full ? 'full' : 'quick') + ' scan, persistence, restart and isolated MCP');
} catch (error) {
  if (java && !controller.signal.aborted) {
    const diagnostics = await local(['exec', java, 'tail', '-40', '/tmp/global-rag.log']);
    console.error(diagnostics.output.replaceAll(env.MYSQL_PASSWORD, '***').replaceAll(env.PGPASSWORD, '***'));
  }
  throw error;
} finally {
  try {
    if (creatingNetwork) await cleanup();
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    const actual = await realpath(work);
    assert(actual === resolve(work) && actual.startsWith((await realpath(runtime)) + sep + 'global-rag-docker-'));
    await rm(actual, { recursive: true, maxRetries: 5, retryDelay: 200 });
  }
}
