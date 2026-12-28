import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readBaseline, pinnedVersion } from './source-check-baseline.mjs';
import { evidence, movements, summarize } from './source-support-report.mjs';

test('each historical runner loads both sides from pinned inputs',()=>{
  const prior=JSON.parse(readFileSync(new URL('../../../docs/evidence/source-recovery.json',import.meta.url),'utf8'));
  const session={recovery:true};
  for(const v of ['before','after']) {
    const files=readBaseline(pinnedVersion(session,v));
    assert.equal(files.length,v==='before'?9:10);
    for(const f of files) assert.equal(prior[v].hashes[f.file],f.sha);
  }
  assert.equal(pinnedVersion({support:true},'before'),pinnedVersion(session,'after'));
  assert.equal(pinnedVersion({support:true},'after'),pinnedVersion({precision:true},'before'));
  assert.equal(pinnedVersion({precision:true},'after'),null);
  assert.deepEqual(['before','after'].map(v=>pinnedVersion({},v)),[false,true]);
});

test('only a complete quote from a delivered source counts, without changing original recall',()=>{
  const group=n=>({rows:[{id:'Q',returned:1,gold:[{quotes:3,verbatim:n,firstBlock:3,rank:1,delivered:true}]}]});
  const prev={id:'Q',supplement:0,extra:[],visible:[],second:[],split:0,longest:32,
    outsideBody:0,outsideBodyAndNote:0,restricted:null,owners:[1,1,1],initial:[2,3],maxPerSource:0,
    restrictedOffBlock:0,chars:32,pairedRank:0};
  const next={...prev,extra:[1,2],supplement:2,maxPerSource:2,visible:[1,2],split:1,second:[1],restricted:false};
  const a=evidence(group(0),[prev]), b=evidence(group(2),[next]);
  const r=movements(a,b);
  assert.deepEqual(r.previous.outside.fromSupplement,['Q#1']);
  assert.deepEqual(r.previous.excerpt.fromInitial,['Q#2']);
  assert.deepEqual(r.previous.excerpt.remaining,['Q#3']);
  assert.deepEqual(a.initial,b.initial);
  assert.throws(()=>evidence(group(2),[{...next,extra:[4]}]));
  assert.throws(()=>evidence(group(2),[{...next,visible:[1,1]}]));
  assert.throws(()=>evidence(group(2),[{...next,summary:'unexpected'}]));
  const missing=group(2);
  missing.rows[0].gold[0].delivered=false;
  assert.throws(()=>evidence(missing,[next]));
});

test('the archive separates both control sets, untriggered constraints, and missing evidence',()=>{
  const data=JSON.parse(readFileSync(new URL('../../../docs/evidence/source-support.json',import.meta.url),'utf8'));
  const r=summarize(data);
  for(const mode of ['hybrid','bm25f']) {
    const blind=r['blind-'+mode].after,dev=r['development-'+mode].after;
    assert.deepEqual([blind.n,blind.delivered,blind.verbatim,blind.negatives,blind.falseReturns],[48,16,13,32,20]);
    assert.deepEqual([dev.n,dev.delivered,dev.verbatim,dev.negatives,dev.falseReturns],[36,12,12,24,0]);
    assert.equal(blind.falseReturnScope.unrestricted.length,17);
    assert.deepEqual(blind.falseReturnScope.restricted,['AV2-14','AV2-41','AV2-44']);
    assert.deepEqual(blind.falseReturnScope.withoutPairedSource,['AV2-14','AV2-28','AV2-32','AV2-33']);
    assert.equal(blind.detail.pairedReturn,16);
    for(const g of [r[mode],r['development-'+mode],r['blind-'+mode]]) {
      const d=g.after.detail;
      assert.deepEqual([g.lost,g.quotations.lost,g.after.refused],[[],[],[]]);
      assert.deepEqual([d.restrictedSplit,d.restrictedBlocks,d.restrictedOffBlock,d.outsideBodyAndNote],[0,0,0,0]);
      assert(d.maxPerSource<=8 && d.maxPerQuery<=24 && d.longest<=600);
    }
    const missing=r[mode].quotations.stillMissing;
    assert.deepEqual([missing.absent.length,missing.supplement.length,missing.rank.length,missing.initial.length],
      mode==='hybrid'?[1,19,0,29]:[6,17,5,37]);
  }
  assert.deepEqual([r.lock.after.lexical,r.recovery.after.lexical,r.lock.after.peakWaitersAfterWave],[16,0,0]);
  const mutate=fn=>{const copy=structuredClone(data);fn(copy);assert.throws(()=>summarize(copy));};
  mutate(d=>d.sets[1].digest='0'.repeat(64));
  mutate(d=>d.sets[0].targets.reverse());
  mutate(d=>d.after.details['blind-hybrid'].reverse());
  mutate(d=>d.after.details.hybrid[0].visible.push(999));
});
