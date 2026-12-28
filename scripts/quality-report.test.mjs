import assert from 'node:assert/strict';
import test from 'node:test';
import { sources } from './quality-review.mjs';
import { detail, summarizeQuality } from './quality-report.mjs';
import { judgeBehavior, auditBehavior } from './eval/interview/behavior/behavior-judge.mjs';
import { cases } from './behavior-cases.mjs';

test('blind review source lists isolate the old splits, new questions and pending cards',()=>{
  assert.deepEqual(sources('blind-new'),['base-pairs-21-30-1','tuned-pairs-21-30-1']);
  for (const [stage,range] of [['dev','1-10'],['heldout','11-20']]) {
    const batches=sources('blind-'+stage);
    assert.equal(batches.length,6);
    for (const version of ['base','tuned']) for (const mode of ['pairs','repeat','dialogues'])
      assert(batches.includes([version,mode,range,1].join('-')));
  }
  for (const stage of ['dev','heldout','new']) assert.deepEqual(sources('blind-'+stage+'-missing'),[]);
  for (const invalid of ['blind-new-missing-missing','blind-transfer','blind-dev/..','blind-heldout-pilot'])
    assert.throws(()=>sources(invalid));
});

const match={technical:'CONTRADICTED',issues:[]};
const pass={aligned:true,grounded:true,single:true,repeat:false,note:'fully grounded'};
const base={mode:'pairs',kind:'wrong',group:'first',ordinal:1,round:1,status:'SUCCEEDED',
  evaluation:match,relationMatch:true,review:pass,action:'FOLLOW_UP'};
test('failure breakdown is mutually exclusive and repeat samples are ordered without enlarging first-answer totals',()=>{
  const fail={status:'FAILED',review:undefined,evaluation:undefined};
  const issue={evaluation:{...match,issues:['EVIDENCE']}};
  const question={review:{...pass,grounded:false}};
  const list=[fail,{review:undefined},{...issue,relationMatch:false},{...issue,...question},question,{}]
    .map((extra,i)=>({...base,label:'example-'+i,...extra}));
  const repeated={...base,label:'example-5',mode:'repeat'};
  const {byKind,byLabel}=detail([...list,{...repeated,ordinal:3,...fail},{...repeated,ordinal:2,...question}]);
  assert.equal(byKind.wrong.n,6);
  assert.equal(byKind.wrong.allPass,1);
  assert.equal(byKind.wrong.issueRows,2);
  assert.deepEqual(byKind.wrong.outcomes,{failed:1,pending:1,technical:1,issues:1,question:1,passed:1});
  assert.deepEqual(byLabel['example-5'],['passed','question','failed']);
});

test('independent prelabels stay local and paired scoring excludes old families, later turns and unavailable grades',async()=>{
  const fixtures=Array.from({length:10},(_,i)=>'test-'+i).flatMap(family=>
    ['adequate','wrong','shallow','conflict','offtopic','unanswered'].map(kind=>({
      id:family+'-'+kind,family,kind,split:'heldout',question:'item '+family,answer:'response '+kind,
      expectedRelation:'CONTRADICTED',toolNeed:'required',
    })));
  const rows=['base','tuned'].flatMap(version=>fixtures.map(c=>({...base,review:undefined,
    version,batch:version+'-pairs-21-30-1',label:c.id,split:c.split,kind:c.kind,family:c.family,
    expected:c.expectedRelation,need:c.toolNeed,ms:1,tools:[],resume:'test',material:c.family,
    question:c.question,answer:c.answer,next:'what remains unknown?'})));
  const request=async body=>{
    const {cards}=JSON.parse(body.messages[1].content);
    for (const card of cards) assert.deepEqual(Object.keys(card).sort(),
      ['answer','history','id','material','next','question','resume']);
    const content=JSON.stringify({reviews:cards.map(({id})=>({id,...pass}))});
    return {choices:[{message:{content}}],usage:{prompt_tokens:3,completion_tokens:1,total_tokens:4}};
  };
  const judged=await judgeBehavior(rows,{request});
  const verified=auditBehavior(rows,{ledger:judged.ledger});
  assert.equal(verified.summary.reviewed,120);
  delete verified.rows[0].review;
  const {summary,results}=summarizeQuality(verified.rows,fixtures,{independent:true});
  assert.equal(summary.all.paired.n,60);
  assert.equal(summary.all.paired.allPass.n,59);
  assert.equal(summary.all.versions.base.first.pending,1);
  assert.equal(summary.all.versions.tuned.byKind.wrong.allPass,10);
  assert.equal(JSON.parse(results.split('\n')[0]).allPass,null);
  assert.equal(summary.all.versions.tuned.repeat.completeTriples,0);
  assert.equal(summary.all.versions.tuned.dialogues.families,0);
  const changed=structuredClone(verified.rows);
  changed[0].expected='INSUFFICIENT';
  assert.throws(()=>summarizeQuality(changed,fixtures,{independent:true}),/prelabel/);
  assert.throws(()=>summarizeQuality(verified.rows,cases.filter(c=>c.split==='heldout'),{independent:true}));
  assert.throws(()=>summarizeQuality([...verified.rows,{...rows[0],mode:'repeat'}],fixtures,{independent:true}));
});
