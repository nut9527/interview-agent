// 从冻结批次独立核对分组、阶段回执和评分分母。全程离线。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cases } from './behavior-cases.mjs';
import { cases as transfer } from './cache-transfer.mjs';
import { summarizeCache } from './cache-stats.mjs';
import { quality } from './cache-quality.mjs';
import { sources } from './cache-review.mjs';
import { readStudyFile } from './study-fixtures.mjs';

const home = new URL('../docs/evidence/cache-study/', import.meta.url);
const read = path => readStudyFile(new URL(path,home)).replaceAll('\r\n','\n');
const json = path => JSON.parse(read(path));
const lines = path => read(path).trim().split('\n').map(row=>JSON.parse(row));
const stats = json('cache-stats.json');
const formal = stats.batches.filter(b=>b.formal);

test('three pilots are excluded and both formal arms used the same frozen build, fixtures and reversed waves',()=>{
  const expected = ['blind-dev','blind-heldout'].flatMap(s=>sources(s));
  assert.deepEqual(formal.map(b=>b.name).sort(),expected.sort());
  assert.deepEqual(Object.keys(stats.pilots).sort(),['legacy','prefix','rules']);
  assert.equal(new Set(formal.map(b=>b.artifact)).size,1);
  assert(read('freeze.md').includes(formal[0].artifact));
  const [previous] = lines('../behavior-study/tuned-pairs-1-10-2/config.jsonl');
  const runners = new Set(), configs = new Map();
  for (const b of formal) {
    const p = json(b.name+'/plan.json');
    const other = json(b.name.replace(/^(base|tuned)-/,p.version==='base'?'tuned-':'base-')+'/plan.json');
    assert.equal(p.slots,5);
    assert.equal(p.model,'deepseek-flash');
    assert.equal(p.thinking,'disabled');
    assert.equal(p.layout,p.version==='base'?'legacy':'prefix');
    assert.equal(p.fixture,other.fixture);
    assert.deepEqual(p.selected,other.selected);
    assert.deepEqual(p.waves,[...other.waves].reverse());
    assert.deepEqual(p.waves.flat().sort(),[...p.selected].sort());
    assert.equal(new Set(p.selected).size,10);
    runners.add(p.runner);
    const bindings = lines(b.name+'/config.jsonl');
    assert.equal(bindings.length,1);
    // 实例配置包括各批次私有的运行参数，以本批指纹关联命令，跨批比较模板与策略。
    const [{fingerprint,...config}] = bindings;
    for (const row of lines(b.name+'/runs.jsonl')) assert.equal(row.fingerprint,fingerprint);
    for (const k of ['prompt','templateSha256','policy','loopPolicy','decisionProtocol','toolset'])
      assert.equal(config[k],previous[k]);
    if (p.version==='base') assert.deepEqual(config.claimBinding,previous.claimBinding);
    if (configs.has(p.version)) assert.deepEqual(config,configs.get(p.version));
    configs.set(p.version,config);
  }
  assert.equal(runners.size,1);
  assert.notEqual(configs.get('base').claimBinding.templateSha256,configs.get('tuned').claimBinding.templateSha256);
});

test('all archived provider receipts including failures are reconciled with persisted attempts and diagnostics',()=>{
  assert.deepEqual(summarizeCache(),stats);
  assert.equal(stats.total.requests,stats.total.cacheReported);
  const ids = new Set();
  for (const b of stats.batches.filter(b=>b.kind==='interview')) {
    const rows = lines(b.name+'/runs.jsonl');
    const attempts = new Map();
    for (const r of rows) for (const a of r.attempts) {
      assert(!ids.has(a.id));
      ids.add(a.id);
      attempts.set(a.id,r);
      assert(a.requestPhase);
      assert.equal(a.backendUsage.cacheStatus,'REPORTED');
    }
    assert.equal(attempts.size,b.requests);
    const diag = json(b.name+'/diagnostics.json');
    assert.equal(diag.batch,b.name);
    for (const event of diag.events) {
      const r=attempts.get(event.attemptId);
      assert.equal(r.label,event.label);
      assert.equal(r.ordinal,event.ordinal);
    }
  }
  assert.equal(ids.size,stats.interview.requests);
});

