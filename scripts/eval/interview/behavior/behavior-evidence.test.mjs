// 归档复核只读本地文件，无需凭据、Docker 或远程请求。
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { home, lines } from './behavior-review.mjs';
import { summarizeStudy } from './behavior-report.mjs';
import { cases } from '../../../behavior-cases.mjs';
import { candidate } from '../../../behavior-dialogues.mjs';
import { sha } from '../../../phase2-runtime.mjs';
import { readStudyFile } from '../../../study-fixtures.mjs';

const read = file => readStudyFile(join(home,file)).replaceAll('\r\n','\n');
const json = file => JSON.parse(read(file));
const batches = json('ledger.json').batches.filter(b=>b.kind === 'interview');
const runs = name => lines(join(home,name,'runs.jsonl'));
const formal = ['dev','heldout'].flatMap(split=>json('blind-'+split+'/plan.json').batches);
const templates = json('template-changes.json');

test('正式批次只比较登记的两版，开发与留出各有六个独立批次',()=>{
  assert.equal(new Set(formal).size,12);
  assert.equal(batches.length,15);
  for (const [version,snapshot] of Object.entries(templates)) {
    assert.equal(json(snapshot.batch+'/plan.json').artifact,snapshot.artifact);
    assert.equal(Object.keys(snapshot.constants).length,6);
    for (const split of ['dev','heldout']) {
      const samples=cases.filter(c=>c.split===split);
      const plans=json('blind-'+split+'/plan.json').batches.map(name=>json(name+'/plan.json'))
        .filter(p=>p.version===version);
      assert.deepEqual(plans.map(p=>p.mode).sort(),['dialogues','pairs','repeat']);
      for (const p of plans) {
        assert.equal(p.fixture,sha(JSON.stringify(samples)));
        assert.deepEqual(p.selected,[...new Set(samples.map(c=>c.family))]);
        for (const config of lines(join(home,p.batch,'config.jsonl'))) {
          assert.deepEqual(config.claimBinding,snapshot.claimBinding);
        }
        if (split==='heldout') assert.equal(p.artifact,snapshot.artifact);
      }
    }
  }
  assert.notEqual(templates.base.claimBinding.templateSha256,templates.tuned.claimBinding.templateSha256);
});

test('首答、重复、第二次未知与自由多轮均可按登记输入查回',()=>{
  const inputs=new Map(cases.map(c=>[c.id,c]));
  for (const batch of formal) {
    for (const r of runs(batch)) {
      if (r.group==='first') {
        assert.equal(r.route,'TOOL');
        assert.equal(r.attempts[0].initial,true);
        assert.equal(r.attempts[0].revealed,0);
      }
      if (!r.round || r.status!=='SUCCEEDED') continue;
      if (r.mode==='dialogues') {
        assert.equal(candidate(r.family)(r.question,r.round),r.answer);
      } else if (r.group==='second') {
        assert.equal(inputs.get(r.label.replace(/-second$/,'')).followupAnswer,r.answer);
      } else {
        assert.equal(inputs.get(r.label).question,r.question);
        assert.equal(inputs.get(r.label).answer,r.answer);
      }
    }
  }
});

test('每次拒绝事件都能关联到原始批次、题目、采样序号和模型尝试',()=>{
  for (const {name} of batches) {
    const diagnostics=json(name+'/diagnostics.json');
    assert.equal(diagnostics.batch,name);
    const commands=runs(name);
    for (const e of diagnostics.events) {
      const run=commands.find(r=>r.label===e.label && r.ordinal===e.ordinal &&
        r.attempts[e.attempt-1]?.id===e.attemptId);
      assert.ok(run,name+' '+e.label);
    }
  }
});

test('混排盲评与缺项补判可离线复算，人工意见独立保留',()=>{
  const {summary,results}=summarizeStudy();
  assert.deepEqual(summary,json('summary.json'));
  assert.equal(results,read('ratings.jsonl'));
  assert.equal(results.trim().split('\n').map(JSON.parse).filter(r=>r.review).length,518);
  assert.deepEqual(summary.human.map(r=>[r.human,r.ai]),[[true,true],[true,false],[true,true]]);
  const paired=summary.heldout.paired.allPass;
  assert.deepEqual([paired.both,paired.baseOnly,paired.tunedOnly,paired.neither],[44,2,9,5]);
  assert.deepEqual(Object.values(summary.all.versions).map(s=>s.repeat.allPassHistogram[3]),[15,12]);
});
