// 只读取本地测试产物，Java 子进程不启动 Spring，不接收题号或预标。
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
import { guards } from './offline-branch-guard.mjs';
import { runScope } from './scope-java.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const home = join(root, 'docs/evidence/offline-study');
const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const json = name => JSON.parse(read(join(home, name)));
const sha = text => createHash('sha256').update(text).digest('hex');
const sources = {original, prior, transfer, radio, guard: guards};
const samples = Object.entries(sources).flatMap(([group, items]) =>
  items.map(c => ({...c, group, expected:c.expected ?? c.rulePart ?? 0})));
const historical = json('../scope-study/offline.json');
const first = json('first-guard.json');
const dev = r => r.group === 'original' || r.group === 'prior';
const count = (rows, fn) => rows.filter(fn).length;
const subset = (rows, fn) => rows.filter(fn).map(r => r.id);
const known = r => r.expected > 0;
const opposite = n => n === 0 ? 0 : 3 - n;

function inputs({answer, material, question}) {
  const [a,b,...extra] = material.split(/(?=^# )/m).map(s => s.trimEnd());
  assert(a && b && !extra.length);
  const i = a.indexOf('\n'), j = b.indexOf('\n');
  assert(i > 2 && j > 2);
  const reversed = b + '\n\n' + a;
  const swapped = a.slice(0,i) + b.slice(j) + '\n\n' + b.slice(0,j) + a.slice(i);
  return [{answer,material}, {answer,material,question:''}, {answer,material,question},
    {answer,material:reversed,question}, {answer,material:swapped,question}];
}

function run(inputs) {
  const output = runScope(inputs.flat(), 'offline-study');
  assert.equal(output.length, samples.length * 5);
  return samples.map(({id,group,expected,kind,toolNeed},i) => {
    const [old,answer,context,reversed,swapped] = output.slice(i*5,i*5+5);
    return {id,group,expected,kind,toolNeed,old,answer,context,reversed,swapped};
  });
}

function classify(rows, field) {
  const labeled = rows.filter(known);
  const missed = labeled.filter(r => !r.old.matched);
  const success = r => r[field].matched === r.expected;
  const hidden = labeled.filter(r => r.expected === 2 && !r[field].initialE2);
  const required = rows.filter(r => r.toolNeed === 'required');
  const sufficient = rows.filter(r => r.toolNeed === 'sufficient');
  const visible = (p,k) => k === 1 ? p.refreshedE2 : p.refreshedE3;
  return {
    n:rows.length, labeled:labeled.length, correct:count(labeled,success),
    wrong:subset(labeled,r => r[field].matched && !success(r)),
    noRule:rows.length-labeled.length, falseSelections:subset(rows,r => !known(r) && r[field].matched),
    oldMissed:missed.length, recovered:count(missed,success),
    lost:subset(labeled,r => r.old.matched === r.expected && !success(r)),
    unresolved:subset(labeled,r => !r[field].matched),
    correctAccepted:count(labeled,r => visible(r[field],r.expected)),
    wrongRejected:count(labeled,r => !visible(r[field],opposite(r.expected))),
    required:required.length, requiredHidden:count(required,r => !r[field].initialE2),
    sufficient:sufficient.length, sufficientHidden:count(sufficient,r => !r[field].initialE2),
    secondHidden:hidden.length, secondRestored:count(hidden,r => r[field].refreshedE3 && !r[field].refreshedE2)
  };
}

const byLayout = rows => Object.fromEntries(['old','answer','context'].map(k => [k,classify(rows,k)]));
function branches(rows, input) {
  assert.equal(sha(JSON.stringify(guards)),first.hash);
  assert.equal(sha(JSON.stringify([...original,...prior])),historical.fixtureSha256);
  assert.equal(new Set(rows.map(r => r.id)).size,samples.length);
  for (const [i,r] of rows.entries()) {
    const {id,group,expected,kind,toolNeed,question,answer} = samples[i];
    assert.deepEqual([r.id,r.group,r.expected,r.kind,r.toolNeed],[id,group,expected,kind,toolNeed]);
    if (dev(r)) assert.deepEqual({id,kind,rulePart:expected||null,toolNeed,...r.old},historical.rows[i]);
    for (const output of [r.old,r.answer,r.context,r.reversed,r.swapped]) {
      assert([0,1,2].includes(output.matched));
      assert.equal(output.initialE2,output.matched !== 2);
      assert.equal(output.refreshedE2,output.initialE2);
      assert.equal(output.refreshedE3,output.matched !== 1);
    }
    assert(answer.includes(r.answer.cue));
    assert(answer.includes(r.context.cue) || question.includes(r.context.cue));
    assert.deepEqual(r.swapped,r.context);
    assert.equal(r.reversed.matched,opposite(r.context.matched));
    assert.equal(r.reversed.cue,r.context.cue);
  }
  const history = rows.filter(dev);
  const guard = rows.filter(r => r.group === 'guard');
  const frozen = guard.map((r,i) => {
    const {id,expected,...result} = first.rows[i];
    assert.deepEqual([id,expected],[r.id,r.expected]);
    return {...r,first:result};
  });
  const steps = [1,2,3,4,5].map(n => {
    const log = json('iteration'+n+'.json');
    assert.equal(log.modelCalls,0);
    assert.equal(log.rows.length,history.length);
    for (const [i,r] of log.rows.entries()) {
      const h = history[i];
      assert.deepEqual([r.id,r.expected||0,r.before],[h.id,h.expected,h.old.matched]);
    }
    const tally = k => ({
      correct:count(log.rows,r => r.expected && r[k] === r.expected),
      errors:subset(log.rows,r => r[k] && r[k] !== r.expected),
      lost:subset(log.rows,r => r.before && r.before !== r[k])
    });
    return {n,matcherSha256:log.matcherSha256,answer:tally('answer'),context:tally('withQuestion')};
  });
  return {javaInputSha256:sha(JSON.stringify(input.flat())),records:rows.length,probes:input.flat().length,
    reversed:rows.length,swapped:rows.length,steps,history:byLayout(history),
    recovered:subset(history,r => known(r) && !r.old.matched && r.context.matched === r.expected),
    questionAdded:subset(history,r => known(r) && !r.answer.matched && r.context.matched === r.expected),
    byGroup:Object.fromEntries(Object.keys(sources).map(k => [k,byLayout(rows.filter(r => r.group === k))])),
    byKind:Object.fromEntries([...new Set(history.map(r => r.kind))].map(k => [k,byLayout(history.filter(r => r.kind === k))])),
    priorWrongRequired:byLayout(history.filter(r => r.group === 'prior' && r.toolNeed === 'required' && r.kind === 'wrong')),
    guardFirst:classify(frozen,'first')};
}

function messages() {
  const path = join(root,'backend/target/offline-study/surefire-reports/TEST-cn.edu.whu.zhizhida.interview.InterviewFinalOfflineTest.xml');
  const report = read(path);
  const matches = [...report.matchAll(/FINAL_OFFLINE_JSON=(\{[^\n]+\})/g)];
  assert.equal(matches.length,1);
  assert(!/<(?:failure|error|skipped)\b/.test(report));
  // 不归档含 JVM 属性的整份测试报告和环境变量。
  return JSON.parse(matches[0][1]);
}

function sizes({schema,modelCalls,scenarios}) {
  assert.equal(schema,'final-offline-v1');
  assert.equal(modelCalls,0);
  assert.deepEqual(scenarios.map(s=>s.mode),['FIND_FACT','ASK_PRACTICE','RECONCILE','TEST_BOUNDARY','ADVANCE_ONLY','FINISH']);
  const result = {};
  for (const key of ['QUALITY','SCOPED','SCOPED_PREFIX','CONTEXTUAL']) {
    const entries = scenarios.map(s => s.layouts[key]);
    const totals = {};
    for (const unit of ['utf16','utf8']) {
      const sum = field => entries.reduce((n,e) => n + e[field][unit],0);
      const continued = entries.filter(e => e.priorRoundPrefix);
      assert.equal(continued.length,2);
      totals[unit] = Object.fromEntries(['final','tail','repair','repairTail','retryPrefix'].map(field => [field,sum(field)]));
      totals[unit].incrementAfterRetryPrefix = sum('repair') - sum('retryPrefix');
      totals[unit].priorRoundPrefix = continued.map(e => e.priorRoundPrefix[unit]);
      totals[unit].afterPriorRoundPrefix = continued.map(e => e.final[unit] - e.priorRoundPrefix[unit]);
    }
    result[key] = {sameSystem:count(entries,e=>e.sameSystemAsQuality),sameUser:count(entries,e=>e.sameUserAsQuality),...totals};
  }
  return result;
}

export function study(mode) {
  const input = samples.map(inputs);
  const replay = mode === '--archive';
  const rows = replay ? read(join(home,'branches.jsonl')).trimEnd().split('\n').map(s=>JSON.parse(s)) : run(input);
  const final = replay ? json('final.json') : messages();
  const matcher = join(root,'backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewBranchMatcher.java');
  const report = {schema:'offline-study-v1',modelCalls:0,matcherSha256:sha(read(matcher)),
    branches:branches(rows,input),sizes:sizes(final)};
  const artifacts = {'branches.jsonl':rows.map(r=>JSON.stringify(r)).join('\n')+'\n',
    'final.json':JSON.stringify(final,null,2)+'\n','summary.json':JSON.stringify(report,null,2)+'\n'};
  assert.equal(realpathSync(home),home);
  for (const [name,content] of Object.entries(artifacts)) {
    if (mode === '--write') writeFileSync(evidenceOutput('offline-study', name),content,{flag:'wx'});
    else if (mode !== '--preview') assert.equal(sha(read(join(home,name))),sha(content),name);
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode,...args] = process.argv.slice(2);
  assert(!args.length && ['--preview','--write','--check','--archive'].includes(mode),
    'node scripts/offline-study.mjs --preview|--write|--check|--archive');
  const {branches:b,sizes:s} = study(mode);
  console.log(mode,JSON.stringify({history:b.history.context,guard:b.byGroup.guard.context,
    transfer:b.byGroup.transfer.context,radio:b.byGroup.radio.context,bytes:s.CONTEXTUAL.utf8}));
}
