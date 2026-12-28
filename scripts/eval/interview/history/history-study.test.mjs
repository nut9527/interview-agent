import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { study } from './history-study.mjs';
import { cases as original } from '../../../behavior-cases.mjs';
import { cases as prior } from '../../../quality-holdout.mjs';
import { cases as transfer } from '../../../cache-transfer.mjs';
import { cases as radio } from '../../../scope-fresh.mjs';
import { guards as previous } from '../../../offline-branch-guard.mjs';
import { guards } from './history-guard.mjs';
import { guards as unseen } from './history-transfer.mjs';
import { conditions } from './history-conditions.mjs';

const {modelCalls,branches:b,sizes,sourceHashes} = study('--archive');

test('archive preserves the original Java fingerprints while live checks bind the updated source',()=>{
  const home = new URL('../../../../docs/evidence/history-study/',import.meta.url);
  const baseline = JSON.parse(readFileSync(new URL('source-baseline.json',home),'utf8'));
  assert.deepEqual(sourceHashes,JSON.parse(readFileSync(new URL('summary.json',home),'utf8')).sourceHashes);
  const expected = {...sourceHashes,...baseline.currentSourceChanges};
  for (const [name,digest] of Object.entries(expected)) {
    const path = new URL('../../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/'+name+'.java',import.meta.url);
    const source = readFileSync(path,'utf8').replaceAll('\r\n','\n');
    assert.equal(createHash('sha256').update(source).digest('hex'),digest,name);
  }
});

test('all 14 missing rows have two answer-only controls and original eligibility is preserved',()=>{
  assert.equal(modelCalls,0);
  assert.equal(b.probes,1288);
  const {before,after} = b.history;
  const pairs = Map.groupBy(conditions,c=>c.source);
  assert.equal(pairs.size,14);
  for (const id of before.unknown) {
    const list = pairs.get(id);
    assert.equal(list.length,2);
    const src = original.find(s=>s.id===id);
    for (const c of list) {
      assert.equal(c.question,src.question);
      assert.equal(c.material,src.material);
      assert.notEqual(c.answer,src.answer);
    }
    assert.equal(list[0].expected,src.rulePart);
    assert.notEqual(list[1].expected,src.rulePart);
  }
  assert.deepEqual([before.correct,after.correct,after.labeled,after.gained.length],[106,115,120,9]);
  assert.deepEqual([after.correctAccepted,after.wrongRejected,after.sufficientHidden],[120,115,0]);
  assert.equal(after.requiredHidden,after.required);
  assert.equal(after.restored,after.hidden);
  assert.deepEqual([b.byGroup.conditions.after.correct,b.byGroup.conditions.after.noRule],[18,10]);
  for (const [key,{after}] of Object.entries(b.byGroup)) {
    assert.deepEqual([...after.wrong,...after.falseSelections],[]);
    if (key!=='unseen') assert.deepEqual(after.lost,[]);
  }
});

test('first-pass failures are retained and a separate transfer set reports both gain and loss',()=>{
  assert.deepEqual([b.guardFirst.after.correct,b.guardFirst.after.falseSelections.length],[10,6]);
  assert.equal(b.byGroup.guard.after.correct,16);
  assert.equal(b.byGroup.unseen.before.falseSelections.length,2);
  assert.deepEqual(b.byGroup.unseen.after.lost,['history-transfer-2-4']);
  assert.deepEqual(b.byGroup.unseen.after.gained,['history-transfer-2-2']);
  for (const f of ['question','answer','material']) {
    const other = new Set([...original,...prior,...transfer,...radio,...previous,...guards,...conditions].map(r=>r[f]));
    assert(unseen.every(r=>!other.has(r[f])));
  }
  const groups = Map.groupBy(unseen,r=>r.material);
  assert.equal(groups.size,6);
  for (const list of groups.values()) assert.deepEqual(list.map(c=>c.expected).sort(),[0,0,1,2]);
});

test('two six-round histories retain all three records and only shorten exact duplicates',()=>{
  for (const [scenario,{before,after}] of Object.entries(sizes)) {
    for (const key of ['digest','planningHistory','routingDecisions']) {
      assert.equal(after.history[key].entries,scenario==='combined'?30:15);
      assert.equal(before.history[key].entries,after.history[key].entries);
    }
    assert.equal(after.history.digest.utf8===before.history.digest.utf8,scenario==='detailed');
    for (const unit of ['utf8','utf16']) {
      assert(before[unit].final>after[unit].final);
      assert(before[unit].afterPrefixFromSecond>after[unit].afterPrefixFromSecond);
      assert.equal(before[unit].repairDelta,after[unit].repairDelta);
    }
  }
});
