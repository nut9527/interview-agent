// Offline archive checks. Run scripts/claim-study/report.mjs --check for the full Java replay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { families, sha } from './claim-study/cases.mjs';
import { summarize, compare } from './claim-study/report.mjs';
import { dir, load } from './claim-study/bridge.mjs';

const topics=families();
const {claims,summary,generated}=load('results');
const bodies=readFileSync(dir+'calls.jsonl','utf8').replaceAll('\r\n','\n');
const events=bodies.trim().split('\n').map(JSON.parse);
const starts=events.filter(e=>e.kind==='reserved');
const actual=new Map(events.filter(e=>e.kind==='reported').map(e=>[e.id,e]));

test('27 frozen inputs and labels keep entire scenarios in one split',()=>{
  const digest=sha(JSON.stringify(topics));
  for(const cfg of ['design','v1','v2']) assert.equal(load(cfg).topicsSha256,digest);
  assert.equal(summary.topicsSha256,digest);
  assert.equal(load('v1').responsesSha256,load('v2').responsesSha256);
  assert.equal(topics.length,27);
  assert.equal(new Set(topics.map(t=>t.topic)).size,27);
  assert.equal(claims.length,162);
  assert.equal(new Set(claims.map(t=>t.key)).size,162);
  for(const t of topics) {
    assert.deepEqual(t.claims.map(c=>c.truth).sort(),
      ['CONTRADICTED','CONTRADICTED','INSUFFICIENT','INSUFFICIENT','SUPPORTED','SUPPORTED']);
    for (const c of t.claims) {
      const found=claims.find(x=>x.key===c.key);
      assert.equal(found.family,t.id);
      assert.equal(found.split,t.split);
      assert.equal(found.truth,c.truth);
    }
  }
});

test('all 402 calls have receipts, balanced usage and no unconfirmed costs',()=>{
  assert.equal(sha(bodies),summary.ledgerSha256);
  assert.equal(starts.length,402);
  assert.equal(actual.size,402);
  assert.equal(events.length,804);
  assert.equal(new Set(starts.map(r=>r.id)).size,402);
  assert(starts.filter(s=>s.batch==='dev-v1').every(r=>actual.get(r.id).at<load('v2').at));
  assert(starts.filter(s=>s.batch.startsWith('test-')).every(r=>r.at>load('v2').at));
  for (const s of starts) {
    const r=actual.get(s.id);
    assert.equal(r.providerModel,load('design').model);
    assert.equal(r.tokens,r.input+r.output);
    assert.equal(r.finish,'stop');
    assert.equal(r.http,200);
    assert(r.at>=s.at && r.tokens<=s.reserve);
    assert.equal(r.batch,s.batch);
  }
  for (const k of ['input','output','tokens']) assert.equal(summary.total[k],
    [...actual.values()].reduce((n,r)=>n+r[k],0));
  assert(summary.total.tokens<=load('design').limit.tokens);
});

test('primary comparison matches actual decisions and excludes repeats and rendering',()=>{
  for(const x of claims) for (const v of ['v1','v2']) {
    const list=[x[v],...x[v+'Repeats']??[]];
    assert.equal(list.length,x.family==='f09'?3:1);
    for (const [n,status] of list.entries()) {
      const v0=JSON.parse(actual.get(x.key+'-'+v+'-'+(n+1)).content);
      assert.equal(v0.status,status);
      if(status!=='INSUFFICIENT') assert(v0.citations.length);
      const t=topics.find(t=>t.id===x.family);
      for(const c of v0.citations){
        const text={E1:t.answer,E2:t.rule}[c.sourceId];
        assert(text.includes(c.quote) && text.indexOf(c.quote)===text.lastIndexOf(c.quote));
      }
    }
  }
  for (const split of ['dev','heldout']) {
    const rows=claims.filter(c=>c.split===split);
    assert.equal(rows.length,load('design')[split]);
    const {v1,v2,...effects}=summary.paired[split];
    assert.deepEqual(compare(rows),effects);
    for (const v of ['v1','v2']) assert.deepEqual(
      {...summary.paired[split][v],...summarize(rows,v)},summary.paired[split][v]);
  }
});

test('free wording and bound handoff share exactly the selected claims',()=>{
  const options=[];
  for(const t of topics){
    const ids=JSON.parse(actual.get(t.id+'-select').content).selected;
    const items=JSON.parse(actual.get(t.id+'-render').content).items;
    assert.deepEqual(items.map(i=>i.id).sort(),ids.slice().sort());
    for (const id of ids) {
      const claim=t.claims[Number(id.slice(1))-1];
      options.push({family:t.id,id,key:claim.key,
        rawExact:items.find(y=>y.id===id).text===claim.claim,boundExact:true});
    }
  }
  assert.deepEqual(options,generated);
  assert.equal(generated.length,summary.handoff.picked);
  assert.equal(generated.filter(x=>x.rawExact).length,summary.handoff.freeExact);
  assert.equal(generated.filter(x=>x.boundExact).length,summary.handoff.boundExact);
  assert.equal(generated.filter(x=>claims.find(c=>c.key===x.key).v2==='SUPPORTED').length,summary.handoff.agreed);
});

test('invalid verdicts count as misses and never as detected errors or false alarms',()=>{
  const result=summarize([{truth:'SUPPORTED',v:'INVALID'},{truth:'CONTRADICTED',v:'INVALID'}],'v');
  assert.deepEqual([result.n,result.hits,result.invalid,result.flagged,result.falseAlerts],[2,0,2,0,0]);
});
