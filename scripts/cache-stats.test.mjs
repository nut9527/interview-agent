import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { cacheStudy, summarizeCache } from './cache-stats.mjs';

// 只使用合成账本。模型返回的 phase 故意填错，发送阶段应取自数据库预留记录。
const hash = s => createHash('sha256').update(s).digest('hex');
const fingerprint=hash('config');
const model='deepseek-flash';
function study(name='base-dialogues-1-2-1',formal=true) {
  const version=name.split('-')[0];
  const plan={model,batch:name,version,mode:'dialogues',selected:['alpha','beta'],
    formal,layout:version==='base'?'legacy':'prefix',artifact:hash(version),fixture:hash('samples'),limit:40};
  return {name,plan,end:{requests:0,used:0,unknown:0},config:[{fingerprint}],usage:[],runs:[]};
}
function add(b,family,round,{phase='ACTION',ok=true,input=10,hit=0,miss=input-hit,unknown=false}={}) {
  const id=hash(b.name+'-'+b.runs.length);
  const a={id,requestPhase:phase,phase:'FINAL',ms:10};
  const row={batch:b.name,version:b.plan.version,mode:b.plan.mode,family,round,fingerprint,split:'dev',
    group:round?'multi':'seed',status:ok?'SUCCEEDED':'FAILED',action:round===6?'FINISH':'FOLLOW_UP',
    calls:1,ms:500,unknown:unknown?1:0,input:0,output:0,tokens:0,attempts:[a]};
  b.runs.push(row);
  b.usage.push({kind:'RESERVED',attemptId:id,requestSha256:hash(id),maxOutputTokens:100});
  b.end.requests++;
  if (unknown) {
    b.usage.push({kind:'UNKNOWN',attemptId:id});
    b.end.unknown++;
  } else {
    Object.assign(row,{input,output:2,tokens:input+2});
    Object.assign(a,{cache:hit,tokens:row.tokens});
    b.usage.push({kind:'REPORTED',attemptId:id,httpStatus:200,prompt_tokens:input,completion_tokens:2,
      total_tokens:row.tokens,prompt_cache_hit_tokens:hit,prompt_cache_miss_tokens:miss});
    b.end.used+=row.tokens;
  }
  return a;
}
function six(b,family) {
  for (let round=0;round<=6;round++) add(b,family,round,{hit:round===6?5:1});
}

test('weighted coverage distinguishes legacy, malformed, zero, missing and unknown costs',()=>{
  const b=study();
  const a=add(b,'alpha',0,{input:100,hit:90});
  a.backendUsage={status:'REPORTED',inputTokens:100,outputTokens:2,totalTokens:102};
  add(b,'alpha',1,{input:50,hit:0});
  add(b,'alpha',2,{input:25,hit:null,miss:null});
  add(b,'alpha',3,{input:5,hit:2,miss:2});
  add(b,'alpha',4,{input:10,hit:8,miss:null});
  add(b,'alpha',5,{unknown:true});
  const copy=structuredClone(b);
  const {total,formal}=cacheStudy([b]);
  assert.deepEqual(b,copy);
  assert.deepEqual([total.requests,total.reported,total.unknownUsage],[6,5,1]);
  assert.deepEqual([total.cacheReported,total.cacheInvalid,total.cacheMissing],[2,1,2]);
  assert.deepEqual([total.input,total.cacheHit,total.cacheMiss,total.cacheUnclassifiedInput],[190,90,60,40]);
  assert.equal(total.hitRatePct,60);
  assert.equal(total.knownInputCoveragePct,78.9474);
  assert.equal(total.requestCoveragePct,33.3333);
  assert.equal(formal.base.backend.LEGACY,1);
  assert.equal(formal.base.dialogues.missPerCompletion,null);
});

