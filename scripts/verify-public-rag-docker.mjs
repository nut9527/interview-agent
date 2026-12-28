// 只读挂载离线编译产物，用真实 BGE、公共检索、MCP 及业务客户端验收，不接入已有服务或数据库。
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PROJECT_ROOT as root, findExecutable } from './dev.mjs';
import { mount, openRetrievalDocker } from './verify/retrieval-docker.mjs';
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
const { work, repo, controller, run, exec, local, createNetwork, start, close,
  inspectImages, compileBackend, classpath, compileEmbedding, waitForBge } =
  await openRetrievalDocker({ docker, prefix: 'public-rag', workPrefix: 'public-rag-docker-' });
const probe = 'cn.edu.whu.zhizhida.knowledge.PublicRagDockerProbe';
let java, node;
try {
  const [jdk, js] = await inspectImages([javaImage, nodeImage]);
  await compileBackend(mvn);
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
  await compileEmbedding();

  const scripts = join(work, 'scripts');
  await mkdir(scripts);
  for (const name of ['public-rag-docker-check.mjs', 'mcp-reference-cases.mjs']) {
    await copyFile(join(root, 'scripts', name), join(scripts, name));
  }
  await copyFile(join(work, 'backend/classes/reference-library/catalog.json'), join(scripts, 'catalog.json'));
  await createNetwork();
  const jvm = ['-XX:-UsePerfData', '-XX:ActiveProcessorCount=2', '-Duser.home=/tmp', '-Dfile.encoding=UTF-8'];
  java = await start('backend', ...mount(repo, '/repo'), ...mount(work, '/work'),
    '-e', 'DJL_CACHE_DIR=/tmp/djl', '-e', 'ENGINE_CACHE_DIR=/tmp/djl', '--entrypoint', 'java',
    jdk, ...jvm, '-Xmx768m', '-Dembedding.port=18093', '@/work/embedding.args', 'cn.edu.whu.zhizhida.embedding.EmbeddingServer');
  await waitForBge(java);
  await run('Warm public index', docker, ['exec', '-d', java, 'sh', '-c', 'exec "$@" >/tmp/public-rag.log 2>&1',
    'probe', 'java', ...jvm, '-Xmx1g', '@/work/backend.args', probe]);
  node = await start('mcp-reference', ...mount(join(root, 'services', 'mcp-reference'), '/app'), ...mount(scripts, '/scripts'),
    '-e', 'PUBLIC_RAG_URL=http://backend:18094/internal/public-rag/search', '-e', 'MCP_BIND_HOST=0.0.0.0',
    '--user', 'node', '--entrypoint', 'node', js, '/app/server.mjs');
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
  await close();
}
