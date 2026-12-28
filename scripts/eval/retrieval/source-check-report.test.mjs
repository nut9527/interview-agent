import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compare, locateQuotes, totals } from './source-check-report.mjs';

test('require the exact quote in one block of the annotated source', () => {
  const hits=[{doc:'a',content:'alpha'},{doc:'a',content:'beta'},{doc:'b',content:'alphabeta'}];
  const q={id:'t',gold:[{doc:'a',text:'alphabeta'},{doc:'a',text:'alpha'},{doc:'b',text:'beta'}],
    hybrid:hits,bm25f:hits};
  const groups=['hybrid','bm25f'].map(phase=>({phase,rows:[{id:'t',route:phase,
    gold:[{firstBlock:1,delivered:false},{firstBlock:3,delivered:true}]}]}));
  const result=locateQuotes({cases:[q]},groups);
  assert.deepEqual(result.hybrid,{pooled:['t#2','t#3'],sourceDelivered:['t#3']});
});

test('separate admission, top three and delivery failures; never score a timeout as abstention', () => {
  const row = {ms:50,route:'hybrid',candidates:7,eligible:5,returned:3,error:null,responseDigest:'0'.repeat(64)};
  const timeout = {error:'TOOL_MCP_FAILED',returned:0,ms:2510};
  const gold = (firstBlock,rank) => ({firstBlock,rank,delivered:false,quotes:1,verbatim:0});
  const rows = [
    {...row,id:'outside',gold:[gold(0,0)]},
    {...row,id:'rejected',gold:[gold(1,0)]},
    {...row,id:'too-low',gold:[gold(2,4)]},
    {...row,id:'late',...timeout,gold:[gold(3,1)]},
    {...row,id:'negative',gold:[]},
    {...row,id:'negative-late',...timeout,gold:[]},
  ];
  const r = totals({rows,slots:4,peakWaitersAfterWave:0});
  assert.deepEqual([r.gold,r.at30,r.admitted,r.top3,r.delivered],[4,3,2,1,0]);
  assert.deepEqual([r.failures,r.falseReturns,r.negatives,r.p95],[2,1,1,2510]);
  assert.throws(()=>totals({rows:[{...rows[0],content:'unexpected'}]}));
});

test('archive has identical questions, validated pool positions and both versions of each route', () => {
  const data=JSON.parse(readFileSync(new URL('../../../docs/evidence/source-check.json',import.meta.url),'utf8'));
  const r=compare(data);
  for (const phase of ['hybrid','bm25f']) {
    for (const version of ['before','after']) {
      const s=r[phase][version];
      assert.deepEqual([s.n,s.gold,s.quotes,s.positive,s.negatives,s.dual],[151,156,175,140,11,16]);
      assert.equal(s.top3,s.delivered);
    }
  }
  assert.deepEqual([r.hybrid.before.at30,r.hybrid.before.admitted,r.hybrid.before.delivered],[155,155,119]);
  assert.deepEqual([r.bm25f.before.at30,r.bm25f.before.admitted,r.bm25f.before.delivered],[153,153,120]);
  for (const phase of ['hybrid','bm25f']) {
    assert.deepEqual(r[phase].lost,[]);
    assert.deepEqual(r[phase].changedRoute,[]);
    assert.deepEqual(r[phase].after.outsidePool,[]);
    assert.deepEqual([r[phase].after.delivered,r[phase].after.full,r[phase].after.falseReturns],[144,128,0]);
  }
  assert.deepEqual([r.hybrid.after.pooled,r.hybrid.after.inDeliveredSource,r.hybrid.after.verbatim],[149,138,90]);
  assert.deepEqual([r.bm25f.after.pooled,r.bm25f.after.inDeliveredSource,r.bm25f.after.verbatim],[150,143,91]);
  assert.deepEqual([r.hybrid.lostQuotes.length,r.bm25f.lostQuotes.length],[7,1]);
  assert.deepEqual([r.lock.after.lexical,r.recovery.after.lexical,r.lock.after.peakWaitersAfterWave],[16,0,0]);
  data.before.groups.find(g=>g.phase==='hybrid').rows.reverse();
  assert.throws(()=>compare(data),/Question set changed/);
});
