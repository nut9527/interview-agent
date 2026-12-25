// 只读挂载离线编译产物，用真实 BGE、公共检索、MCP 及业务客户端验收，不接入已有服务或数据库。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PROJECT_ROOT as root, capture, findExecutable } from './dev.mjs';
import { importPublicReferences } from './import-public-references.mjs';

const javaImage = 'maven:3.9-eclipse-temurin-21';
const nodeImage = process.env.PUBLIC_RAG_NODE_IMAGE || 'public.ecr.aws/docker/library/node:22.14.0-alpine';
if (process.argv[2] === '--help') {
  console.log('Usage: node scripts/verify-public-rag-docker.mjs\nRequires local JDK 21, Maven, .m2/repository and Docker images ' +
    javaImage + ' and ' + nodeImage + ' (override with PUBLIC_RAG_NODE_IMAGE).');
  process.exit(0);
}
assert.equal(process.argv.length, 2);
const docker = findExecutable('docker'), mvn = findExecutable('mvn');
const backend = join(root, 'backend'), repo = join(root, '.m2', 'repository');
const runtime = join(root, '.runtime');
await mkdir(runtime, { recursive: true });
assert.equal(await realpath(runtime), join(await realpath(root), '.runtime'));
const work = await mkdtemp(join(runtime, 'public-rag-docker-'));
const env = { ...process.env, TEMP: work, TMP: work, TMPDIR: work,
  MAVEN_OPTS: `-Djava.io.tmpdir="${work}" -XX:-UsePerfData` };
const label = 'zhizhida.public-rag=' + randomUUID();
const network = 'zhizhida-public-rag-' + randomUUID();
const probe = 'cn.edu.whu.zhizhida.knowledge.PublicRagDockerProbe';
const controller = new AbortController();
const interrupt = () => controller.abort();
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

