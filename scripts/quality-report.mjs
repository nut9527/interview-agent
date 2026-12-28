// 用同一评分规则分别复核原情境和新情境。所有细分统计在匿名卡片还原后进行。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT as root } from './dev.mjs';
import { cases } from './behavior-cases.mjs';
import { qualityHome } from './eval/interview/behavior/behavior-review.mjs';
import { collect, summarizeRows } from './eval/interview/behavior/behavior-report.mjs';
import { verifySources } from './quality-review.mjs';
import { packedBatch } from './study-fixtures.mjs';

const count=(rows,fn)=>rows.filter(fn).length;
const submitted=r=>r.status==='SUCCEEDED';
const technical=r=>submitted(r) && r.relationMatch;
const question=r=>r.review?.aligned && r.review.single && r.review.grounded;
const byName=([a],[b])=>a.localeCompare(b);
const outcome=r=>!submitted(r)?'failed':!r.review?'pending':!technical(r)?'technical':
  r.evaluation.issues.length?'issues':!question(r)?'question':'passed';

// 单项计数可以重叠。互斥分组依次按提交、是否评审、技术判断、程序告警和问句质量检查。
function breakdown(rows) {
  const results=rows.map(outcome);
  const counts=Object.fromEntries(['failed','pending','technical','issues','question','passed']
    .map(k=>[k,count(results,result=>result===k)]));
  return {
    n:rows.length, committed:count(rows,submitted), technicalMatch:count(rows,technical),
    reviewed:count(rows,r=>r.review), questionPass:count(rows,question),
    issueRows:count(rows,r=>submitted(r) && r.evaluation.issues.length),
    allPass:counts.passed, outcomes:counts,
  };
}

export function detail(rows) {
  const first=rows.filter(r=>r.group==='first' && r.mode==='pairs');
  const byKind=Object.fromEntries([...Map.groupBy(first,r=>r.kind)]
    .sort(byName).map(([kind,group])=>[kind,breakdown(group)]));
  const extra=rows.filter(r=>r.group==='first' && r.mode==='repeat');
  const selected=new Set(extra.map(r=>r.label));
  const triples=[...first.filter(r=>selected.has(r.label)),...extra];
  const byLabel=Object.fromEntries([...Map.groupBy(triples,r=>r.label)]
    .sort(byName).map(([label,group])=>[label,group.sort((a,b)=>a.ordinal-b.ordinal).map(outcome)]));
  return {byKind,byLabel};
}

export function summarizeQuality(rows,fixtures,{independent=false}={}) {
  const groups=new Set(fixtures.map(c=>c.split)).size;
  assert.equal(fixtures.length,groups*60);
  if (independent) {
    assert(fixtures.every(c=>c.split==='heldout') && rows.every(r=>r.mode==='pairs'));
    assert(!fixtures.some(c=>cases.some(old=>old.family===c.family)));
  }
  const input=new Map(fixtures.map(c=>[c.id,c]));
  for (const r of rows) if (r.group==='first') {
    const sample=input.get(r.label);
    assert(sample && r.kind===sample.kind,'Changed answer kind');
    if (submitted(r)) {
      assert.equal(r.question,sample.question);
      assert.equal(r.answer,sample.answer);
    }
  }
  const {summary,results}=summarizeRows(rows,fixtures,{groups,pairsOnly:independent});
  for (const split of ['all','dev','heldout']) {
    for (const [version,s] of Object.entries(summary[split].versions)) {
      const subset=rows.filter(r=>r.version===version && (split==='all'||r.split===split));
      const {byKind,byLabel}=detail(subset);
      assert.equal(Object.values(byKind).reduce((n,k)=>n+k.allPass,0),s.first.allPass);
      assert.equal(Object.values(byLabel).filter(g=>g.length===3 && g.every(v=>v==='passed')).length,
        s.repeat.allPassHistogram[3]??0);
      s.byKind=byKind;
      s.repeat.byLabel=byLabel;
    }
  }
  return {summary,results};
}

function readStage(split,fixtures,study='blind-'+split) {
  verifySources(study);
  if (packedBatch(qualityHome,study+'-missing') || existsSync(join(qualityHome,study+'-missing'))) verifySources(study+'-missing');
  return collect(split,qualityHome,study,fixtures);
}

export function quality(stages=['dev','heldout']) {
  const fixtures=cases.filter(c=>stages.includes(c.split));
  return summarizeQuality(stages.flatMap(split=>readStage(split,fixtures)),fixtures);
}

export async function independentQuality() {
  const {cases:fixtures}=await import('./quality-holdout.mjs');
  return summarizeQuality(readStage('heldout',fixtures,'blind-new'),fixtures,{independent:true});
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,...other]=process.argv.slice(2);
  assert(!other.length && ['--dev','--write','--check','--preview'].includes(mode));
  assert.equal(realpathSync(qualityHome),join(realpathSync(root),'docs/evidence/quality-study'));
  const studies=[['',quality(mode==='--dev'?['dev']:undefined)]];
  if (mode==='--write'||mode==='--check') studies.push(['independent-',await independentQuality()]);
  const files=studies.flatMap(([p,{summary,results}])=>[
    [join(qualityHome,p+'quality.json'),JSON.stringify(summary,null,2)+'\n'],
    [join(qualityHome,p+'ratings.jsonl'),results],
  ]);
  if (mode==='--write') {
    assert(files.every(([path])=>!existsSync(path)),'Do not overwrite archived results');
    for (const [path,content] of files) writeFileSync(path,content,{flag:'wx'});
  }
  if (mode==='--check') for (const [path,content] of files)
    assert.equal(readFileSync(path,'utf8').replaceAll('\r\n','\n'),content);
  for (const [prefix,{summary}] of studies) {
    for (const split of prefix?['all']:mode==='--dev'?['dev']:['dev','heldout','all']) {
      for (const [version,s] of Object.entries(summary[split].versions)) {
        const pending=s.first.pending+s.second.pending+s.repeat.extra.pending+s.dialogues.turns.pending;
        console.log(prefix?'new':split,version,'first',s.first.n,'submitted',s.first.committed,
          'pass',s.first.allPass,'wrong',s.byKind.wrong.allPass,'triples',s.repeat.allPassHistogram[3]??0,
          'completed',s.dialogues.completed,'pending',pending);
      }
    }
  }
}