test('sender phase, retries, failed openings and abandoned sessions stay in total cost',()=>{
  const b=study();
  add(b,'alpha',0,{ok:false,hit:3});
  six(b,'alpha');
  add(b,'beta',0,{hit:5});
  add(b,'beta',1,{ok:false,phase:'FINAL_REPAIR',hit:3});
  const {formal}=cacheStudy([b]),{dialogues:d}=formal.base;
  assert.equal(d.completed,1);
  assert.equal(d.sessions,2);
  assert.equal(d.completionPct,50);
  assert.equal(d.missPerCompletion,7+6*9+5+5+7);
  assert.equal(d.completeOnly.missPerSession,7+6*9+5);
  assert.equal(d.completeOnly.round[6].hitRatePct,50);
  assert.equal(d.phaseByRound[1].FINAL_REPAIR.requests,1);
  assert.equal(formal.base.phase.ACTION.requests,9);
  assert.equal(formal.base.phase.FINAL,undefined);
  assert.equal(formal.base.repeatsOfOpening.requests,1);
  assert.equal(formal.base.failedCommands.requests,2);
  b.runs[2].attempts[0].requestPhase=undefined;
  assert.throws(()=>cacheStudy([b]),/phase/);
});

test('only matched finished families enter common completion and pilots are always charged',()=>{
  const base=study(), tuned=study('tuned-dialogues-1-2-1'),pilot=study('tuned-dialogues-1-2-2',false);
  six(base,'alpha'); six(base,'beta'); six(tuned,'alpha');
  add(tuned,'beta',0,{ok:false});
  add(pilot,'beta',0,{input:200,hit:150});
  const result=cacheStudy([base,tuned,pilot]);
  assert.deepEqual(result.commonFamilies,['alpha']);
  assert.equal(result.formal.base.dialogues.commonComplete.sessions,1);
  assert.equal(result.formal.tuned.dialogues.commonComplete.total.input,70);
  assert.equal(result.formal.base.dialogues.completeOnly.sessions,2);
  assert.equal(result.formal.tuned.dialogues.missPerCompletion,69);
  assert.equal(result.pilots.prefix.total.input,200);
  assert.equal(result.total.input,420);
  assert.equal(result.formal.tuned.total.input,80);
});

test('incomplete cache reporting cannot produce false cost reductions',()=>{
  const b=study();
  six(b,'alpha');
  delete b.usage[1].prompt_cache_miss_tokens;
  const d=cacheStudy([b]).formal.base.dialogues;
  assert.equal(d.completed,1);
  assert.equal(d.missPerCompletion,null);
  assert.equal(d.tokensPerCompletion,84);
  assert.equal(d.total.cacheMissing,1);
  assert.equal(d.round[0].hitRatePct,null);
});

test('a tool continuation and final repair are separate requests in one answer, not duplicate rounds',()=>{
  const b=study();
  add(b,'alpha',0);
  for (const phase of ['ACTION','ACTION','FINAL','FINAL_REPAIR']) add(b,'alpha',1,{phase,hit:6});
  const rest=b.runs.splice(2);
  for (const row of rest) {
    b.runs[1].attempts.push(...row.attempts);
    for (const key of ['input','output','tokens','calls']) b.runs[1][key]+=row[key];
  }
  const report=cacheStudy([b]).formal.base;
  assert.equal(report.laterActions.requests,1);
  assert.equal(report.phase.FINAL_REPAIR.requests,1);
  assert.equal(report.dialogues.round[1].requests,4);
  assert.equal(report.dialogues.round[1].cacheHit,24);
});

test('prefix overlap uses adjacent first requests of the same phase and keeps zero overlap',()=>{
  const b=study();
  add(b,'alpha',0);
  add(b,'alpha',1).systemSha=hash('first');
  const next=add(b,'alpha',2);
  Object.assign(next,{systemSha:hash('second'),sameSystem:false,sharedMessageChars:0});
  Object.assign(add(b,'alpha',3),{systemSha:hash('second'),sameSystem:true,sharedMessageChars:234});
  const overlap=cacheStudy([b]).formal.base.dialogues.sharedMessages.ACTION;
  assert.equal(overlap.pairs,2);
  assert.equal(overlap.sameSystem,1);
  assert.equal(overlap.meanSharedMessageChars,117);
  next.sameSystem=true;
  assert.throws(()=>cacheStudy([b]),/prefix/);
});

