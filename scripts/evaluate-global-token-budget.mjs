// 离线编译，容器内用相同的 BGE 服务分别执行两版分块和检索。只导出完整的配对实验。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PROJECT_ROOT as root, capture, findExecutable } from './dev.mjs';
import { evidenceOutput } from './evidence-output.mjs';

const command = 'node scripts/evaluate-global-token-budget.mjs';
const image = 'maven:3.9-eclipse-temurin-21';
if (process.argv[2] === '--help') {
  console.log(`Usage: ${command} [--phase3|--phase4-search|--live-search|--source-check|--source-recovery|--source-support|--source-precision]
Requires JDK 21, offline Maven dependencies in .m2/repository and the original date/ corpus and local Docker images ${image} and pgvector/pgvector:pg17. Writes outputs/evidence/global-token-budget-<runId>.json by default.
--live-search also requires public.ecr.aws/docker/library/node:22.14.0-alpine and writes outputs/evidence/live-search-<runId>.json.
--phase4-search writes outputs/evidence/phase4/search-<runId>.json. --phase3 keeps its private pool under .runtime for phase3-report.mjs.
The --source-* options keep an isolated index for source comparisons with the same images. See the corresponding docs/evidence/source-*.md. Use close or Ctrl-C to clean up.`);
  process.exit(0);
}
const phase3 = process.argv.length === 3 && process.argv[2] === '--phase3';
const liveSearch = process.argv.length === 3 && process.argv[2] === '--live-search';
const recovery = process.argv.length === 3 && process.argv[2] === '--source-recovery';
const precision = process.argv.length === 3 && process.argv[2] === '--source-precision';
const support = precision || (process.argv.length === 3 && process.argv[2] === '--source-support');
const sourceCheck = support || recovery || (process.argv.length === 3 && process.argv[2] === '--source-check');
const searchLoad = sourceCheck || liveSearch || (process.argv.length === 3 && process.argv[2] === '--phase4-search');
assert(phase3 || searchLoad || process.argv.length === 2, command);
const docker = findExecutable('docker'), maven = findExecutable('mvn');
const repo = join(root, '.m2', 'repository'), backend = join(root, 'backend');
const runId = randomUUID(), runtime = join(root, '.runtime');
const pkg = 'cn/edu/whu/zhizhida';
const main = `backend/src/main/java/${pkg}`, test = `backend/src/test/java/${pkg}/knowledge`;
const baseline = 'backend/src/test/resources/rag-corpus/baseline/KnowledgeText.java';
const server = `services/embedding/src/main/java/${pkg}/embedding/EmbeddingServer.java`;
const sources = ['scripts/evaluate-global-token-budget.mjs', 'scripts/rag-token-budget-report.mjs',
  'services/embedding/global-vectors.sql', 'services/embedding/init-vectors.sql', 'backend/pom.xml', 'backend/.mvn/project-parent/pom.xml', 'services/embedding/pom.xml',
  server, baseline, `${test}/GlobalBudgetCorpus.java`, `${test}/TokenBudgetContext.java`,
  `${test}/KnowledgeCorpusFixture.java`, `${main}/knowledge/domain/KnowledgeText.java`,
  `${main}/knowledge/HybridKnowledgeSearch.java`, `${main}/knowledge/KnowledgeRetrievalSettings.java`,
  `${main}/ai/PgGlobalVectors.java`, `${main}/ai/KnowledgeVectorConfiguration.java`,
  `${main}/knowledge/PublicReferenceSearch.java`, `${main}/knowledge/GlobalLibraryScanner.java`,
  `${main}/knowledge/ReferenceLibrary.java`, `${main}/knowledge/KnowledgeDocumentImporter.java`];
if (phase3) sources.push(test + '/GlobalTokenBudget.java', 'backend/src/test/resources/rag-corpus/global-cases.json');
if (searchLoad) sources.push(liveSearch ? 'scripts/live-search.mjs' : 'scripts/phase4-search.mjs', main+'/knowledge/PublicRagServer.java',
  'backend/src/test/resources/rag-corpus/global-cases.json');
