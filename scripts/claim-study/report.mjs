import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bridge, compile, ledgerPath, load, save } from './bridge.mjs';
import { families, sha } from './cases.mjs';

const statuses = ['SUPPORTED','CONTRADICTED','INSUFFICIENT'];
const rate = (n,d)=>d?Math.round(10000*n/d)/100:null;
const count = (a,f) => a.filter(f).length;
const total = (a,k)=>a.reduce((n,x)=>n+x[k],0);
const quantile = (a,k)=>a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*k)-1];
const format = (arr)=>({
  calls:arr.length,input:total(arr,'input'),output:total(arr,'output'),tokens:total(arr,'tokens'),
  msP50:quantile(arr.map(r=>r.ms),.5),msP95:quantile(arr.map(r=>r.ms),.95),
});

export function summarize(rows,v) {
  const supported=rows.filter(r=>r.truth==='SUPPORTED');
  const disputed=rows.filter(r=>r.truth!=='SUPPORTED');
  const flagged = r=>['CONTRADICTED','INSUFFICIENT'].includes(r[v]);
  const hits=count(rows,r=>r.truth===r[v]);
  return {
    n:rows.length,hits,percent:rate(hits,rows.length), invalid:count(rows,r=>!statuses.includes(r[v])),
    negative:disputed.length, flagged:count(disputed,flagged), missed:count(disputed,r=>r[v]==='SUPPORTED'),
    supported:supported.length, falseAlerts:count(supported,flagged),
    confusion: Object.fromEntries(statuses.map(k=>[k,[...statuses,'INVALID'].map(c=>count(rows,r=>r.truth===k && r[v]===c))])),
  };
}

