// 单次收费入口。两独立服务串行作答，共享计量和熔断；不为缓存预热或失败补跑。
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PROJECT_ROOT as root } from './dev.mjs';
import { sha, withStack } from './phase2-runtime.mjs';
import { client, fixture } from './phase2-session.mjs';
import { inspect } from './phase2-results.mjs';
import { diagnose } from './behavior-diagnostics.mjs';
import { cases as previous } from './quality-holdout.mjs';
import { cases as fresh } from './scope-fresh.mjs';
import { ceilings, meter } from './scope-budget.mjs';

assert.deepEqual(process.argv.slice(2),['--real']);
const home=join(root,'docs/evidence/scope-study');
assert.equal(await realpath(home),join(await realpath(root),'docs/evidence/scope-study'));
const frozen=sha(JSON.stringify(fresh));
assert.equal(frozen,'a660846bf515d1f2dec0a477244f960f12d4bbda664aade039fec7dfca7a2988');
const samples=[
  ['grader-pick-wrong','grader-pick-adequate'],
  ['asset-tags-wrong','asset-tags-conflict']
].map(ids=>ids.map(id=>previous.find(c=>c.id===id))).concat([fresh]);
const batches=['quality','scoped'];
const jar='backend/target/scope-study/zhizhida-backend-0.1.0-SNAPSHOT.jar';
process.env.PHASE2_JAR=jar;
const artifact=sha(await readFile(join(root,jar)));
const runner=sha(await readFile(join(root,'scripts/scope-run.mjs')));
const save=(name,data)=>writeFile(join(home,name+'.json'),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const line=(name,data)=>appendFile(join(home,name+'.jsonl'),JSON.stringify(data)+'\n');
const budget=meter(), active=new Map();
const model='deepseek-flash';
const plan={at:new Date().toISOString(),model,thinking:'disabled',artifact,runner,ceilings,limit:ceilings.requests,
  fresh:frozen,fixture:sha(JSON.stringify(samples)),groups:samples.map(g=>g.map(c=>c.id)),
  order:samples.map((_,i)=>i%2?['scoped','quality']:batches),slots:1};
await save('plan',plan);
for(const name of batches) {
  await mkdir(join(home,name));
  await save(name+'/plan',{...plan,layout:name});
}
function options(name) {
  return {slots:1,promptLayout:name,alternate:name==='scoped',beforeSend(request,configured) {
    assert.equal(model,configured);
    assert.equal(request.model,model);
    budget.admit();
  },async onRecord(type,data) {
    if(type!=='usage')return;
    budget.record(data);
    await line(name+'/usage',{...data,attemptId:sha(data.attemptId),sequence:budget.state.events,at:new Date().toISOString()});
  }};
}
const shared=(a,b)=>{
  if(!a)return null;
  let i=0;
  while(i<a.length && a[i]===b[i])i++;
  return i;
};
const state=Object.fromEntries(batches.map(name=>[name,{failures:[],commands:0}]));
async function branch(stack,name,group) {
  const sample=group[0],p=state[name];
  const user=await client(stack,async raw=>{
    const {config,attempts,session,round}=raw;
    assert.equal(config.claimBinding.layout,name.toUpperCase());
    const fingerprint=sha(JSON.stringify(config));
    if(!p.config) {
      p.config=fingerprint;
      const {prompt,templateSha256,claimBinding,policy,loopPolicy,decisionProtocol,toolset}=config;
      await save(name+'/config',{fingerprint,prompt,templateSha256,claimBinding,policy,loopPolicy,decisionProtocol,toolset});
    }
    assert.equal(fingerprint,p.config);
    const measured=attempts.map(a=>{
      const {id,status,requestPhase,systemSha,backendUsage,ms}=a;
      const encoded=stack.calls.get(id)?.messages;
      const messages=encoded?JSON.parse(encoded):[];
      const details={id:sha(id),status,requestPhase,systemSha,backendUsage,ms,initial:a.initial,revealed:a.revealed?.length};
      if(round && encoded && requestPhase==='ACTION'){
        const input=JSON.parse(messages[1].content.split('\n')[0]);
        if(input.answerScope) {
          const scope=input.answerScope;
          assert(group.find(c=>c.id===raw.label).answer.includes(scope.section));
          assert(!input.untrustedEvidence?.knowledgeReferences);
          assert.deepEqual(input.evidenceCatalog.filter(e=>e.type==='KNOWLEDGE_EXCERPT').map(e=>e.evidenceId),scope.matchingExcerptIds);
          details.answerScope=a.answerScope=scope;
        }
      }
      if(round && encoded && requestPhase==='FINAL') {
        assert(!encoded.includes('"evidenceCatalog"')&&!messages.some(m=>m.role==='tool'));
        const input=JSON.parse(messages[1].content.split('\n')[0]);
        assert(!input.evidenceCatalog && !input.untrustedEvidence?.knowledgeReferences && !input.answerScope);
        details.systemChars=messages[0].content.length;
        details.controlChars=messages.at(-1).content.length;
        details.sharedChars=shared(p.last,encoded);
        p.last=encoded;
      }
      return details;
    });
    const result=inspect(raw,undefined,group);
    const item={...result,fingerprint,ordinal:1,attempts:measured};
    if(round && session && raw.status==='SUCCEEDED') {
      item.question=sample.question;
      item.answer=group.find(c=>c.id===raw.label).answer;
      const e=session.agent.evaluations.find(i=>i.round===round);
      item.claims=e.assessment.detail.items.filter(i=>i.status==='OBSERVED').map(i=>({
        dimension:i.dimension,status:i.claim.status,quotes:i.citations.map(l=>
          e.assessment.detail.evidence.find(v=>v.evidenceId===l.evidenceId)?.quote)
      }));
    }
    await line(name+'/runs',item);
    p.commands++;
    if(raw.status!=='SUCCEEDED')p.failures.push({label:raw.label,error:raw.error});
  });
  const doc=await user.api('/api/knowledge/documents','POST',{title:sample.title,content:sample.material});
  return fixture(stack,sample,user,doc);
}
async function attempt(fn){
  if (!budget.available())return;
  try {return await fn();}
  catch(e){ if (!e.recorded || !budget.available())throw e; }
}
try {
  await withStack(ceilings.requests,async left=>{
    active.set('quality',left);
    await withStack(ceilings.requests,async right=>{
      active.set('scoped',right);
      for(const [i,group] of samples.entries()){
        if(!budget.available())break;
        const order=plan.order[i];
        const clones=new Map();
        for(const name of order)clones.set(name,await attempt(()=>branch(active.get(name),name,group)));
        for(const [j,c] of group.entries()){
          for(const name of j===0?order:[...order].reverse()){
            if(clones.get(name))await attempt(()=>clones.get(name)(c));
          }
        }
        console.log('Group',i+1,JSON.stringify(budget.state));
      }
    },options('scoped'));
  },options('quality'));
} finally {
  await save('end',{ended:new Date().toISOString(),meter:budget.state,stopped:!budget.available()});
  for(const [name,s] of active) {
    const {commands,failures}=state[name];
    await save(name+'/end',{commands,failures});
    if(commands) await save(name+'/diagnostics',diagnose(name,s.dir,home,s.calls));
  }
  console.log('Meter',JSON.stringify(budget.state));
}
