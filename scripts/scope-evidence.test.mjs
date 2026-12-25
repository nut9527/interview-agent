import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { inspect } from './phase2-results.mjs';
import { cases } from './quality-holdout.mjs';

const home=new URL('../docs/evidence/scope-study/',import.meta.url);
const json=file=>JSON.parse(readFileSync(new URL(file+'.json',home),'utf8'));
const {versions,pairedFinal,usage}=json('summary');

test('the original fixture still has its first passage when the scoped view hides that passage',()=>{
  const sample=cases.find(c=>c.id==='grader-pick-wrong');
  const view={section:'订正练习',matchingExcerptIds:[]};
  const row={label:sample.id,status:'FAILED',round:1,receipts:[],config:{claimBinding:{layout:'SCOPED'}},
    attempts:[{initial:false,revealed:[],answerScope:view}],
    session:{agent:{training:{knowledge:[{excerpts:[{content:sample.initialMarker}]}]}}}};
  assert.equal(inspect(row,undefined,cases).status,'FAILED');
  for(const edit of [
    r=>r.config.claimBinding.layout='QUALITY',
    r=>r.attempts[0].answerScope.matchingExcerptIds.push('E3'),
    r=>r.attempts[0].answerScope.section='其他业务',
    r=>r.attempts[0].revealed.push('second'),
    r=>r.session.agent.training.knowledge[0].excerpts[0].content='other'
  ]) {
    const copy=structuredClone(row);
    edit(copy);
    assert.throws(()=>inspect(copy,undefined,cases),/Initial context mismatch/);
  }
});

test('both arms use the same questions, projection cannot substitute for delivered evidence',()=>{
  const c=versions.scoped.details.filter(x=>x.need==='required');
  assert.equal(c.length,3);
  for(const r of c){
    assert(!r.initial && r.scope && r.searched && r.fetched);
    assert.equal(r.observed,'DISPUTED');
    assert(!r.issues.length);
  }
  assert.equal(pairedFinal.labels.length,5);
  for(const v of Object.values(versions)){
    assert.deepEqual(v.details.filter(r=>r.final).map(r=>r.label),pairedFinal.labels);
    assert.equal(v.summary.planned,6);
    assert.equal(v.summary.unnecessary,0);
  }
});

test('the last paid ACTION stays in totals and a locally stopped FINAL is not billed',()=>{
  const {quality,scoped}=versions;
  const [pending]=scoped.blocked;
  const last=scoped.details.at(-1);
  assert.equal(last.label,pending.label);
  assert.deepEqual(quality.notStarted,[last.label]);
  assert.equal(pending.phase,'FINAL');
  assert(!last.final&&!last.ok);
  assert.equal(usage.total,quality.usage.total+scoped.usage.total);
  assert.equal(usage.calls,40);
  assert.equal(usage.total-last.total,135742);
  assert.equal(usage.total,139147);
  assert(json('end').stopped);
});

test('offline scope audit reports ambiguous cases separately from known matches',()=>{
  const {all,priorWrongRequired}=json('offline').groups;
  assert.equal(all.n,180);
  assert.equal(all.sufficientFirstHidden.count,0);
  assert.equal(all.correctlyIdentified.count,all.refreshedWrongQuoteRejected.count);
  assert.equal(all.refreshedCorrectQuoteAccepted.count,120);
  assert.equal(priorWrongRequired.secondRestored.count,5);
});
