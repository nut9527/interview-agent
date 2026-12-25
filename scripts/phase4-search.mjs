// 在 evaluate-global-token-budget.mjs 创建的隔离网络和临时向量库中执行。只输出计时、题号与结果摘要。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile, readFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function measureSearch({root, work, test, java, exec, pg, docker, stage, corpus, counts}) {
  const archive = JSON.parse(await readFile(join(root,'docs/evidence/global-token-budget.json'),'utf8'));
  assert.equal(corpus.sha256,archive.corpus.sha256);
  assert.match(counts,/budget-new:512\|508\|12139$/);
  const file='Phase4Search.java';
  await copyFile(join(root,test,file),join(work,file));
  await copyFile(join(root,'backend/src/test/resources/rag-corpus/global-cases.json'),join(work,'global-cases.json'));
  const helperSha256=createHash('sha256').update(await readFile(join(work,file))).digest('hex');
  await exec('Compile HTTP load probe','javac','-proc:none','-encoding','UTF-8','@/work/backend.args',
    '-d','/tmp/measure','/work/'+file);
  const samples=[];
  const run=async (phase,levels)=>{
    console.log(await java('Search '+phase,'new','Phase4Search',phase,levels));
    const data=JSON.parse(await readFile(join(work,'out',phase+'.json'),'utf8'));
    assert.equal(data.phase,phase);
    assert.equal(data.digest,corpus.sha256);
    assert.deepEqual(data.samples.map(r=>r.concurrency),levels.split(',').map(Number));
    samples.push(...data.samples);
  };
  // 仅切换本次新建容器内的临时库，不停止服务或删除索引。连接错误由 pgvector 实际返回。
  const allow=enabled=>stage(enabled?'Restore isolated DB':'Reject isolated DB connections',docker,
    ['exec',pg,'psql','-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1','-c',
      'ALTER DATABASE agent_vectors ALLOW_CONNECTIONS '+(enabled?'true':'false')]);
  await run('healthy','1,2,4,8');
  try {
    await allow(false);
    await run('unavailable','1,4');
  } finally { await allow(true); }
  await run('restored','4');
  return {helperSha256, activeProcessorCount:4, samples};
}