if (liveSearch) sources.push(test+'/GlobalTokenBudget.java', 'scripts/LiveSearch.java',
  main+'/ai/LangChain4jReferenceClient.java', 'services/mcp-reference/catalog.mjs', 'services/mcp-reference/server.mjs');
const sha256 = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const fingerprint = async () => Object.fromEntries(await Promise.all(sources.map(async file => [file, await sha256(join(root, file))])));
const sourceSha256 = await fingerprint();
const source = join(root, 'date');
assert.equal(await realpath(source), join(await realpath(root), 'date'));
const network = 'zhizhida-global-budget-' + runId, label = 'zhizhida.global.budget=' + runId;
await mkdir(runtime, { recursive: true });
assert.equal(await realpath(runtime), join(await realpath(root), '.runtime'));
const workPrefix = sourceCheck ? 'source-check-' : liveSearch ? 'live-search-' : searchLoad ? 'phase4-search-' : 'rag-budget-';
const work = await mkdtemp(join(runtime, workPrefix));
const env = { ...process.env, TMP: work, TEMP: work, TMPDIR: work,
  MAVEN_OPTS: `-Djava.io.tmpdir="${work}" -XX:-UsePerfData` };
if (liveSearch || sourceCheck) {
  env.JAVA_TOOL_OPTIONS = `-Djava.io.tmpdir="${work}" -Duser.home="${work}" -XX:-UsePerfData`;
  env.AI_PROVIDER = 'mock';
  env.RUN_REAL_AGENT_EVAL = 'false';
  delete env.DEEPSEEK_API_KEY;
  delete env.OPENAI_API_KEY;
}
env.POSTGRES_PASSWORD = randomUUID();
env.PGUSER = 'agent_vectors';
env.PGPASSWORD = env.AGENT_VECTOR_PG_PASSWORD = randomUUID();
const controller = new AbortController();
const interrupt = () => controller.abort();
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
const stages = [];
let container, creatingNetwork = false;

async function stage(label, executable, args, cwd = root) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const start = performance.now();
    const heartbeat = setInterval(() => console.log(`[global-budget] ${label} running`), 30000);
    console.log(`[global-budget] ${label} (${attempt})`);
    try {
      const { code, output } = await capture(executable, args, { cwd, env, signal: controller.signal, timeout: 300000 });
      if (code === 124) throw new Error(`${label} 命令超时`);
      if (code !== 0) throw new Error(`${label}: ${output}`);
      stages.push({ label, attempt, wallMs: Math.round(performance.now() - start) });
      return output.trim();
    } catch (error) {
      if (attempt === 2 || !error.message.includes('命令超时')) throw error;
    } finally { clearInterval(heartbeat); }
  }
}

// Maven 保持原依赖顺序。通过 JVM 参数文件传递 Linux 类路径，避开 Windows 命令行长度上限。
async function dependencies(name) {
  const files = (await readFile(join(work, name + '.txt'), 'utf8')).trim().split(delimiter);
  const paths = files.map(file => {
    const path = relative(repo, resolve(backend, file));
    assert(!isAbsolute(path) && !path.startsWith('..') && path.endsWith('.jar'), 'Dependency outside project Maven cache');
    return '/repo/' + path.split(sep).join('/');
  });
  const prefix = name === 'embedding' ? '/work/embedding:' : '/tmp/measure:/work/backend/test-classes:/work/backend/classes:';
  await writeFile(join(work, name + '.args'), `-cp "${prefix}${paths.join(':')}"\n`);
  if (name === 'backend') await writeFile(join(work, 'old.args'), `-cp "/tmp/old:${prefix}${paths.join(':')}"\n`);
  return files;
}

async function artifact(files, prefix) {
  const file = files.find(path => basename(path).startsWith(prefix));
  assert(file, `Missing dependency: ${prefix}`);
  return { file: basename(file), sha256: await sha256(file) };
}

