// 只用本地编译的 Java 消息构造器与证据探针。题号、分组和适用节保留在统计端。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cases as original } from './behavior-cases.mjs';
import { cases as prior } from './quality-holdout.mjs';
import { cases as transfer } from './cache-transfer.mjs';
import { cases as radio } from './scope-fresh.mjs';
import { guards as previousGuard } from './offline-branch-guard.mjs';
import { conditions } from './history-conditions.mjs';
import { guards as guard } from './history-guard.mjs';
import { guards as unseen } from './history-transfer.mjs';
import { runScope } from './scope-java.mjs';

const root = realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const home = join(root,'docs/evidence/history-study');
const build = 'offline-study-long';
const read = file => readFileSync(file,'utf8').replaceAll('\r\n','\n');
const data = file => JSON.parse(read(join(home,file)));
const lines = file => read(join(home,file)).trimEnd().split('\n').map(s=>JSON.parse(s));
const sha = text => createHash('sha256').update(text).digest('hex');
const hash = x => sha(JSON.stringify(x));
const old = lines('../offline-study/branches.jsonl');
const remaining = data('../offline-study/summary.json').branches.history.context.unresolved;
const sources = {original,prior,transfer,radio,previousGuard,conditions,guard,unseen};
const samples = Object.entries(sources).flatMap(([group,list]) =>
  list.map(s=>({...s,group,expected:s.expected ?? s.rulePart ?? 0})));
const inputs = samples.map(({answer,question,material})=>({answer,material,question}));
const ids = (list,fn) => list.filter(fn).map(r=>r.id);
const count = (list,fn) => list.filter(fn).length;