test('reject duplicate or unlinked attempts, altered costs and backend split discrepancies',()=>{
  for (const mutate of [b=>b.usage.push(b.usage[0]),b=>b.runs.splice(0),
    b=>b.runs[0].attempts[0].backendUsage.cacheMissTokens++,
    b=>b.runs[0].attempts[0].backendUsage.totalTokens++,
    b=>b.usage[1].total_tokens++,b=>b.end.used++,b=>b.usage[1].prompt_cache_hit_tokens++]) {
    const b=study();
    const a=add(b,'alpha',0,{hit:4});
    a.backendUsage={status:'REPORTED',cacheStatus:'REPORTED',inputTokens:10,outputTokens:2,
      totalTokens:12,cacheHitTokens:4,cacheMissTokens:6};
    assert.equal(cacheStudy([b]).formal.base.backend.REPORTED,1);
    mutate(b);
    assert.throws(()=>cacheStudy([b]));
  }
});

test('paid blind retries, including absent cache splits, do not contaminate interview hit rate',()=>{
  const b=study();
  add(b,'alpha',0,{input:20,hit:20});
  const mapping=[{id:'a',index:0,label:'alpha'}],options={seed:'s',batchSize:4,maxAttempts:2};
  const event={batch:0,ids:['a'],requestSha256:hash('body'),binding:hash(JSON.stringify(['s',4,2,mapping])),
    attempt:1,status:'INVALID_REVIEW',usage:{input:10,output:5,tokens:15,cacheStatus:'INVALID'}};
  const blind={name:'blind-dev',plan:{model,options,batches:[b.name],sourceSha:hash('in'),judgeSha:hash('judge')},
    mapping,ledger:[event,{...event,status:'OK',attempt:2,
      usage:{input:10,output:5,tokens:15,hit:3,miss:7,cacheStatus:'REPORTED'}}],
    summary:{calls:2,retries:1,input:20,output:10,tokens:30,unknownUsage:0,cacheReported:1,
      cacheMissing:0,cacheInvalid:1,cacheHit:3,cacheMiss:7,cacheUnclassifiedInput:10}};
  const result=cacheStudy([b,blind]);
  assert.equal(result.formal.base.total.hitRatePct,100);
  assert.equal(result.blind.hitRatePct,30);
  assert.equal(result.blind.knownInputCoveragePct,50);
  assert.equal(result.total.hitRatePct,76.6667);
  assert.equal(result.total.tokens,52);
  blind.summary.cacheHit++;
  assert.throws(()=>cacheStudy([b,blind]));
});

function recoveryBatch(mode='pairs') {
  const b=study('tuned-'+mode+'-1-2-1');
  Object.assign(b.plan,{mode,layout:'recovery'});
  b.diagnostics={batch:b.name,events:[]};
  return b;
}
const recovery=(...batches)=>cacheStudy(batches,{recovery:true}).formal.tuned.recovery;

test('recovery counts required primary retrieval once, separately from successful submission and pilots',()=>{
  const b=recoveryBatch(),pilot=study('candidate-pairs-1-2-2',false);
  pilot.diagnostics={batch:pilot.name,events:[]};
  add(pilot,'alpha',0);
  const found={actor:'model',tool:'search_knowledge',execution:'EXECUTED',status:'FOUND',delivered:true,hiddenVisible:true};
  for (const tools of [[found,found],[{...found,actor:'prefetch'}],[{...found,delivered:false}],
    [{...found,hiddenVisible:false}],[{...found,status:'EMPTY'}],[{...found,execution:'REJECTED'}]]) {
    add(b,'alpha',1,{ok:tools.length===1});
    Object.assign(b.runs.at(-1),{group:'first',need:'required',tools});
  }
  const report=cacheStudy([b,pilot],{recovery:true});
  assert.deepEqual(report.formal.tuned.recovery.search,{required:6,executed:4,fetched:1,
    fetchedPct:16.6667,fetchedAndCommitted:0});
  assert.equal(report.pilots[pilot.name].recovery.search.required,0);
  pilot.plan.transfer=true;
  const extra=cacheStudy([b,pilot],{recovery:true});
  assert.deepEqual(extra.pilots,{});
  assert.equal(extra.transfer[pilot.plan.version].total.requests,1);
  assert.deepEqual(extra.formal,report.formal);
  assert.deepEqual(extra.total,report.total);
  assert.equal(cacheStudy([b]).formal.tuned.recovery,undefined);
  assert.throws(()=>summarizeCache(false,'--other'),/--recovery/);
});

