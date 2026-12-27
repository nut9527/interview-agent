// 仅由 evaluate-global-token-budget --live-search 在本轮临时内部网络调用。
import assert from 'node:assert/strict';
import { copyFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function measureLive({root, work, java, exec, start, docker, stage, corpus, counts}) {
  const frozen = JSON.parse(await readFile(join(root, 'docs/evidence/global-token-budget.json'), 'utf8'));
  assert.equal(corpus.sha256, frozen.corpus.sha256);
  assert.match(counts, /budget-new:512\|508\|12139$/);
  const node = await stage('Check local Node image', docker, ['image','inspect','--format','{{.Id}}',
    'public.ecr.aws/docker/library/node:22.14.0-alpine']);
  assert.match(node, /^sha256:[0-9a-f]{64}$/);
  await start('mcp-reference','--read-only','--user','node','--mount',
    'type=bind,source=' + join(root,'services/mcp-reference') + ',target=/mcp,readonly',
    '-e','MCP_BIND_HOST=0.0.0.0','-e','PUBLIC_RAG_URL=http://backend:18094/internal/public-rag/search',
    node,'node','/mcp/server.mjs');
  await copyFile(join(root,'scripts/LiveSearch.java'),join(work,'LiveSearch.java'));
  await copyFile(join(root,'backend/src/test/resources/rag-corpus/global-cases.json'),join(work,'global-cases.json'));
  await exec('Compile MCP probe','javac','-proc:none','-encoding','UTF-8','@/work/backend.args',
    '-d','/tmp/measure','/work/LiveSearch.java');
  const samples = {};
  for (const profile of ['default','lock500']) {
    console.log(await java('MCP '+profile,'new','LiveSearch',profile));
    const groups = JSON.parse(await readFile(join(work,'out',profile+'.json'),'utf8'));
    for (const phase of ['normal','locked','recovery']) {
      const waves = groups.filter(g => g.phase === phase);
      assert.deepEqual(waves.map(g => g.slots).sort(), [1,4,8]);
      for (const {rows} of waves) {
        assert.equal(rows.length, 16);
        assert.deepEqual(rows.map(x => x.id), waves[0].rows.map(x => x.id));
      }
    }
    samples[profile] = groups;
  }
  assert.equal(samples.default.find(g => g.phase === 'sources').rows.length, 151);
  return {node, activeProcessorCount:4, samples};
}