async function run(title, executable, args, cwd = root) {
  for (let n = 1; n <= 2; n++) {
    const heartbeat = setInterval(() => console.log('[public-rag] ' + title + ' running'), 30000);
    console.log(`[public-rag] ${title} (${n})`);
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

// 转换宿主机 classpath，确保容器只依赖项目内的缓存。
async function classpath(name, prefix) {
  const jars = (await readFile(join(work, name + '.txt'), 'utf8')).trim().split(delimiter);
  const paths = jars.map(file => {
    const path = relative(repo, resolve(backend, file));
    assert(!isAbsolute(path) && !path.startsWith('..') && path.endsWith('.jar'));
    return '/repo/' + path.split(sep).join('/');
  });
  await writeFile(join(work, name + '.args'), `-cp "${prefix}:${paths.join(':')}"\n`);
  return jars;
}

const mount = (source, target) => ['--mount', `type=bind,source=${source},target=${target},readonly`];
async function start(alias, args) {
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

let java, node, creatingNetwork = false;
try {
  const images = await run('Check local images', docker, ['image', 'inspect', '--format', '{{.Id}}', javaImage, nodeImage]);
  const [jdk, js] = images.split(/\s+/);
  for (const id of [jdk, js]) assert.match(id, /^sha256:[0-9a-f]{64}$/);
  const offline = ['-o', '-B', '-ntp', '-Dmaven.repo.local=' + repo];
  await run('Compile backend and probe', mvn, [...offline, '-Dzhizhida.build.directory=' + join(work, 'backend'),
    '-Djacoco.skip=true', 'test-compile', 'dependency:build-classpath', '-Dmdep.outputFile=' + join(work, 'backend.txt')], backend);
  await run('Resolve BGE dependencies', mvn, [...offline, '-f', 'services/embedding/pom.xml', 'dependency:build-classpath',
    '-Dmdep.outputFile=' + join(work, 'embedding.txt')]);
  await classpath('backend', '/work/backend/test-classes:/work/backend/classes');
  // 独立类路径覆盖层仅用于导入验收，正式目录和实际排名测试均不包含样例。
  const sample = join(work, 'sample', 'reference-library');
  await mkdir(sample, { recursive: true });
  await writeFile(join(sample, 'catalog.json'), '[]');
  await writeFile(join(work, 'probe.md'), '## 测试章节\n\nPublicImportSentinel 正文标记仅在该章节出现。');
  const manifest = join(work, 'manifest.json');
  await writeFile(manifest, JSON.stringify([{ id: 'import-probe', title: '导入验收', topic: 'test',
    sourceLabel: '测试', file: 'probe.md', url: 'https://example.org/probe',
    summary: '仅用于验证公共资料导入。', terms: ['导入验收'] }]));
  await importPublicReferences(manifest, { write: true, directory: sample });
  const args = await readFile(join(work, 'backend.args'), 'utf8');
  await writeFile(join(work, 'sample.args'), args.replace('-cp "', '-cp "/work/sample:'));
  const jars = await classpath('embedding', '/work/embedding');
  await run('Compile embedding server', findExecutable('javac'), ['-J-XX:-UsePerfData', '-proc:none', '-encoding', 'UTF-8',
    '-cp', jars.join(delimiter), '-d', join(work, 'embedding'), 'backend/docker/Healthcheck.java',
    'services/embedding/src/main/java/cn/edu/whu/zhizhida/embedding/EmbeddingServer.java']);

  const scripts = join(work, 'scripts');
  await mkdir(scripts);
  for (const name of ['public-rag-docker-check.mjs', 'mcp-reference-cases.mjs']) {
    await copyFile(join(root, 'scripts', name), join(scripts, name));
  }
  await copyFile(join(work, 'backend/classes/reference-library/catalog.json'), join(scripts, 'catalog.json'));
  creatingNetwork = true;
  await run('Create internal network', docker, ['network', 'create', '--internal', '--label', label, network]);
  const jvm = ['-XX:-UsePerfData', '-XX:ActiveProcessorCount=2', '-Duser.home=/tmp', '-Dfile.encoding=UTF-8'];
  java = await start('backend', [...mount(repo, '/repo'), ...mount(work, '/work'),
    '-e', 'DJL_CACHE_DIR=/tmp/djl', '-e', 'ENGINE_CACHE_DIR=/tmp/djl', '--entrypoint', 'java',
    jdk, ...jvm, '-Xmx768m', '-Dembedding.port=18093', '@/work/embedding.args', 'cn.edu.whu.zhizhida.embedding.EmbeddingServer']);
  await exec('Wait for BGE', java, 'sh', '-c',
    'for i in $(seq 1 30); do java -cp /work/embedding Healthcheck http://127.0.0.1:18093/health && exit 0; sleep 1; done; exit 1');
  await run('Warm public index', docker, ['exec', '-d', java, 'sh', '-c', 'exec "$@" >/tmp/public-rag.log 2>&1',
    'probe', 'java', ...jvm, '-Xmx1g', '@/work/backend.args', probe]);
  node = await start('mcp-reference', [...mount(join(root, 'services', 'mcp-reference'), '/app'), ...mount(scripts, '/scripts'),
    '-e', 'PUBLIC_RAG_URL=http://backend:18094/internal/public-rag/search', '-e', 'MCP_BIND_HOST=0.0.0.0',
    '--user', 'node', '--entrypoint', 'node', js, '/app/server.mjs']);
  console.log(await exec('Verify hybrid retrieval and MCP isolation', node, 'node', '/scripts/public-rag-docker-check.mjs'));
  console.log(await exec('Verify LangChain4j client', java, 'java', ...jvm, '-Xmx512m', '@/work/backend.args', probe, 'client'));
  console.log(await exec('Verify imported body', java, 'java', ...jvm, '-Xmx512m', '@/work/sample.args', probe, 'sample'));
} catch (error) {
  if (!controller.signal.aborted) {
    if (java) console.error((await local(['exec', java, 'tail', '-40', '/tmp/public-rag.log'])).output);
    for (const id of [java, node].filter(Boolean)) console.error((await local(['logs', '--tail', '10', id])).output);
  }
  throw error;
} finally {
  try {
    if (creatingNetwork) await cleanup();
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    const actual = await realpath(work);
    assert(actual === resolve(work) && actual.startsWith((await realpath(runtime)) + sep + 'public-rag-docker-'));
    await rm(actual, { recursive: true, maxRetries: 5, retryDelay: 200 });
  }
}
