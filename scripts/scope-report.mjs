// 离线复算。盲评未运行，不将程序通过标作综合通过。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import { readFileSync,writeFileSync,existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { cases as previous } from './quality-holdout.mjs';
import { cases as fresh } from './scope-fresh.mjs';
import { ceilings,meter } from './scope-budget.mjs';

const home=new URL('../docs/evidence/scope-study/',import.meta.url);
const read=f=>readFileSync(new URL(f,home),'utf8').replaceAll('\r\n','\n');
const json=f=>JSON.parse(read(f+'.json'));
const lines=f=>existsSync(new URL(f+'.jsonl',home))?read(f+'.jsonl').trim().split('\n').filter(Boolean).map(JSON.parse):[];
const sha=v=>createHash('sha256').update(v).digest('hex');
const plan=json('plan'),end=json('end');
const samples=plan.groups.map(ids=>ids.map(id=>[...previous,...fresh].find(c=>c.id===id)));
assert.equal(plan.fixture,sha(JSON.stringify(samples)));
assert.equal(plan.fresh,sha(JSON.stringify(fresh)));
assert.equal(plan.model,'deepseek-flash');
assert.equal(plan.thinking,'disabled');
assert.equal(plan.slots,1);
assert.deepEqual(plan.ceilings,ceilings);
assert(read('protocol.md').includes(plan.artifact));
assert.equal(plan.runner,sha(read('../../../scripts/scope-run.mjs')));
const count=(rows,fn)=>rows.filter(fn).length;
const sum=(rows,fn)=>rows.reduce((a,r)=>a+fn(r),0);
const costs=list=>{
  const input=sum(list,r=>r.prompt_tokens),output=sum(list,r=>r.completion_tokens);
  const hit=sum(list,r=>r.prompt_cache_hit_tokens),miss=sum(list,r=>r.prompt_cache_miss_tokens);
  assert.equal(input,hit+miss);
  return {calls:list.length,input,hit,miss,output,total:input+output,hitPct:input?+(hit*100/input).toFixed(3):null};
};
const events=[],versions={},sources={},bindings={},allIds=new Set();
const result={};
for(const name of ['quality','scoped']){
  const p=json(name+'/plan'),c=json(name+'/config'),done=json(name+'/end');
  assert.deepEqual(p,{...plan,layout:name});
  assert.equal(c.claimBinding.layout,name.toUpperCase());
  bindings[name]=c.claimBinding.templateSha256;
  if(name==='quality')assert.equal(bindings.quality,'6d3fe64215c05fc42752fe92d25e4a677f0e58a7148b7b8572a85f0edcc9f09c');
  else {
    const old=json('quality/config');
    for(const key of ['prompt','templateSha256','policy','loopPolicy','decisionProtocol','toolset'])
      assert.deepEqual(c[key],old[key]);
  }
  const rows=lines(name+'/runs'),usage=lines(name+'/usage');
  const diag=json(name+'/diagnostics');
  for(const file of ['plan.json','config.json','usage.jsonl','runs.jsonl','end.json','diagnostics.json'])
    sources[name+'/'+file]=sha(read(name+'/'+file));
  events.push(...usage);
  const reported=usage.filter(u=>u.kind==='REPORTED');
  const receipts=new Map(reported.map(u=>[u.attemptId,u]));
  const answers=rows.filter(r=>r.group==='first');
  assert.equal(new Set(answers.map(r=>r.label)).size,answers.length);
  assert.equal(rows.length,done.commands);
  assert.equal(rows.filter(r=>r.status!=='SUCCEEDED').length,done.failures.length);
  const phases={},byId=new Set(),blocked=[];
  for(const r of rows) {
    assert.equal(c.fingerprint,r.fingerprint);
    for(const [i,a] of r.attempts.entries()) {
      assert(!allIds.has(a.id));
      const u=receipts.get(a.id);
      if(!u) {
        // 代理在 reserve 以前拒绝下一笔。只认触线后最后一条本地失败，不能把上游缺失回执记成零用量。
        assert(end.stopped && end.meter.unknown===0 && r===rows.at(-1) && a===r.attempts.at(-1));
        assert(r.error==='MODEL_HTTP_502' && a.status==='FAILED' && a.backendUsage===null && !a.systemSha);
        assert(!usage.some(e=>e.attemptId===a.id));
        assert.equal(usage.at(-1).sequence,end.meter.events);
        blocked.push({label:r.label,phase:a.requestPhase,localError:r.error});
        continue;
      }
      allIds.add(a.id);
      byId.add(a.id);
      assert(u && u.httpStatus===200);
      assert.deepEqual(a.backendUsage,{status:'REPORTED',cacheStatus:'REPORTED',inputTokens:u.prompt_tokens,
        outputTokens:u.completion_tokens,totalTokens:u.total_tokens,cacheHitTokens:u.prompt_cache_hit_tokens,
        cacheMissTokens:u.prompt_cache_miss_tokens});
      const phase=r.group==='seed'?'opening':a.requestPhase==='ACTION' && i?'actionAfterFirst':a.requestPhase;
      (phases[phase]??=[]).push(u);
    }
    assert.equal(sum(r.attempts.filter(a=>byId.has(a.id)),a=>receipts.get(a.id).total_tokens),r.tokens);
  }
  for(const e of [...diag.candidates,...diag.actionEvents,...diag.events]) assert(byId.has(e.attemptId));
  assert.equal(byId.size,reported.length);
  const details=answers.map(r=>{
    const sample=samples.flat().find(c=>c.id===r.label);
    assert.equal(r.expected,sample.expectedRelation);
    assert.equal(r.need,sample.toolNeed);
    const ok=r.status==='SUCCEEDED';
    if(ok){
      assert.equal(r.answer,sample.answer);
      assert.equal(r.question,sample.question);
      assert.equal(r.relationMatch,(r.evaluation.technical==='DISPUTED'?'CONTRADICTED':r.evaluation.technical)===r.expected);
    }
    const a=r.attempts[0];
    assert.equal(a.revealed,0);
    assert(a.initial||name==='scoped' && a.answerScope?.matchingExcerptIds.length===0);
    const tool=r.tools.filter(t=>t.actor==='model'&&t.tool==='search_knowledge');
    const fetched=tool.some(t=>t.execution==='EXECUTED'&&t.status==='FOUND'&&t.delivered&&t.hiddenVisible);
    const final=r.attempts.find(t=>t.requestPhase==='FINAL' && byId.has(t.id));
    return {label:r.label,need:r.need,expected:r.expected,ok,error:r.error,scope:a.answerScope?.section,
      initial:a.initial,searched:tool.length>0,fetched,observed:r.evaluation?.technical,issues:r.evaluation?.issues,
      match:!!r.relationMatch,programPass:ok&&r.relationMatch&&!r.evaluation.issues.length,
      final:final&&{...costs([receipts.get(final.id)]),system:final.systemSha,tail:final.controlChars,
        sharedChars:final.sharedChars},total:r.tokens};
  });
  const summary={planned:samples.flat().length,attempted:details.length,submitted:count(details,x=>x.ok),
    expectedSearch:count(details,x=>x.need==='required'),fetched:count(details,x=>x.need==='required'&&x.fetched),
    unnecessary:count(details,x=>x.need==='sufficient'&&x.searched),
    technicalMatch:count(details,x=>x.match),scopeAlerts:count(details,x=>x.issues?.includes('RULE_OUT_OF_SCOPE')),
    programPass:count(details,x=>x.programPass)};
  versions[name]={summary,blocked,notStarted:samples.flat().map(c=>c.id).filter(id=>!details.some(r=>r.label===id)),
    usage:costs(reported),phases:Object.fromEntries(Object.entries(phases).map(([k,v])=>[k,costs(v)])),details};
}
const guard=meter();
events.sort((a,b)=>a.sequence-b.sequence);
for(const [i,e] of events.entries()){
  assert.equal(e.sequence,i+1);
  if(e.kind==='RESERVED')guard.admit();
  guard.record(e);
}
assert.deepEqual(guard.state,end.meter);
assert.equal(end.stopped,!guard.available());
assert.equal(guard.state.unknown,0);
assert.equal(allIds.size,guard.state.requests);
const paired=versions.quality.details.filter(x=>x.final&&versions.scoped.details.some(y=>y.label===x.label&&y.final)).map(x=>x.label);
const pairedFinal={labels:paired};
for(const [name,v] of Object.entries(versions)){
  const finals=v.details.filter(x=>paired.includes(x.label)).map(x=>x.final);
  assert(new Set(finals.map(f=>f.system)).size<=1);
  const values=Object.fromEntries(['input','hit','miss','output','total','tail'].map(k=>[k,sum(finals,f=>f[k])]));
  pairedFinal[name]={...values,hitPct:values.input?+(values.hit*100/values.input).toFixed(3):null};
}
Object.assign(result,{usage:costs(events.filter(e=>e.kind==='REPORTED')),versions,pairedFinal,bindings,sources});
const content=JSON.stringify(result,null,2)+'\n';
const [mode,...extra]=process.argv.slice(2);
assert(!extra.length&&['--preview','--write','--check'].includes(mode));
if(mode==='--write')writeFileSync(evidenceOutput('scope-study', 'summary.json'),content,{flag:'wx'});
if(mode==='--check')assert.equal(read('summary.json'),content);
console.log(JSON.stringify({usage:result.usage,quality:versions.quality.summary,scoped:versions.scoped.summary,pairedFinal}));
