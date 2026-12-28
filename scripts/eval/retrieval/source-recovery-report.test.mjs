import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readBaseline } from './source-check-baseline.mjs';
import { totals } from './source-check-report.mjs';
import { changes, summarize, traceQuotes } from './source-recovery-report.mjs';

test('recovery snapshot restores all previous public source filters and the hybrid ranker', () => {
  const prior=JSON.parse(readFileSync(new URL('../../../docs/evidence/source-check.json',import.meta.url),'utf8'));
  const files=readBaseline(true);
  assert.equal(files.length,9);
  assert(files.some(f=>f.file==='HybridKnowledgeSearch.java'));
  for(const f of files.filter(f=>f.file.startsWith('Public'))) assert.equal(f.sha,prior.after.hashes[f.file]);
});

test('independent source-only controls do not create fake quotes or score tool failures as abstentions', () => {
  const row={ms:2,error:null,route:'hybrid',candidates:5,eligible:2,returned:2,
    responseDigest:'0'.repeat(64),gold:[]};
  const rows=[
    {...row,id:'q1',gold:[{firstBlock:2,rank:1,delivered:true,quotes:0,verbatim:0}]},
    {...row,id:'q2'}, {...row,id:'q3',returned:0,error:'TOOL_MCP_FAILED'},
  ];
  const r=totals({phase:'independent-hybrid',rows,slots:4,peakWaitersAfterWave:0});
  assert.deepEqual([r.positive,r.full,r.negatives,r.falseReturns,r.quotes,r.failures],[1,1,1,1,0,1]);
  assert.throws(()=>totals({phase:'hybrid',rows}));
});

test('a source may be delivered even though the candidate text lacks a required statement', () => {
  const labels = Array.from({length:175},(_,i)=>({doc:'d'+i,text:'fact'+i}));
  const hits=labels.slice(1).map(g=>({doc:g.doc,content:g.text}));
  const q={id:'q',gold:labels,hybrid:hits,bm25f:hits};
  const groups=['hybrid','bm25f'].map(phase=>({phase,rows:[{id:'q',route:phase,
    gold:labels.map((g,i)=>({rank:i===1?0:i===2?4:1,delivered:i!==1&&i!==2}))}]}));
  const traces=traceQuotes({cases:[q]},groups,{hybrid:['q#5'],bm25f:['q#5']});
  assert.deepEqual(traces.hybrid.outside,['q#1']);
  assert.deepEqual(traces.hybrid.filtered,['q#2']);
  assert.deepEqual(traces.hybrid.belowTop3,['q#3']);
  assert.deepEqual(traces.hybrid.visible,['q#5']);
  assert.equal(traces.hybrid.excerpt.length,171);
});

test('a replacement block need not displace a source and fallbacks are counted separately', () => {
  const makePool=hybrid=>({cases:['a','b'].map(id=>({id,hybrid}))});
  const before=makePool([{chunk:1,doc:1},{chunk:2,doc:1}]);
  const after=makePool([{chunk:1,doc:1},{chunk:3,doc:2}]);
  const groups=[{phase:'hybrid',rows:[{id:'a',route:'hybrid'},{id:'b',route:'bm25f'}]}];
  assert.deepEqual(changes(before,after,groups),[
    {id:'a',newBlocks:1,lostBlocks:1,newSources:1,lostSources:0}]);
});

test('the saved MCP results preserve old quotations, independent controls and real fallback records', () => {
  const data=JSON.parse(readFileSync(new URL('../../../docs/evidence/source-recovery.json',import.meta.url),'utf8'));
  const reports=summarize(data);
  for (const mode of ['hybrid','bm25f']) {
    const group=reports[mode], x=group.after, held=reports['independent-'+mode].after;
    assert.deepEqual(group.lost,[]);
    assert.deepEqual(group.lostQuotes,[]);
    assert.deepEqual(group.previousLoss,group.recovered);
    assert.deepEqual([x.n,x.delivered,x.verbatim,x.falseReturns,x.failures,x.segments.secondOnly.length],
      mode==='hybrid'?[151,156,110,0,0,6]:[151,148,96,0,0,0]);
    assert.deepEqual([held.positive,held.delivered,held.negatives,held.falseReturns,held.failures],
      [12,12,24,mode==='hybrid'?15:14,0]);
  }
  const repeated=reports['independent-hybrid'].before.repeat;
  assert.deepEqual([repeated.n,repeated.lexical,repeated.changedAbstention],[5,0,[]]);
  assert.deepEqual([reports.lock.after.lexical,reports.recovery.after.lexical],[16,0]);
  const mutate=fn=>{const clone=structuredClone(data);fn(clone);assert.throws(()=>summarize(clone));};
  mutate(d=>d.targets.reverse());
  mutate(d=>d.holdoutSha='0'.repeat(64));
  mutate(d=>d.before.groups.find(g=>g.phase==='independent-hybrid').rows.reverse());
  mutate(d=>d.before.repeat.groups.pop());
});