test('recovery links each rejection to the outbound attempt and avoids double-charging repeat rejections',()=>{
  const b=recoveryBatch();
  const initial=add(b,'alpha',1,{phase:'FINAL',ok:false});
  const repair=add(b,'alpha',1,{phase:'FINAL_REPAIR',hit:6});
  const extra=b.runs.pop(),row=b.runs[0];
  Object.assign(row,{label:'alpha-wrong',ordinal:1,group:'first'});
  row.attempts.push(repair);
  for (const key of ['input','output','tokens','calls']) row[key]+=extra[key];
  const e={phase:'VALIDATE',code:'MODEL_OUTPUT_INVALID',reason:'MISSING_FIELD',fieldPath:'agentDecision.action',
    label:row.label,ordinal:1,attempt:1,repaired:false,attemptId:initial.id};
  b.diagnostics.events=[{...e,attempt:2,repaired:true,attemptId:repair.id},e];
  const r=recovery(b);
  assert.equal(r.validationRejected,2);
  assert.deepEqual(r.missingAction.round[1],{events:2,initial:1,afterRepair:1});
  assert.equal(r.missingAction.commands,1);
  assert.equal(r.missingAction.failed,1);
  assert.equal(r.missingAction.finalRepairs.cacheMiss,4);
  assert.equal(r.primaryFinalRepairs.requests,1);
  e.reason='INVALID_VALUE';
  assert.equal(recovery(b).missingAction.finalRepairs.requests,0);
  assert.equal(recovery(b).finalRepairs.requests,1);
  for (const bad of [{ordinal:2},{attempt:2},{label:'other'},{repaired:true},{attemptId:hash('missing')}]) {
    b.diagnostics.events[1]={...e,...bad};
    assert.throws(()=>recovery(b),/rejection/i);
  }
  b.diagnostics.events=[e,e];
  assert.throws(()=>recovery(b),/Duplicate rejection/);
});

test('second unknown distinguishes attempted failures, unreached families, fixed and natural dialogues',()=>{
  const pairs=recoveryBatch(),multi=recoveryBatch('dialogues');
  multi.plan.selected=['sale-pass','other'];
  for (const family of pairs.plan.selected) {
    add(pairs,family,1);
    Object.assign(pairs.runs.at(-1),{label:family+'-unanswered',group:'first',kind:'unanswered'});
    add(pairs,family,2,{ok:family==='alpha'});
    Object.assign(pairs.runs.at(-1),{label:family+'-unanswered-second',group:'second',action:'ADVANCE',
      allowed:['FOLLOW_UP','ADVANCE']});
  }
  add(multi,'sale-pass',1);
  add(multi,'other',1);
  add(multi,'other',2);
  const r=recovery(pairs,multi);
  assert.deepEqual(r.unknownSecond.pairs,{families:2,attempted:2,notReached:0,advance:1,followUp:0,failed:1,hasChoice:1});
  assert.equal(r.unknownSecond.dialogues.notReached,1);
  add(multi,'sale-pass',2);
  assert.equal(recovery(pairs,multi).split.dev.unknownSecond.dialogues.followUp,1);
  pairs.runs[0].status='FAILED';
  assert.throws(()=>recovery(pairs),/matching first/);
});

