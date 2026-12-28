import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readBaseline } from './source-check-baseline.mjs';
import { overlap, pairedGroups, redundancy, summarize, transition } from './source-precision-report.mjs';

test('restore the previous measured public ranker, scope and supplemental source code',()=>{
  const previous=JSON.parse(readFileSync(new URL('../../../docs/evidence/source-support.json',import.meta.url),'utf8'));
  const sources=readBaseline('precision');
  assert.equal(sources.length,11);
  for(const {file,sha} of sources) assert.equal(previous.after.hashes[file],sha);
  assert(sources.some(s=>s.file==='PublicPassages.java'));
});

test('measure overlap on distinct Unicode four-grams with an inclusive threshold and short-pair count',()=>{
  const pairs=[['ＡＢcd 1234','ABcd-1234'],['abcdefgh','abcdefgX'],['春天','春天'],['甲乙丙丁','甲乙丙戊']]
    .map(([a,b],i)=>({id:'q'+i,position:1,...overlap(a,b)}));
  const details=pairs.map(p=>({id:p.id,split:1}));
  const rows=details.map(p=>({id:p.id,returned:1}));
  assert.deepEqual(redundancy(pairs,details,rows),{split:4,high:2,short:1,same:1,normalized:2});
  assert.equal(overlap('甲乙丙𠀀','丙𠀀甲乙').shorter,1);
  assert.equal(overlap('a'.repeat(8),'aaaa').shorter,1);
  assert.throws(()=>redundancy([...pairs,pairs[0]],details,rows));
  assert.throws(()=>redundancy(pairs.slice(1),details,rows));
});

test('classify all former omissions independently from lost old quotes',()=>{
  const base={filtered:[],below:[],failed:[]};
  const before={...base,outside:['a','b'],extra:['b'],visible:['d','e'],excerpt:['c']};
  const after={...base,outside:['a'],extra:['a'],visible:['b','c','d'],excerpt:['e']};
  assert.deepEqual(transition(before,after),{
    absent:{supplement:['a']},supplement:{visible:['b']},visible:{excerpt:['e']},excerpt:{visible:['c']},
  });
  assert.throws(()=>transition(before,{...after,excerpt:[]}));
});

test('a failed control request cannot make a three-question group pass',()=>{
  const cases=['a','b','c'].map(id=>({id,group:'one',expected:id==='a'?['source']:[]}));
  const rows=[{id:'a',gold:[{delivered:true,quotes:1,verbatim:0}]},
    {id:'b',gold:[],returned:0},{id:'c',gold:[],returned:0,error:'TOOL_MCP_FAILED'}];
  assert.equal(pairedGroups(cases,rows).passed,0);
  rows[2].error=null;
  assert.deepEqual(pairedGroups(cases,rows),{total:1,passed:1,complete:0,pass:['a'],withQuote:[]});
});

test('archived observations retain regressions, paired controls, and the outcome of all 49 earlier gaps',()=>{
  const data=JSON.parse(readFileSync(new URL('../../../docs/evidence/source-precision.json',import.meta.url),'utf8'));
  const r=summarize(data);
  assert.equal(data.matched,470);
  assert(data.after.hashes['PublicEvidenceRequest.java']);
  for(const m of ['hybrid','bm25f']) {
    const main=r[m],second=r['development2-'+m],blind=r['blind-'+m];
    assert.deepEqual([second.fixedNegative.length,second.brokenNegative.length],[20,0]);
    assert.deepEqual([blind.fixedNegative.length,blind.brokenNegative.length,blind.after.falseReturns],[6,0,10]);
    assert.deepEqual(blind.lost,['AV3-34#1']);
    assert.deepEqual(blind.quotations.lost,['AV3-34#1']);
    assert.deepEqual([blind.before.pairedGroups.passed,blind.after.pairedGroups.passed],[3,5]);
    assert.equal(blind.after.pairedGroups.complete,m==='hybrid'?4:3);
    assert.deepEqual([main.lost,main.quotations.lost],[[],[]]);
    assert.deepEqual([main.after.verbatim,main.after.detail.chars],m==='hybrid'?[133,166907]:[115,167341]);
    for(const g of [main,r['development-'+m],second,blind]) {
      assert.deepEqual([g.after.pairs.high,g.after.pairs.same,g.after.pairs.normalized],[0,0,0]);
      const d=g.after.detail;
      assert(d.longest<=600 && d.maxPerSource<=8 && d.maxPerQuery<=24);
      assert.deepEqual([d.restrictedSplit,d.restrictedBlocks,d.restrictedOffBlock,d.outsideBodyAndNote],[0,0,0,0]);
    }
  }
  const t=r.hybrid.transitions;
  assert.deepEqual(t.absent.visible,['lb-07#1']);
  assert.deepEqual(t.supplement.visible,['lb-11#2']);
  assert.deepEqual([t.excerpt.visible.length,t.excerpt.excerpt.length,t.supplement.supplement.length],[5,24,18]);
  assert.deepEqual([r.lock.after.lexical,r.recovery.after.lexical],[16,0]);
  const mutate=fn=>{const copy=structuredClone(data);fn(copy);assert.throws(()=>summarize(copy));};
  mutate(d=>d.sets[2].targets.reverse());
  mutate(d=>d.pairs.after.hybrid.pop());
  mutate(d=>d.before.details.hybrid[0].initial.push(999));
});
