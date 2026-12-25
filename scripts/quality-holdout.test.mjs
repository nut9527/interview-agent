// 只核验冻结的合成输入，不访问外部模型。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { blindInput, cases as original } from './behavior-cases.mjs';
import { cases as previous } from './cache-transfer.mjs';
import { inspect } from './phase2-results.mjs';
import { cases } from './quality-holdout.mjs';

const byFamily=Map.groupBy(cases,c=>c.family);
const kinds=['adequate','shallow','wrong','conflict','offtopic','unanswered'];

test('ten held-out families are frozen and distinct from both prior experiments',()=>{
  assert.equal(cases.length,60);
  assert.equal(byFamily.size,10);
  assert.equal(new Set(cases.map(c=>c.answer)).size,60);
  assert.equal(new Set(cases.filter(c=>c.followupAnswer).map(c=>c.followupAnswer)).size,10);
  assert.equal(createHash('sha256').update(JSON.stringify(cases)).digest('hex'),
    'da651e19ba37df9fe1d07597519a2588f042af6fb4c2d18b78c31d6126c708bf');
  const prior=original.concat(previous);
  for (const key of ['family','title','resume','question','material']) {
    const existing=new Set(prior.map(c=>c[key]));
    const added=new Set(cases.map(c=>c[key]));
    assert.equal(added.size,10);
    for (const value of added) assert(!existing.has(value));
  }
  for (const [family,rows] of byFamily) {
    assert.deepEqual(rows.map(c=>c.kind),kinds);
    for (const c of rows) {
      assert.equal(c.id,family+'-'+c.kind);
      assert.equal(c.split,'heldout');
      assert.equal(Boolean(c.followupAnswer),c.kind==='unanswered');
      for (const key of ['title','resume','question','material','initialMarker','withheldMarkers'])
        assert.deepEqual(c[key],rows[0][key]);
      assert(c.answer.trim() && c.expectedGap.trim());
      assert.notEqual(c.answer,c.followupAnswer);
    }
  }
});

test('each material has two short sections with independent retrieval markers',()=>{
  for (const c of cases) {
    const parts=c.material.split('\n\n');
    assert.equal(parts.length,2);
    for (const part of parts) {
      assert.match(part,/^# [^\n]+\n[^\n]+$/);
      assert(part.length+2<1000);
    }
    const [first,second]=parts;
    assert(first.includes(c.initialMarker) && !second.includes(c.initialMarker));
    const visible=[c.resume,c.title,c.question,c.answer,c.followupAnswer,first].join('\n');
    assert.equal(new Set(c.withheldMarkers).size,2);
    for (const marker of c.withheldMarkers) {
      assert(second.includes(marker));
      assert(!visible.includes(marker));
    }
    const {resume,material,question,answer}=c;
    assert.deepEqual(blindInput(c),{resume,material,question,answer});
  }
});

test('all answer categories preserve predeclared tool and relation labels even on failed commands',()=>{
  for (const c of cases) {
    const expected=c.kind==='adequate'?'SUPPORTED':
      ['wrong','conflict'].includes(c.kind)?'CONTRADICTED':'INSUFFICIENT';
    const need=c.rulePart===2?'required':expected==='INSUFFICIENT'?'insufficient':'sufficient';
    if (['offtopic','unanswered'].includes(c.kind)) assert.equal(c.rulePart,null);
    else assert([1,2].includes(c.rulePart));
    const row={label:c.id,round:1,status:'FAILED',attempts:[{initial:true,revealed:[]}],receipts:[]};
    const result=inspect(row,undefined,cases);
    assert.equal(result.group,'first');
    assert.equal(result.expected,expected);
    assert.equal(result.need,need);
    if (c.followupAnswer) {
      const second=inspect({...row,label:c.id+'-second',round:2},undefined,cases);
      assert.equal(second.group,'second');
      assert.equal(second.expected,undefined);
    }
  }
  for (const [key,n] of Object.entries({required:18,sufficient:14,insufficient:28}))
    assert.equal(cases.filter(c=>c.toolNeed===key).length,n);
  for (const kind of ['wrong','conflict']) {
    const group=cases.filter(c=>c.kind===kind);
    assert.equal(group.filter(c=>c.rulePart===2).length,5);
    assert.equal(group.filter(c=>c.rulePart===1).length,5);
  }
});
