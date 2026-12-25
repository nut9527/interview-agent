// 不需要 date/ 或模型。用逐次 HTTP 结果重新核对归档统计，核查故障后的结果一致性。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = name=>JSON.parse(readFileSync(new URL('../docs/evidence/phase4/search-'+name+'.json',import.meta.url)));
const before = read('before'), after = read('after');
const shape = ['healthy/1','healthy/2','healthy/4','healthy/8','unavailable/1','unavailable/4','restored/4'];
const key = s=>s.phase+'/'+s.concurrency;

test('public search verifies the same isolated index, fixed questions, concurrency levels and P95',()=>{
  for (const field of ['helperSha256','corpus','counts','javaVersion','imageId','pgImage','modelArtifact','activeProcessorCount'])
    assert.deepEqual(before[field],after[field]);
  const inputs=Object.keys(before.sourceSha256).sort();
  assert.deepEqual(inputs,Object.keys(after.sourceSha256).sort());
  assert.deepEqual(inputs.filter(path=>before.sourceSha256[path]!==after.sourceSha256[path])
    .map(path=>path.split('/').pop()).sort(),['EmbeddingServer.java','HybridKnowledgeSearch.java','PublicReferenceSearch.java']);
  assert.notEqual(before.runId,after.runId);
  for (const run of [before,after]) {
    assert.equal(run.corpus.documents,508);
    assert.match(run.counts,/budget-new:512\|508\|12139$/);
    assert.deepEqual(run.samples.map(key),shape);
    for (const s of run.samples) {
      assert.equal(s.requests,24);
      assert.equal(s.observations.length,s.requests);
      assert.equal(new Set(s.observations.map(o=>o.id)).size,s.requests);
      assert.deepEqual(s.observations.map(o=>o.id),before.samples[0].observations.map(o=>o.id));
      const p95 = name=>s.observations.map(o=>o[name]).sort((a,b)=>a-b)[Math.ceil(s.requests*.95)-1];
      for (const field of ['beforeVector','afterVector','vector','httpAndQueue'])
        assert.equal(p95(field+'Ms'),s[field+'P95Ms']);
      assert.equal(p95('ms'),s.p95Ms);
      assert.equal(s.observations.map(o=>o.ms).sort((a,b)=>a-b)[11],s.p50Ms);
      assert.equal(s.requestsPerSecond,s.requests*1000/s.wallMs);
      assert.equal(s.over3s,s.observations.filter(o=>o.ms>3000).length);
      for (const o of s.observations) {
        assert(Math.abs(o.ms-o.httpAndQueueMs-o.beforeVectorMs-o.vectorMs-o.afterVectorMs)<1e-6);
        assert.match(o.hash,/^[a-f0-9]{64}$/);
        assert(o.references>=0 && o.references<=3);
      }
    }
  }
});

test('pgvector connection refusal falls back to equivalent lexical results and recovery resumes hybrid search',()=>{
  const normal=before.samples[0].observations.map(r=>r.hash);
  const degraded=before.samples.find(s=>s.phase==='unavailable').observations.map(r=>r.hash);
  for(const run of [before,after]) for (const s of run.samples) {
    const down=s.phase==='unavailable';
    assert.equal(s.hybrid+s.fallbacks,s.requests);
    assert.equal(s.hybrid,s.observations.filter(r=>r.mode==='hybrid').length);
    if (down) assert.equal(s.fallbacks,s.requests);
    if (!down && s.concurrency===1) assert.equal(s.fallbacks,0);
    assert.equal(s.vectorFailures,s.fallbacks);
    if (down) assert.equal(s.matchedPureLexical,true);
    for(const [i,row] of s.observations.entries()) {
      assert.equal(row.mode,row.vectorError?'bm25f':'hybrid');
      if (down && s.concurrency===1) assert.equal(row.sqlState,'55000');
      if (!down) assert(!row.sqlState);
      assert.equal(row.hash,row.mode==='bm25f'?degraded[i]:normal[i]);
    }
  }
});