// Paired resampling by whole scenario, preserving the six related claims of each scenario.
export function compare(rows) {
  const wins=count(rows,r=>r.v1!==r.truth && r.v2===r.truth);
  const losses=count(rows,r=>r.v1===r.truth && r.v2!==r.truth);
  const byScenario = Object.values(Object.groupBy(rows,r=>r.family))
      .map(g=>count(g,r=>r.v2===r.truth)-count(g,r=>r.v1===r.truth));
  let seed=20261225;
  const random = ()=> ((seed = (Math.imul(1664525,seed)+1013904223) >>> 0)/2**32);
  const replicates = Array.from({length:10000},()=>{
    let diff=0;
    for (let i=0;i<byScenario.length;i++) diff+=byScenario[Math.floor(random()*byScenario.length)];
    return rate(diff,rows.length);
  });
  return {wins,losses,deltaPP:rate(wins-losses,rows.length),
    paired95:[quantile(replicates,.025),quantile(replicates,.975)]};
}
export function audit() {
  const frozen=load('design'),topics=families();
  const versions={v1:load('v1'),v2:load('v2')};
  const ledger=readFileSync(ledgerPath,'utf8').trim().split('\n').map(JSON.parse);
  const starts=ledger.filter(r=>r.kind==='reserved');
  const ends=ledger.filter(r=>r.kind==='reported');
  const each = new Map(ends.map(r=>[r.id,r]));
  assert.equal(starts.length,ends.length);
  assert.equal(each.size,ends.length);
  assert.equal(new Set(starts.map(r=>r.id)).size,ends.length);
  assert.equal(ledger.length,2*starts.length);
  assert(starts.length<=frozen.limit.calls && total(ends,'tokens')<=frozen.limit.tokens);
  const initial = bridge(topics);
  const bodies = new Map(initial.rows.map(r=>[r.key,r.body]));
  const inputSha = sha(JSON.stringify(topics));
  assert.equal(frozen.topicsSha256,inputSha);
  for (const v of Object.values(versions)) {
    assert.equal(v.responsesSha256,sha(JSON.stringify(initial.rows)));
    assert.equal(v.topicsSha256,inputSha);
  }
  assert.equal(versions.v2.system,initial.system);
  assert.equal(versions.v2.policy,initial.policy);
  if (!process.env.CLAIM_STUDY_REPLAY) assert(starts.filter(r=>r.batch==='dev-v1').every(r=>r.at<versions.v2.at));
  assert(starts.filter(r=>r.batch!=='dev-v1').every(r=>r.at>=versions.v2.at));
  const c = [];
  const joined=[];
  for (const r of starts) {
    const reply=each.get(r.id);
    assert(reply && reply.at>=r.at && reply.batch===r.batch);
    assert.equal(reply.input+reply.output,reply.tokens);
    assert(reply.tokens<=r.reserve && reply.http===200 && reply.providerModel===frozen.model);
    const t=topics.find(t=>t.id===r.family);
    const options=t.claims.map((x,i)=>({id:'C'+(i+1),text:x.claim}));
    let prefix,body;
    if (r.task==='review') {
      prefix=versions[r.version].system;
      body=bodies.get(r.key);
      assert(t.claims.some(item=>item.key===r.key));
      const item=t.claims.find(x=>x.key===r.key);
      c.push({...t,claims:[{...item,verdict:reply.content}]});
    } else if (r.task==='select') {
      prefix=frozen.selection;
      body=JSON.stringify({answer:t.answer,rule:t.rule,options});
    } else {
      assert.equal(r.task,'render');
      prefix=frozen.rendering;
      const ids=JSON.parse(each.get(t.id+'-select').content).selected;
      body=JSON.stringify(options.filter(x=>ids.includes(x.id)));
    }
    const expected={model:frozen.model,messages:[{role:'system',content:prefix},{role:'user',content:body}],
      stream:false,thinking:{type:'disabled'},response_format:{type:'json_object'},max_tokens:frozen.limit.maxOutput};
    assert.equal(sha(JSON.stringify(expected)),r.fingerprint);
    joined.push({...r,...reply});
  }
  const checks = bridge(c).rows;
  const reviews = joined.filter(r=>r.task==='review');
  const prompts = new Map();
  reviews.forEach((r,i)=>{
    const parsed = checks[i];
    assert.equal(parsed.key,r.key);
    const outcome = r.finish==='stop' && parsed.validated ? parsed.validated.status:'INVALID';
    prompts.set(r.id,outcome);
  });
  const claims = topics.flatMap(t=>t.claims.map(item=>{
    const result={family:t.id,key:item.key,split:t.split,truth:item.truth};
    for (const v of ['v1','v2']) {
      const id=item.key+'-'+v+'-';
      result[v]=prompts.get(id+'1');
      assert(result[v]);
      if (t.id===frozen.repeatFamily) {
        result[v+'Repeats']=[prompts.get(id+'2'),prompts.get(id+'3')];
        assert(result[v+'Repeats'].every(Boolean));
      }
    }
    return result;
  }));
  const paired = {};
  for (const split of ['dev','heldout']) {
    const rows=claims.filter(r=>r.split===split);
    const batches=reviews.filter(r=>r.round===1 && rows.some(x=>x.key===r.key));
    paired[split]={...compare(rows)};
    for (const v of ['v1','v2']) paired[split][v]={
      ...summarize(rows,v),...format(batches.filter(r=>r.version===v)),
    };
  }
  const repeat=claims.filter(r=>r.v1Repeats).flatMap(r=>[r,...r.v1Repeats.map((v,i)=>({...r,v1:v,v2:r.v2Repeats[i]}))]);
  const repeated = {v1:summarize(repeat,'v1'),v2:summarize(repeat,'v2')};
  const generated=[];
  const selected = new Set();
  const drafts=[];
  for (const t of topics) {
    const ids=JSON.parse(each.get(t.id+'-select').content).selected;
    assert(Array.isArray(ids) && !ids.some(k=>!/^C[1-6]$/.test(k)) && new Set(ids).size===ids.length);
    if (!ids.length) continue;
    const result=JSON.parse(each.get(t.id+'-render').content).items;
    assert.equal(result.length,ids.length);
    const items = [];
    for (const id of ids) {
      const original=t.claims[Number(id.slice(1))-1];
      const rendered=result.find(x=>x.id===id)?.text;
      assert(typeof rendered==='string' && rendered.trim());
      const {key}=original;
      selected.add(key);
      items.push({...original,rendered});
      generated.push({family:t.id,id,key,rawExact:rendered===original.claim});
    }
    drafts.push({...t,claims:items});
  }
  const binding = bridge(drafts).rows;
  for (const [j,b] of binding.entries()) {
    const row=generated[j];
    assert.equal(row.key,b.key);
    assert(b.oldGateAccepted);
    row.boundExact=JSON.parse(b.body).claim===topics.find(t=>t.id===row.family).claims.find(x=>x.key===b.key).claim;
  }
  function selectedStats(rows) {
    const picked=rows.filter(r=>selected.has(r.key));
    const approved=picked.filter(r=>r.v2==='SUPPORTED');
    return {n:rows.length,picked:picked.length,supported:count(picked,r=>r.truth==='SUPPORTED'),
      omittedSupported:count(rows,r=>r.truth==='SUPPORTED' && !selected.has(r.key)),
      agreed:approved.length,agreedSupported:count(approved,r=>r.truth==='SUPPORTED')};
  }
  const handoff={...selectedStats(claims),oldGate:binding.length,freeExact:count(generated,g=>g.rawExact),
    boundExact:count(generated,g=>g.boundExact),heldout:selectedStats(claims.filter(c=>c.split==='heldout'))};
  const batches=Object.fromEntries(Object.entries(Object.groupBy(joined,r=>r.batch)).map(([k,rs])=>[k,format(rs)]));
  const summary={topicsSha256:inputSha,ledgerSha256:sha(readFileSync(ledgerPath,'utf8').replaceAll('\r\n','\n')),paired,repeated,handoff,batches,total:format(ends)};
  return {summary,claims,generated};
}
if (process.argv[1]?.replaceAll('\\','/').endsWith('/claim-study/report.mjs')) {
  compile();
  const result=audit();
  if (process.argv[2]==='--archive') {
    assert(!process.env.CLAIM_STUDY_REPLAY);
    save('results',result);
  }
  else if (process.argv[2]==='--check') assert.deepEqual(result,load('results'));
  console.log(JSON.stringify(result.summary,null,2));
}
