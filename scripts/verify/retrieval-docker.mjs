// 仅供项目内离线检索验收。每次运行独占工作目录、网络与标签。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PROJECT_ROOT as root, capture, findExecutable } from '../dev.mjs';

const runtime = join(root, '.runtime');
const backend = join(root, 'backend'), repo = join(root, '.m2', 'repository');
export const mount = (source, target) => ['--mount', 'type=bind,source=' + source + ',target=' + target + ',readonly'];

export async function openRetrievalDocker({ docker, prefix, workPrefix, runId = randomUUID(), stages }, execute = capture) {
  assert.match(workPrefix, /^[a-z0-9-]+-$/);
  const network = 'zhizhida-' + prefix + '-' + runId;
  const label = prefix === 'global-budget' ? 'zhizhida.global.budget=' + runId : 'zhizhida.' + prefix + '=' + randomUUID();
  await mkdir(runtime, { recursive: true });
  assert.equal(await realpath(runtime), join(await realpath(root), '.runtime'));
  const work = await mkdtemp(join(runtime, workPrefix));
  const env = { ...process.env, TMP: work, TEMP: work, TMPDIR: work,
    MAVEN_OPTS: `-Djava.io.tmpdir="${work}" -XX:-UsePerfData` };

  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let creatingNetwork = false;

  async function run(title, executable, args, cwd = root) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const start = performance.now();
      const heartbeat = setInterval(() => console.log(`[${prefix}] ${title} running`), 30000);
      if (title) console.log(`[${prefix}] ${title} (${attempt})`);
      try {
        const { code, output } = await execute(executable, args, { cwd, env, signal: controller.signal, timeout: 300000 });
        if (code === 124) throw new Error(`${title} 命令超时`);
        if (code !== 0) throw new Error(`${title}: ${output}`);
        stages?.push({ label: title, attempt, wallMs: Math.round(performance.now() - start) });
        return output.trim();
      } catch (error) {
        if (attempt === 2 || !error.message.includes('命令超时')) throw error;
      } finally { clearInterval(heartbeat); }
    }
  }

  async function classpath(name, prefix) {
    const jars = (await readFile(join(work, name + '.txt'), 'utf8')).trim().split(delimiter);
    const paths = jars.map(file => {
      const path = relative(repo, resolve(backend, file));
      assert(!isAbsolute(path) && !path.startsWith('..') && path.endsWith('.jar'), 'Dependency outside project Maven cache');
      return '/repo/' + path.split(sep).join('/');
    });
    await writeFile(join(work, name + '.args'), '-cp "' + prefix + ':' + paths.join(':') + '"\n');
    return jars;
  }

  async function createNetwork(title = 'Create internal network') {
    creatingNetwork = true;
    await run(title, docker, ['network', 'create', '--internal', '--label', label, network]);
  }

  async function start(alias, ...args) {
    const output = await run('Start ' + alias, docker, ['run', '-d', '--pull=never', '--label', label,
      '--network', network, '--network-alias', alias, '--name', network + '-' + alias, ...args]);
    const id = output.match(/^[0-9a-f]{64}$/m)?.[0];
    assert(id, 'Missing container ID for ' + alias);
    return id;
  }
  const exec = (name, container, ...args) => run(name, docker, ['exec', container, 'timeout', '-k', '3', '290', ...args]);
  const local = args => execute(docker, args, { env, timeout: 30000 });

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

  async function close() {
    try {
      if (creatingNetwork) await cleanup();
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      const actual = await realpath(work);
      assert(actual === resolve(work) && actual.startsWith((await realpath(runtime)) + sep + workPrefix));
      await rm(actual, { recursive: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  async function inspectImages(images) {
    const inspected = await run('Check local images', docker, ['image', 'inspect', '--format', '{{.Id}}', ...images]);
    const ids = inspected.split(/\s+/, images.length);
    assert.equal(ids.length, images.length);
    for (const id of ids) assert.match(id, /^sha256:[0-9a-f]{64}$/);
    return ids;
  }

  async function compileBackend(mvn, title = 'Compile backend and probe', dependencies = 'Resolve BGE dependencies') {
    const offline = ['-o', '-B', '-ntp', '-Dmaven.repo.local=' + repo];
    await run(title, mvn, [...offline, '-Dzhizhida.build.directory=' + join(work, 'backend'),
      '-Djacoco.skip=true', 'test-compile', 'dependency:build-classpath', '-Dmdep.outputFile=' + join(work, 'backend.txt')], backend);
    await run(dependencies, mvn, [...offline, '-f', 'services/embedding/pom.xml', 'dependency:build-classpath',
      '-Dmdep.outputFile=' + join(work, 'embedding.txt')]);
  }

  async function compileEmbedding() {
    const jars = await classpath('embedding', '/work/embedding');
    await run('Compile embedding server', findExecutable('javac'), ['-J-XX:-UsePerfData', '-proc:none', '-encoding', 'UTF-8',
      '-cp', jars.join(delimiter), '-d', join(work, 'embedding'), 'backend/docker/Healthcheck.java',
      'services/embedding/src/main/java/cn/edu/whu/zhizhida/embedding/EmbeddingServer.java']);
  }

  function startPgvector(pgImage) {
    return start('pgvector', '--tmpfs', '/var/lib/postgresql/data:rw',
      ...mount(join(root, 'services/embedding/init-vectors.sql'), '/docker-entrypoint-initdb.d/01-vectors.sql'),
      ...mount(join(root, 'services/embedding/global-vectors.sql'), '/docker-entrypoint-initdb.d/02-global-vectors.sql'),
      '-e', 'POSTGRES_DB=agent_vectors', '-e', 'POSTGRES_PASSWORD', '-e', 'AGENT_VECTOR_PG_PASSWORD', pgImage);
  }

  function waitForBge(java, title = 'Wait for BGE') {
    return exec(title, java, 'sh', '-c',
      'for i in $(seq 1 30); do java -cp /work/embedding Healthcheck http://127.0.0.1:18093/health && exit 0; sleep 1; done; exit 1');
  }

  return { work, env, repo, controller, run, exec, local, createNetwork, start, close,
    inspectImages, compileBackend, classpath, compileEmbedding, startPgvector, waitForBge };
}
