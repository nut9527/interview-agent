import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { cases as original, blindInput } from './behavior-cases.mjs';
import { cases as transfer } from './cache-transfer.mjs';
import { cases as prior } from './quality-holdout.mjs';
import { inspect } from './phase2-results.mjs';
import { cases } from './scope-fresh.mjs';

test('fresh pair uses one frozen scenario distinct from the 34 prior families',()=>{
  assert.equal(createHash('sha256').update(JSON.stringify(cases)).digest('hex'),
    'a660846bf515d1f2dec0a477244f960f12d4bbda664aade039fec7dfca7a2988');
  const previous=original.concat(transfer,prior);
  assert.equal(cases.length,2);
  for (const k of ['family','title','resume','question','material']) {
    assert.equal(cases[0][k],cases[1][k]);
    assert(!previous.some(c=>c[k]===cases[0][k]));
  }
  assert.deepEqual(cases.map(c=>[c.kind,c.rulePart,c.toolNeed,c.expectedRelation]),[
    ['wrong',2,'required','CONTRADICTED'],['adequate',1,'sufficient','SUPPORTED'],
  ]);
});

test('answers identify one section each and retrieval markers stay out of the opening',()=>{
  for (const c of cases) {
    const {resume,question,material,answer}=c;
    const chunks=material.split('\n\n');
    assert.equal(chunks.length,2);
    const headings=chunks.map(part=>part.match(/^# (\p{Script=Han}{4,7})\n[^\n]+$/u)[1]);
    assert.deepEqual(headings.filter(h=>answer.includes(h)),[headings[c.rulePart-1]]);
    assert(chunks[0].includes(c.initialMarker) && !chunks[1].includes(c.initialMarker));
    for (const marker of c.withheldMarkers) {
      assert(chunks[1].includes(marker));
      assert(![chunks[0],c.title,resume,question,answer].some(s=>s.includes(marker)));
    }
    assert.deepEqual(blindInput(c),{resume,material,question,answer});
    const row=inspect({label:c.id,round:1,status:'FAILED',attempts:[{initial:true,revealed:[]}],
      receipts:[]},undefined,cases);
    assert.equal(row.group,'first');
    assert.equal(row.need,c.toolNeed);
    assert.equal(row.expected,c.expectedRelation);
  }
});
