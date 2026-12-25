import assert from 'node:assert/strict';
import test from 'node:test';
import { ceilings, meter } from './scope-budget.mjs';

function submit(m,hit,miss,out) {
  m.admit();
  const id=String(m.state.requests);
  m.record({kind:'RESERVED',attemptId:id});
  m.record({kind:'REPORTED',attemptId:id,prompt_tokens:hit+miss,prompt_cache_hit_tokens:hit,
    prompt_cache_miss_tokens:miss,completion_tokens:out,total_tokens:hit+miss+out});
}

test('all arms share a serial gate and independent cutoffs including uncached input',()=>{
  for (const values of [[ceilings.tokens,0,0],[0,ceilings.miss,1],[1,0,ceilings.output]]) {
    const m=meter();
    submit(m,...values);
    assert.throws(()=>m.admit());
  }
  const m=meter();
  for(let n=0;n<ceilings.requests;n++) submit(m,1,1,1);
  assert.throws(()=>m.admit());
});

test('unreported or inconsistent usage cannot start another billable request',()=>{
  for (const kind of ['UNKNOWN','REPORTED']) {
    const m=meter();
    m.admit();
    assert.throws(()=>m.admit());
    m.record({kind:'RESERVED',attemptId:'a'});
    assert.throws(()=>m.record({kind,attemptId:'other'}));
    m.record({kind,attemptId:'a',prompt_tokens:2,completion_tokens:1,total_tokens:3,
      prompt_cache_hit_tokens:2,prompt_cache_miss_tokens:1});
    assert.equal(m.state.unknown,1);
    assert.throws(()=>m.admit());
  }
});