const mount = (source, target) => ['--mount', 'type=bind,source=' + source + ',target=' + target + ',readonly'];
async function start(alias, ...args) {
  const output = await stage('Start ' + alias, docker, ['run', '-d', '--pull=never', '--label', label,
    '--network', network, '--network-alias', alias, '--name', network + '-' + alias, ...args]);
  const id = output.match(/^[0-9a-f]{64}$/m)?.[0];
  assert(id, 'Missing container ID for ' + alias);
  return id;
}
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

try {
  if (sourceCheck) {
    const { readBaseline,pinnedVersion } = await import('./source-check-baseline.mjs');
    for (const version of precision ? ['before'] : ['before','after']) {
      await mkdir(join(work,version));
      for (const {file, source} of readBaseline(pinnedVersion({support,recovery,precision},version))) {
        await writeFile(join(work,version,file),source,{flag:'wx'});
      }
    }
    console.log('[source-check] baseline frozen', basename(work));
  }
  const [imageId, platform] = (await stage('Inspect local image', docker,
    ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', image])).split(/\s+/);
  assert.match(imageId, /^sha256:[0-9a-f]{64}$/);
  const pgImage = await stage('Inspect pgvector', docker, ['image', 'inspect', '--format', '{{.Id}}', 'pgvector/pgvector:pg17']);
  assert.match(pgImage, /^sha256:[0-9a-f]{64}$/);
  const offline = ['-o', '-B', '-ntp', '-Dmaven.repo.local=' + repo];
  await stage('Compile backend and tests', maven, [...offline, '-Dzhizhida.build.directory=' + join(work, 'backend'),
    '-Djacoco.skip=true', 'test-compile', 'dependency:build-classpath', '-Dmdep.outputFile=' + join(work, 'backend.txt')], backend);
  await stage('Resolve embedding dependencies', maven, [...offline, '-f', 'services/embedding/pom.xml',
    'dependency:build-classpath', '-Dmdep.outputFile=' + join(work, 'embedding.txt')]);
  const backendJars = await dependencies('backend'), embeddingJars = await dependencies('embedding');
  const tokenizerArtifact = { encoding: 'cl100k_base', ...await artifact(backendJars, 'jtokkit-') };
  const modelArtifact = { model: 'bge-small-zh-v1.5-q', dimension: 512,
    ...await artifact(embeddingJars, 'langchain4j-embeddings-bge-small-zh-v15-q-') };
  await stage('Compile BGE server and probe', findExecutable('javac'), ['-J-XX:-UsePerfData', '-proc:none',
    '-encoding', 'UTF-8', '-cp', embeddingJars.join(delimiter), '-d', join(work, 'embedding'), server, 'backend/docker/Healthcheck.java']);
  await copyFile(join(root, baseline), join(work, 'KnowledgeText.java'));

  const jvm = ['-XX:-UsePerfData', '-XX:ActiveProcessorCount=4', '-Duser.home=/tmp', '-Dfile.encoding=UTF-8'];
  await mkdir(join(work, 'out'));
  creatingNetwork = true;
  await stage('Create isolated network', docker, ['network', 'create', '--internal', '--label', label, network]);
  const pg = await start('pgvector', '--tmpfs', '/var/lib/postgresql/data:rw',
    ...mount(join(root, 'services/embedding/init-vectors.sql'), '/docker-entrypoint-initdb.d/01-vectors.sql'),
    ...mount(join(root, 'services/embedding/global-vectors.sql'), '/docker-entrypoint-initdb.d/02-global-vectors.sql'),
    '-e', 'POSTGRES_DB=agent_vectors', '-e', 'POSTGRES_PASSWORD', '-e', 'AGENT_VECTOR_PG_PASSWORD', pgImage);
  container = await start('backend', ...mount(repo, '/repo'), ...mount(work, '/work'), ...mount(source, '/library'),
    '--mount', 'type=bind,source=' + join(work, 'out') + ',target=/out', '-e', 'PGUSER', '-e', 'PGPASSWORD',
    '-e', 'DJL_CACHE_DIR=/tmp/djl', '-e', 'ENGINE_CACHE_DIR=/tmp/djl', '--entrypoint', 'java',
    imageId, ...jvm, '-Xmx1g', '-Dembedding.port=18093', '@/work/embedding.args', 'cn.edu.whu.zhizhida.embedding.EmbeddingServer');
  await stage('Wait for pgvector', docker, ['exec', pg, 'sh', '-c', 'for i in $(seq 1 60); do ' +
    'PGPASSWORD="$AGENT_VECTOR_PG_PASSWORD" psql -h 127.0.0.1 -U agent_vectors -d agent_vectors -Atq ' +
    '-c "SELECT count(*) FROM public.global_knowledge_manifests" && exit 0; sleep 1; done; exit 1']);
  const exec = (label, ...args) => stage(label, docker, ['exec', container, 'timeout', '-k', '3', '290', ...args]);
  await exec('Wait for warmed BGE', 'sh', '-c',
    'for i in $(seq 1 30); do java -cp /work/embedding Healthcheck http://127.0.0.1:18093/health && exit 0; sleep 1; done; exit 1');
  const javaVersion = await exec('Check JVM', 'java', '-version');
  await exec('Compile frozen chunker', 'javac', '-encoding', 'UTF-8', '-proc:none', '@/work/backend.args',
    '-d', '/tmp/old', '/work/KnowledgeText.java');
  const java = (label, variant, type, ...args) => exec(label, 'java', ...jvm, '-Xmx2400m',
    variant === 'old' ? '@/work/old.args' : '@/work/backend.args',
    'cn.edu.whu.zhizhida.knowledge.' + type, ...args);
  const corpus = JSON.parse(await java('Normalize & deduplicate', 'new', 'GlobalBudgetCorpus', 'prepare'));
  console.log(corpus);
  for (const variant of phase3 || searchLoad ? ['new'] : ['old', 'new']) {
    for (const [from, to] of [[0, 170], [170, 340], [340, 508]]) {
      console.log(await java('Index ' + variant + ' from ' + from, variant, 'GlobalBudgetCorpus',
        variant, String(from), String(to)));
    }
  }
  const counts = await stage('Verify both indexes', docker, ['exec', pg, 'sh', '-ec',
    'PGPASSWORD="$AGENT_VECTOR_PG_PASSWORD" exec psql -h 127.0.0.1 -U agent_vectors -d agent_vectors -Atq -v ON_ERROR_STOP=1 -c "$1"',
    'counts', "SELECT fingerprint,count(DISTINCT generation),count(*) FROM global_knowledge_vectors JOIN global_knowledge_manifests USING(generation) WHERE published GROUP BY fingerprint ORDER BY fingerprint"]);
  console.log(counts);
  if (sourceCheck) {
    const frozen = JSON.parse(await readFile(join(root, 'docs/evidence/global-token-budget.json'), 'utf8'));
    assert.equal(corpus.sha256, frozen.corpus.sha256);
    assert.match(counts, /budget-new:512\|508\|12139$/);
    const node = await stage('Check local Node',docker,['image','inspect','--format','{{.Id}}','public.ecr.aws/docker/library/node:22.14.0-alpine']);
    assert.match(node, /^sha256:[0-9a-f]{64}$/);
    await start('mcp-reference','--read-only','--user','node','--mount',
      'type=bind,source=' + join(root,'services/mcp-reference') + ',target=/mcp,readonly',
      '-e','MCP_BIND_HOST=0.0.0.0','-e','PUBLIC_RAG_URL=http://backend:18094/internal/public-rag/search',
      node,'node','/mcp/server.mjs');
    await copyFile(join(root,'backend/src/test/resources/rag-corpus/global-cases.json'),join(work,'global-cases.json'));
    await writeFile(join(work,'session.json'),JSON.stringify({runId,container,corpus,counts,sourceSha256,recovery,support,precision,
      modelArtifact,javaVersion,imageId,pgImage,node,stages}),{flag:'wx'});
    console.log('[source-check] Ready. Run node scripts/source-check.mjs',basename(work),
      recovery?'pool|before|after|repeat-before|repeat-after|quotes-after|close':
        support?'pool|before|after|repeat-before|repeat-after|quotes-before|quotes-after|close':
          'pool|before|after|quotes-before|quotes-after|close');
    // 保持同一内网和临时向量库，由同项目的显式 close 回收。只读取本次结束标识，不执行文件内容。
    for (let n=0; !controller.signal.aborted; n++) {
      const done = await readFile(join(work,'close-session'),'utf8').catch(e=>{
        if(e.code!=='ENOENT') throw e;
      });
      if(done===runId) break;
      if(n%60===0) console.log('[source-check] Waiting for comparison',basename(work));
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
  } else if (liveSearch) {
    const { measureLive } = await import('./live-search.mjs');
    const report = await measureLive({root, work, java, exec, start, docker, stage, corpus, counts});
    assert.deepEqual(await fingerprint(), sourceSha256, 'Live search source changed during run');
    const output = evidenceOutput('live-search-' + runId + '.json');
    await writeFile(output, JSON.stringify({runId, command: command+' --live-search', corpus, counts, imageId,
      platform, pgImage, javaVersion, modelArtifact, sourceSha256, stages, ...report},null,2)+'\n',{flag:'wx'});
    console.log('[global-budget] ' + output);
  } else if (searchLoad) {
    const { measureSearch } = await import('./phase4-search.mjs');
    const report = await measureSearch({root, work, test, java, exec, pg, docker, stage, corpus, counts});
    assert.deepEqual(await fingerprint(), sourceSha256, 'Search benchmark source changed during run');
    const output = evidenceOutput('phase4', 'search-' + runId + '.json');
    await writeFile(output, JSON.stringify({runId, command: command+' --phase4-search', corpus, counts, imageId,
      platform, pgImage, javaVersion, modelArtifact, sourceSha256, stages, ...report},null,2)+'\n',{flag:'wx'});
    console.log('[global-budget] ' + output);
  } else if (phase3) {
    // 内容仅临时保存到项目内，用于复用同一候选池，不能写入公共归档。
    const archive = JSON.parse(await readFile(join(root, 'docs/evidence/global-token-budget.json'), 'utf8'));
    assert.equal(corpus.sha256, archive.corpus.sha256);
    assert.match(counts, /budget-new:512\|508\|12139$/);
    await copyFile(join(root, 'backend/src/test/resources/rag-corpus/global-cases.json'), join(work, 'global-cases.json'));
    const dest = await mkdtemp(join(runtime, 'phase3-pool-'));
    console.log('Private pool:', dest);
    await copyFile(join(work, 'backend.txt'), join(dest, 'backend.txt'));
    for (const [start, end] of [[0, 40], [40, 80], [80, 110], [110, 140], [140, 151]]) {
      const name = 'rank-' + start + '.json';
      console.log(await java('Rank current ' + start, 'new', 'GlobalTokenBudget', 'new', 'pool',
        String(start), String(end), '/out/' + name));
      await copyFile(join(work, 'out', name), join(dest, name));
    }
    assert.deepEqual(await fingerprint(), sourceSha256);
    await writeFile(join(dest, 'environment.json'), JSON.stringify({ runId, corpus, counts, image, imageId,
      platform, pgImage, javaVersion, modelArtifact, tokenizerArtifact, sourceSha256, stages }));
  } else {
  const { measure } = await import('./global-token-budget-run.mjs');
  const report = await measure({ root, work, test, exec, java, counts, corpus });
  assert.deepEqual(await fingerprint(), sourceSha256, 'Evaluation source changed during run');
  const output = evidenceOutput('global-token-budget-' + runId + '.json');
  await writeFile(output, JSON.stringify({ schemaVersion: 1, runId, command, corpus,
    environment: { image, imageId, platform, pgImage, javaVersion, network: 'internal', activeProcessorCount: 4 },
    modelArtifact, tokenizerArtifact, sourceSha256, stages, ...report }) + '\n', { flag: 'wx' });
  console.log('[global-budget] ' + output);
  }
} finally {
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