function supplementalBatch(name,{formal=false,hybrid=false,transfer=false}={}) {
  const b=study(name,formal);
  Object.assign(b.plan,{mode:name.split('-')[1],hybrid,transfer,
    layout:hybrid?'hybrid':b.plan.version==='base'?'legacy':'recovery'});
  b.diagnostics={batch:b.name,events:[]};
  return b;
}

test('hybrid reuses only matching baseline batches and computes a separate common cohort without extra billing',()=>{
  const base=supplementalBatch('base-dialogues-1-10-1',{formal:true});
  const tuned=supplementalBatch('tuned-dialogues-1-10-1',{formal:true});
  const hybrid=supplementalBatch('tuned-dialogues-1-10-2',{hybrid:true});
  const pairs=supplementalBatch('base-pairs-1-10-1',{formal:true});
  const pilot=supplementalBatch('tuned-pairs-1-5-2');
  six(base,'alpha'); six(base,'beta');
  six(tuned,'alpha'); add(tuned,'beta',0,{ok:false});
  six(hybrid,'beta'); add(hybrid,'alpha',0,{ok:false});
  add(pairs,'alpha',1);
  Object.assign(pairs.runs[0],{group:'first',need:'sufficient',tools:[]});
  add(pilot,'alpha',0);
  const original=[base,tuned,pairs,pilot];
  const before=cacheStudy(original,{recovery:true});
  assert.equal(before.hybrid,undefined);
  const r=cacheStudy([hybrid,...original],{recovery:true});
  assert.deepEqual(r.formal,before.formal);
  assert.deepEqual(r.pilots,before.pilots);
  assert.deepEqual(r.commonFamilies,['alpha']);
  assert.deepEqual(r.hybridCommonFamilies,['beta']);
  assert.equal(r.hybrid.base.dialogues.commonComplete.sessions,1);
  assert.equal(r.hybrid.tuned.dialogues.commonComplete.sessions,1);
  assert.equal(r.hybrid.base.recovery.primary.attempted,0);
  assert.equal(r.formal.base.recovery.primary.attempted,1);
  assert.equal(r.hybrid.tuned.recovery.split.dev.commands.committed,7);
  assert.equal(r.total.requests,before.total.requests+hybrid.end.requests);
  assert.equal(r.interview.tokens,before.interview.tokens+hybrid.end.used);
  const next=supplementalBatch('tuned-pairs-1-10-2',{hybrid:true});
  add(next,'alpha',1);
  Object.assign(next.runs[0],{group:'first',need:'required',tools:[]});
  const full=cacheStudy([...original,hybrid,next],{recovery:true});
  assert.deepEqual(full.hybrid.base.total,full.formal.base.total);
  assert.equal(full.hybrid.tuned.recovery.search.required,1);
  assert.equal(full.total.requests,r.total.requests+1);
  next.plan.fixture=hash('different');
  assert.throws(()=>cacheStudy([pairs,next],{recovery:true}),/baseline/);
  hybrid.plan.formal=true;
  assert.throws(()=>cacheStudy([base,hybrid],{recovery:true}),/hybrid plan/);
});

test('hybrid transfer stays distinct from both the original transfer and the supplementary comparison',()=>{
  const tuned=supplementalBatch('tuned-pairs-21-24-1',{transfer:true});
  const extra=supplementalBatch('tuned-pairs-21-24-2',{transfer:true,hybrid:true});
  for (const b of [tuned,extra]) {
    add(b,'alpha',1);
    Object.assign(b.runs[0],{group:'first',need:'required',tools:[]});
  }
  const r=cacheStudy([tuned,extra],{recovery:true});
  assert.deepEqual(r.formal,{});
  assert.deepEqual(r.pilots,{});
  assert.equal(r.hybrid,undefined);
  assert.equal(r.transfer.tuned.recovery.primary.committed,1);
  assert.equal(r.transfer.hybrid.recovery.primary.committed,1);
  assert.equal(r.total.requests,2);
});
