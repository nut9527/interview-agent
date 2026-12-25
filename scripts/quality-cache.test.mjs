import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { cacheStudy } from './cache-stats.mjs';

// 每个情境只造一笔请求，离线验证分组和账目，不依赖已跑完的归档。
const hash=s=>createHash('sha256').update(s).digest('hex');
function batch(version,mode,first,suffix=1,last=first+9) {
  const name=[version,mode,first,last,suffix].join('-');
  const selected=Array.from({length:last-first+1},(_,i)=>'family-'+(i+first));
  const layout=version==='base'?'hybrid':'quality',fingerprint=hash(layout);
  const plan={version,mode,first,last,batch:name,selected,layout,model:'deepseek-flash',
    formal:first<21 && suffix===1,...(first===21?{transfer:true,independent:true}:{}),
    artifact:hash(version),fixture:hash(JSON.stringify(selected)),limit:100};
  const usage=[];
  const runs=selected.map(family=>{
    const id=hash(name+family),hit=first===21 ? 0 : suffix>1 ? 10 : version==='base' ? 6 : 8;
    usage.push({kind:'RESERVED',attemptId:id,requestSha256:hash(id),maxOutputTokens:20},
      {kind:'REPORTED',attemptId:id,httpStatus:200,prompt_tokens:10,completion_tokens:2,total_tokens:12,
        prompt_cache_hit_tokens:hit,prompt_cache_miss_tokens:10-hit});
    return {batch:name,version,mode,family,fingerprint,split:first<=10?'dev':'heldout',
      group:mode==='pairs'?'first':'seed',round:mode==='pairs'?1:0,status:'SUCCEEDED',
      calls:1,unknown:0,input:10,output:2,tokens:12,attempts:[{id,requestPhase:'ACTION',tokens:12,cache:hit}],
      need:'required',tools:[{actor:'model',tool:'search_knowledge',execution:'EXECUTED',
        status:'FOUND',delivered:true,hiddenVisible:true}]};
  });
  return {name,plan,config:[{fingerprint,claimBinding:{layout:layout.toUpperCase()}}],usage,runs,
    end:{requests:runs.length,used:runs.length*12,unknown:0},diagnostics:{batch:name,events:[]}};
}
const study=batches=>cacheStudy(batches,{quality:true});

test('charge formal, independent and pilot requests once and keep their rates separate',()=>{
  const batches=[];
  for (const version of ['base','tuned']) {
    for (const mode of ['pairs','repeat','dialogues']) {
      for (const first of [1,11]) batches.push(batch(version,mode,first));
    }
    batches.push(batch(version,'pairs',21));
  }
  const pilot=batch('tuned','pairs',2,3,4);
  const result=study([...batches,pilot]);
  assert.equal(result.total.requests,143);
  assert.equal(result.total.cacheHit,60*6+60*8+3*10);
  assert.equal(result.hybrid,undefined);
  assert.equal(result.formal.base.total.hitRatePct,60);
  assert.equal(result.formal.tuned.total.hitRatePct,80);
  assert.equal(result.formal.tuned.recovery.primary.attempted,20);
  assert.equal(result.formal.tuned.recovery.split.heldout.search.fetched,10);
  assert.equal(result.formal.base.dialogues.sessions,20);
  assert.equal(result.transfer.base.total.hitRatePct,0);
  assert.equal(result.transfer.tuned.recovery.search.fetched,10);
  assert.equal(result.batches.filter(b=>b.independent).length,2);
  assert.deepEqual(Object.keys(result.pilots),[pilot.name]);
  assert.equal(result.pilots[pilot.name].total.hitRatePct,100);
});

test('reject incorrect layouts, labels, suffixes and split contamination',()=>{
  const independent=()=>batch('base','pairs',21);
  for (const key of ['transfer','independent']) {
    const b=independent();
    delete b.plan[key];
    assert.throws(()=>study([b]),/cohort/);
  }
  for (const b of [batch('base','pairs',21,2),batch('base','dialogues',21),
    batch('tuned','repeat',11,2),batch('tuned','pairs',1,1,5)]) {
    assert.throws(()=>study([b]),/cohort/);
  }
  const b=independent();
  b.plan.formal=true;
  assert.throws(()=>study([b]),/cohort/);
  b.plan.formal=false;
  b.runs[0].split='dev';
  assert.throws(()=>study([b]),/split/);
  b.plan.layout='legacy';
  assert.throws(()=>study([b]),/layout/);
});

test('check paired samples across versions and modes and reject independent overlap',()=>{
  const base=batch('base','pairs',1),tuned=batch('tuned','repeat',1);
  assert.equal(study([base]).formal.base.total.requests,10);
  tuned.plan.fixture=hash('changed');
  assert.throws(()=>study([base,tuned]),/sample mismatch/);
  const newSet=batch('tuned','pairs',21);
  newSet.plan.selected[0]=base.plan.selected[0];
  assert.throws(()=>study([base,newSet]),/Overlapping/);
});