function variants({answer,material,question}) {
  const parts = material.split(/(?=^# )/m).map(x=>x.trimEnd());
  assert.equal(parts.length,2);
  const [a,b] = parts;
  const i = a.indexOf('\n'), j = b.indexOf('\n');
  assert(i>2 && j>2);
  return [{answer,material,question},
    {answer,material:b+'\n\n'+a,question},
    {answer,material:a.slice(0,i)+b.slice(j)+'\n\n'+b.slice(0,j)+a.slice(i),question}];
}

function observe() {
  const baseline = runScope(inputs,build);
  const projected = runScope(inputs.flatMap(variants),build,{aliases:true});
  assert.equal(baseline.length,samples.length);
  assert.equal(projected.length,samples.length*3);
  return samples.map(({id,group,expected,kind,toolNeed},i)=>{
    const [after,reversed,swapped] = projected.slice(i*3,i*3+3);
    return {id,group,expected,kind,toolNeed,before:baseline[i],after,reversed,swapped};
  });
}

function verify(rows) {
  assert.equal(rows.length,322);
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  assert.equal(remaining.length,14);
  for (const [i,r] of rows.entries()) {
    const {id,group,expected,kind,toolNeed,question,answer} = samples[i];
    assert.deepEqual([r.id,r.group,r.expected,r.kind,r.toolNeed],[id,group,expected,kind,toolNeed]);
    if (i<old.length) {
      assert.equal(r.id,old[i].id);
      assert.deepEqual(r.before,old[i].context);
    }
    for (const obs of [r.before,r.after,r.reversed,r.swapped]) {
      assert([0,1,2].includes(obs.matched));
      assert.equal(Boolean(obs.cue),Boolean(obs.matched));
      assert(answer.includes(obs.cue) || question.includes(obs.cue));
      assert.equal(obs.initialE2,obs.matched!==2);
      assert.equal(obs.initialE2,obs.refreshedE2);
      assert.equal(obs.refreshedE3,obs.matched!==1);
    }
    assert.equal(r.reversed.matched,r.after.matched ? 3-r.after.matched : 0);
    assert.equal(r.reversed.cue,r.after.cue);
    assert.deepEqual(r.swapped,r.after);
  }
}

function score(list,key) {
  const marked = list.filter(r=>r.expected);
  const good = r => r[key].matched===r.expected;
  const required = list.filter(r=>r.toolNeed==='required');
  const sufficient = list.filter(r=>r.toolNeed==='sufficient');
  return {
    total:list.length, labeled:marked.length, correct:count(marked,good),
    wrong:ids(marked,r=>r[key].matched && !good(r)),unknown:ids(marked,r=>!r[key].matched),
    noRule:list.length-marked.length,falseSelections:ids(list,r=>!r.expected && r[key].matched),
    gained:ids(marked,r=>r.before.matched!==r.expected && good(r)),
    lost:ids(marked,r=>r.before.matched===r.expected && !good(r)),
    correctAccepted:count(marked,r=>r.expected===1 ? r[key].refreshedE2 : r[key].refreshedE3),
    wrongRejected:count(marked,r=>r.expected===1 ? !r[key].refreshedE3 : !r[key].refreshedE2),
    required:required.length,requiredHidden:count(required,r=>!r[key].initialE2),
    sufficient:sufficient.length,sufficientHidden:count(sufficient,r=>!r[key].initialE2),
    hidden:count(marked,r=>r.expected===2&&!r[key].initialE2),
    restored:count(marked,r=>r.expected===2&&!r[key].initialE2&&r[key].refreshedE3&&!r[key].refreshedE2)
  };
}

const compare = list => ({before:score(list,'before'),after:score(list,'after')});
function branchReport(rows) {
  verify(rows);
  const history = rows.slice(0,180);
  const missing = history.filter(r=>remaining.includes(r.id));
  assert.deepEqual(missing.map(r=>r.id),remaining);
  const byGroup = Object.fromEntries(Object.keys(sources).map(k=>[k,compare(rows.filter(r=>r.group===k))]));
  const first = data('guard-first.json'), final = data('transfer-first.json');
  assert.equal(hash(guard),first.hash);
  assert.equal(hash(unseen),final.hash);
  for (const [file,group] of [[first,'guard'],[final,'unseen']]) {
    assert.equal(file.modelCalls,0);
    const subset = rows.filter(r=>r.group===group);
    assert.equal(file.rows.length,subset.length);
    for (const [i,{id,expected,before,after}] of file.rows.entries()) {
      assert.deepEqual([id,expected,before],[subset[i].id,subset[i].expected,subset[i].before]);
      if (group==='unseen') assert.deepEqual(after,subset[i].after);
    }
  }
  const iterations = [1,2].map(n=>{
    const log = data('iteration'+n+'.json'), controlled = data('conditions'+n+'.json');
    assert.equal(log.modelCalls,0);
    assert.equal(log.rows.length,old.length);
    assert.equal(controlled.length,conditions.length);
    for (const [i,r] of [...log.rows,...controlled].entries())
      assert.deepEqual([r.id,r.expected],[rows[i].id,rows[i].expected]);
    const hits = a => count(a,r=>r.expected && r.expected===r.matched);
    const misses = a => ids(a,r=>r.expected!==r.matched);
    return {n,hash:log.matcherSha256,history:hits(log.rows.slice(0,180)),lost:ids(log.rows,r=>
      r.expected && old.find(s=>s.id===r.id).context.matched===r.expected && r.matched!==r.expected),
      mistakes:ids(log.rows,r=>r.matched && r.matched!==r.expected),controls:misses(controlled)};
  });
  return {n:rows.length,probes:rows.length*4,reversed:rows.length,swapped:rows.length,
    inputsSha256:hash(inputs),history:compare(history),remaining14:compare(missing),iterations,byGroup,
    guardFirst:compare(first.rows),byKind:Object.fromEntries([...new Set(history.map(r=>r.kind))]
      .map(k=>[k,compare(history.filter(r=>r.kind===k))]))};
}

function messages(test,marker) {
  const path = join(root,'backend/target',build,'surefire-reports','TEST-cn.edu.whu.zhizhida.interview.'+test+'.xml');
  const xml = read(path);
  assert(!/<(?:failure|error|skipped)\b/.test(xml));
  const entries = xml.split(marker+'=');
  assert.equal(entries.length,2);
  return JSON.parse(entries[1].match(/^\{[^\n]+\}/)[0]);
}

const sum = (list,fn) => list.reduce((total,r)=>total+fn(r),0);
function measure(rows,layout) {
  const stats = {};
  for (const unit of ['utf8','utf16']) {
    const totals = {};
    const total = key => sum(rows,r=>r.layouts[layout][key][unit]);
    for (const key of ['final','repair','priorRoundPrefix','afterPrefix','retryPrefix']) totals[key] = total(key);
    totals.afterPrefixFromSecond = sum(rows.filter(r=>r.round>1),r=>r.layouts[layout].afterPrefix[unit]);
    totals.repairDelta = totals.repair-totals.retryPrefix;
    totals.round6 = sum(rows.filter(r=>r.round===6),r=>r.layouts[layout].final[unit]);
    assert.equal(totals.priorRoundPrefix+totals.afterPrefix,totals.final);
    stats[unit] = totals;
  }
  stats.history = {};
  for (const name of ['digest','planningHistory','routingDecisions']) {
    const entries = rows.map(r=>r.layouts[layout].history[name]);
    for (const [i,e] of entries.entries()) assert.equal(e.entries,rows[i].round-1);
    stats.history[name] = {entries:sum(entries,e=>e.entries),utf8:sum(entries,e=>e.utf8)};
  }
  return stats;
}

function lengthReport(sample) {
  assert.equal(sample.modelCalls,0);
  assert.equal(sample.schema,'long-history-v1');
  assert.equal(sample.rows.length,12);
  const sizes = {};
  for (const name of ['compact','detailed','combined']) {
    const rows = sample.rows.filter(r=>name==='combined' || r.scenario===name);
    if (name!=='combined') assert.deepEqual(rows.map(r=>r.round),[1,2,3,4,5,6]);
    for (const {layouts,round} of rows) {
      const left = layouts.CONTEXTUAL, right = layouts.HISTORY;
      if (round===1) assert.deepEqual(left,right);
      for (const unit of ['utf8','utf16']) {
        for (const field of ['final','repair','afterPrefix'])
          assert(round===1 || left[field][unit]>right[field][unit]);
        assert.equal(left.final[unit]-right.final[unit],left.repair[unit]-right.repair[unit]);
        assert.equal(left.repair[unit]-left.retryPrefix[unit],right.repair[unit]-right.retryPrefix[unit]);
      }
    }
    sizes[name] = {before:measure(rows,'CONTEXTUAL'),after:measure(rows,'HISTORY')};
  }
  return sizes;
}

export function study(mode) {
  assert(['--preview','--archive','--write','--check'].includes(mode));
  const replay = mode==='--archive';
  const verify = replay || mode==='--check';
  const baseline = verify ? data('source-baseline.json') : null;
  if (verify) assert.equal(sha(read(join(home,'summary.json'))),baseline.archiveSummarySha256,'Frozen history summary changed');
  const archived = verify ? data('summary.json').sourceHashes : null;
  const branches = replay ? lines('branches.jsonl') : observe();
  const final = replay ? data('final.json') : messages('InterviewLongHistoryTest','LONG_HISTORY_JSON');
  if (!replay) assert.deepEqual(messages('InterviewFinalOfflineTest','FINAL_OFFLINE_JSON'),data('../offline-study/final.json'));
  const files = ['InterviewBranchAliases','InterviewHistoryProjection','InterviewPromptBuilder','InterviewClaimBinding',
    'InterviewEvidenceScope','InterviewRunModel'];
  const sourceHashes = replay ? archived : Object.fromEntries(files.map(name=>[name,sha(read(join(root,
    'backend/src/main/java/cn/edu/whu/zhizhida/interview',name+'.java')))]));
  if (mode==='--check') assert.deepEqual(sourceHashes,{...archived,...baseline.currentSourceChanges},'Current Java sources changed');
  const report = {schema:'history-study-v1',modelCalls:0,sourceHashes,branches:branchReport(branches),sizes:lengthReport(final)};
  // 复跑比较全部逐题输出和统计。历史摘要保留实验当天的源码指纹，当前源码在上面单独核验。
  const summary = verify ? {...report,sourceHashes:archived} : report;
  const filesToCheck = {'branches.jsonl':branches.map(r=>JSON.stringify(r)).join('\n')+'\n',
    'final.json':JSON.stringify(final,null,2)+'\n','summary.json':JSON.stringify(summary,null,2)+'\n'};
  assert.equal(realpathSync(home),home);
  for (const [file,value] of Object.entries(filesToCheck)) {
    if (mode==='--write') writeFileSync(evidenceOutput('history-study', file),value,{flag:'wx'});
    else if (mode!=='--preview') assert.equal(sha(read(join(home,file))),sha(value),file);
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [mode,...rest] = process.argv.slice(2);
  assert(!rest.length);
  const {branches:b,sizes:s} = study(mode);
  console.log(mode,JSON.stringify({n:b.n,history:b.history.after,unseen:b.byGroup.unseen.after,
    before:s.combined.before.utf8,after:s.combined.after.utf8}));
}