test('blind quality, complete cohorts and all-attempt miss per completion agree with the archive',()=>{
  const {summary,results} = quality();
  assert.deepEqual(summary,json('quality.json'));
  assert.equal(results,read('ratings.jsonl'));
  assert(!('human' in summary));
  for (const version of ['base','tuned']) {
    const scores=summary.all.versions[version], d=stats.formal[version].dialogues;
    assert.equal(scores.first.n,120);
    assert.equal(scores.repeat.extra.n,40);
    for (const group of [scores.first,scores.second,scores.repeat.extra,scores.dialogues.turns])
      assert.equal(group.pending,0);
    assert.equal(d.sessions,20);
    assert.equal(d.completed,scores.dialogues.completed);
    assert.equal(d.commonComplete.sessions,stats.commonFamilies.length);
    const miss=formal.filter(b=>b.version===version && b.mode==='dialogues').reduce((sum,b)=>sum+b.cacheMiss,0);
    assert.equal(d.missPerCompletion,Number((miss/d.completed).toFixed(4)));
  }
});

test('recovery freezes matched batches and keeps pilots and new questions outside the comparison',()=>{
  const s=summarizeCache(false,'--recovery');
  assert.deepEqual(s,json('../cache-recovery/cache-stats.json'));
  const recovery=s.batches.filter(b=>b.formal);
  assert.deepEqual(recovery.map(b=>b.name).sort(),formal.map(b=>b.name).sort());
  assert.equal(new Set(recovery.map(b=>b.artifact)).size,1);
  const freeze=read('../cache-recovery/freeze.md');
  assert(freeze.includes(recovery[0].artifact));
  const runners=new Set();
  for (const b of recovery) {
    const path='../cache-recovery/'+b.name+'/';
    const p=json(path+'plan.json');
    const original=json(b.name+'/plan.json');
    for (const key of ['selected','waves','slots','model','thinking','fixture','dialogues','limit','tokenGuard'])
      assert.deepEqual(p[key],original[key]);
    runners.add(p.runner);
    const [binding]=lines(path+'config.jsonl');
    const [baseline]=lines(b.name+'/config.jsonl');
    if (b.version==='base') assert.deepEqual(binding.claimBinding,baseline.claimBinding);
    else {
      assert.equal(binding.claimBinding.layout,'RECOVERY');
      assert(freeze.includes(binding.claimBinding.templateSha256));
    }
    for (const row of lines(path+'runs.jsonl')) assert.equal(row.fingerprint,binding.fingerprint);
  }
  assert.equal(runners.size,1);
  assert.equal(s.total.cacheReported,s.total.requests);
  assert.equal(s.interview.requests,[...Object.values(s.formal),s.hybrid.tuned,...Object.values(s.pilots),
    ...Object.values(s.transfer)].reduce((n,v)=>n+v.total.requests,0));
  const transferIds=new Set(transfer.map(c=>c.family));
  assert.equal(transferIds.size,4);
  assert.equal(transfer.length,24);
  assert(!cases.some(c=>transferIds.has(c.family)));
  for (const version of ['base','tuned','hybrid']) {
    const batch=version==='hybrid'?'tuned-pairs-21-24-2':version+'-pairs-21-24-1';
    const p=json('../cache-recovery/'+batch+'/plan.json');
    assert(p.transfer && !p.formal);
    assert.equal(p.artifact,version==='hybrid'?s.batches.find(b=>b.hybrid).artifact:recovery[0].artifact);
    assert.equal(p.fixture,createHash('sha256').update(JSON.stringify(transfer)).digest('hex'));
    const rows=lines('../cache-recovery/'+batch+'/runs.jsonl');
    const first=rows.filter(r=>r.group==='first');
    assert.deepEqual(first.map(r=>r.label).sort(),transfer.map(c=>c.id).sort());
    for (const r of first) {
      const c=transfer.find(sample=>sample.id===r.label);
      assert.equal(r.need,c.toolNeed);
      assert.equal(r.expected,c.expectedRelation);
    }
    const checks=s.transfer[version].recovery;
    assert.equal(checks.search.required,transfer.filter(c=>c.toolNeed==='required').length);
    assert.equal(checks.primary.sufficient,transfer.filter(c=>c.toolNeed==='sufficient').length);
    assert.equal(checks.primary.committed,first.filter(r=>r.status==='SUCCEEDED').length);
    assert.equal(checks.unknownSecond.pairs.families,4);
    assert.equal(checks.unknownSecond.pairs.attempted,first.filter(r=>r.kind==='unanswered' && r.status==='SUCCEEDED').length);
  }
});

