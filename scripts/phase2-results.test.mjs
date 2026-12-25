import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect, summarize, tools } from './phase2-results.mjs';
import { cases } from './phase2-cases.mjs';

test('the 30 comparisons change the answer, never the question or source, within a family', () => {
  const families = new Set(cases.map(c => c.family));
  assert.equal(families.size, 5);
  for (const f of families) {
    const group = cases.filter(c => c.family === f);
    for (const key of ['material','resume','question']) assert.equal(new Set(group.map(c => c[key])).size, 1);
    assert.equal(new Set(group.map(c => c.kind)).size, 6);
    assert.equal(new Set(group.map(c => c.answer)).size, 6);
    assert(group.find(c => c.kind === 'unanswered').followupAnswer);
  }
});

test('receipt attribution needs a matching tool call or the reserved prefetch flag', () => {
  const result = JSON.stringify({status:'FOUND'});
  const row = {attempts:[{toolsRequested:[{id:'active',name:'search_knowledge'}]},
    {received:['active'], revealed:['second']}], fixedReserved:true,
    receipts:['active','fixed-search-1','other'].map(id=>({id,name:'search_knowledge',result,execution:'EXECUTED'}))};
  assert.deepEqual(tools(row).map(t=>t.actor), ['model','prefetch','unmatched']);
  assert.equal(tools(row)[0].hiddenVisible, true);
  const sample = {need:'required', tools:tools(row), calls:2, tokens:30, ms:500};
  assert.equal(summarize([sample]).fetched, 1);
  sample.tools[0].tool = 'other_tool';
  assert.equal(summarize([sample]).fetched, 0);
  row.fixedReserved = false;
  assert.equal(tools(row)[1].actor, 'unmatched');
  row.attempts[1].received = [];
  assert.equal(tools(row)[0].hiddenVisible, false);
});

test('a rejected turn costs tokens but cannot acquire a score from a previous turn', () => {
  const failed = inspect({label:'payment-wrong', round:1, status:'FAILED', ms:500, elapsed:500,
    receipts:[], attempts:[{initial:true, revealed:[], input:10, output:5, tokens:15}]});
  assert.equal(failed.evaluation, undefined);
  const totals = summarize([failed, { ...failed, status:'SUCCEEDED', relationMatch:true,
    evaluation:{issues:[]}, review:{single:true,aligned:true,grounded:true} }]);
  assert.equal(totals.n, 2);
  assert.equal(totals.committed, 1);
  assert.equal(totals.allPass, 1);
  assert.equal(totals.tokens, 30);
  assert.equal(totals.fetched, 0);
});