test('recovery ratings are blind and agree with the independently attributed model and tool receipts',()=>{
  const {summary,results}=quality(undefined,{recovery:true});
  assert.deepEqual(summary,json('../cache-recovery/quality.json'));
  assert.equal(results,read('../cache-recovery/ratings.jsonl'));
  assert(!('human' in summary));
  const s=json('../cache-recovery/cache-stats.json');
  for (const version of ['base','tuned']) {
    const scores=summary.all.versions[version], section=s.formal[version], r=section.recovery;
    assert.equal(scores.first.n,120);
    assert.equal(scores.repeat.extra.n,40);
    assert.equal(scores.first.required,r.search.required);
    assert.equal(scores.first.fetched,r.search.fetched);
    assert.equal(scores.first.repairs,r.primaryFinalRepairs.requests);
    assert.equal(scores.second.actions.ADVANCE??0,r.unknownSecond.pairs.advance);
    assert.equal(scores.second.actions.FOLLOW_UP??0,r.unknownSecond.pairs.followUp);
    assert.equal(scores.second.failed,r.unknownSecond.pairs.failed);
    assert.equal(scores.dialogues.completed,section.dialogues.completed);
    assert.equal(section.backend.REPORTED,section.total.requests);
    for (const item of [scores.first,scores.second,scores.repeat.extra,scores.dialogues.turns])
      assert.equal(item.pending,0);
  }
});

test('hybrid arm reuses only the control grades, charges each request once and preserves its own cohort',()=>{
  const {summary,results}=quality(undefined,{hybrid:true});
  const s=json('../cache-recovery/cache-stats.json');
  const extra=s.batches.filter(b=>b.hybrid);
  assert.equal(extra.length,7);
  assert.equal(new Set(extra.map(b=>b.artifact)).size,1);
  assert(read('../cache-recovery/hybrid.md').includes(extra[0].artifact));
  assert.deepEqual(summary,json('../cache-recovery/hybrid-quality.json'));
  assert.equal(results,read('../cache-recovery/hybrid-ratings.jsonl'));
  assert.deepEqual(summary.all.versions.base,json('../cache-recovery/quality.json').all.versions.base);
  assert.deepEqual(s.hybrid.base.total,s.formal.base.total);
  assert.equal(s.total.requests,s.batches.reduce((n,b)=>n+b.requests,0));
  const score=summary.all.versions.tuned, r=s.hybrid.tuned.recovery;
  assert.equal(score.first.n,120);
  assert.equal(score.first.fetched,r.search.fetched);
  assert.equal(score.second.actions.ADVANCE??0,r.unknownSecond.pairs.advance);
  assert.equal(score.dialogues.completed,s.hybrid.tuned.dialogues.completed);
  for (const group of [score.first,score.second,score.repeat.extra,score.dialogues.turns]) assert.equal(group.pending,0);
  for (const c of Object.values(s.hybrid)) assert.equal(c.dialogues.commonComplete.sessions,s.hybridCommonFamilies.length);
});

test('previously lost retrievals require delivered model tool evidence on the identical primary answer',()=>{
  function firstAnswers(root,version,suffix) {
    const rows=['1-10','11-20'].flatMap(part=>{
      const path=root+version+'-pairs-'+part+'-'+suffix+'/';
      const plan=json(path+'plan.json');
      const selected=cases.filter(c=>plan.selected.includes(c.family));
      assert.equal(plan.fixture,createHash('sha256').update(JSON.stringify(selected)).digest('hex'));
      return lines(path+'runs.jsonl');
    });
    const required=rows.filter(r=>r.group==='first' && r.need==='required');
    assert.equal(required.length,36);
    return new Map(required.map(r=>[r.label,r]));
  }
  function reached(r) {
    return r.tools.some(t=>t.actor==='model' && t.execution==='EXECUTED' && t.tool==='search_knowledge'
      && t.status==='FOUND' && t.delivered && t.hiddenVisible);
  }
  const original=firstAnswers('','base',1), prefix=firstAnswers('','tuned',1);
  const recovery=firstAnswers('../cache-recovery/','tuned',1), hybrid=firstAnswers('../cache-recovery/','tuned',2);
  const lost=[...original.keys()].filter(k=>reached(original.get(k)) && !reached(prefix.get(k)));
  assert.equal(lost.length,11);
  for (const label of original.keys()) {
    const sample=cases.find(c=>c.id===label);
    for (const arm of [original,prefix,recovery,hybrid]) {
      const row=arm.get(label);
      // 未提交时没有提交后的问答投影，仍以上方完整输入摘要校验题集。
      if (row.status!=='SUCCEEDED') continue;
      assert.equal(row.question,sample.question);
      assert.equal(row.answer,sample.answer);
    }
  }
  assert.equal(lost.filter(k=>reached(recovery.get(k))).length,7);
  assert(lost.every(k=>reached(hybrid.get(k)) && hybrid.get(k).status==='SUCCEEDED'));
});
