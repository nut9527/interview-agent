// 从盲评账本、逐轮业务快照与人工抽检生成汇总。完全离线，不重新生成任何模型内容。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archived, home, lines, qualityHome } from './behavior-review.mjs';
import { cases } from '../../../behavior-cases.mjs';
import { unknownFamilies } from '../../../behavior-dialogues.mjs';
import { report } from './behavior-stats.mjs';
import { sha } from '../../../phase2-runtime.mjs';
import { hasStudyFile, readStudyFile } from '../../../study-fixtures.mjs';

const read = (path,base=home)=>JSON.parse(readStudyFile(join(base,path)));
const rowId = r => [r.batch,r.label,r.ordinal].join('/');
export function collect(stage,base=home,dir='blind-'+stage,fixtures=cases) {
  assert(['dev','heldout'].includes(stage));
  const independent=base===qualityHome && stage==='heldout' && dir==='blind-new';
  assert(dir==='blind-'+stage || dir==='blind-hybrid-'+stage || independent);
  const {rows} = archived(dir,base,fixtures);
  const supplemental=hasStudyFile(join(base,dir+'-missing/summary.json')) ? archived(dir+'-missing',base,fixtures).rows : [];
  const extra = new Map(supplemental.map(r=>[rowId(r),r]));
  for (const r of rows) {
    assert.equal(r.split,stage);
    const addition=extra.get(rowId(r));
    if(addition) {
      assert(!r.review && r.next && r.next===addition.next);
      r.review=addition.review;
      extra.delete(rowId(r));
    }
  }
  assert.equal(extra.size,0);
  const seed=[];
  const plan=read(dir+'/plan.json',base);
  assert.equal(plan.batches.length,independent?2:dir==='blind-'+stage?6:3);
  for (const batch of plan.batches) {
    seed.push(...lines(join(base,batch,'runs.jsonl')).filter(r=>!r.round));
  }
  return [...seed,...rows];
}
export function humanCheck(rows) {
  const human = read('human.json');
  return human.samples.map(item=>{
    const r=rows.find(v=>v.batch===human.batch && v.label===item.label);
    assert.equal(r.next,item.next);
    const ai = r.review ? r.review.aligned && r.review.grounded && r.review.single : null;
    return {id:item.id,label:item.label,human:item.pass,ai,note:r.review?.note};
  });
}
export function summarizeStudy(stages=['dev','heldout'],base=home,select=collect) {
  const rows=stages.flatMap(s=>select(s,base));
  return summarizeRows(rows,cases,{groups:stages.length,human:base===home?humanCheck(rows):undefined});
}

export function summarizeRows(rows,fixtures,{groups,human,pairsOnly=false}) {
  const scores=report(rows,fixtures,{unknownFamilies:pairsOnly?[]:unknownFamilies});
  const output=rows.filter(r=>r.round).map(r=>({
    version:r.version,mode:r.mode,split:r.split,family:r.family,label:r.label,ordinal:r.ordinal,
    batch:r.batch,status:r.status,error:r.error,technical:r.evaluation?.technical,expected:r.expected,
    issues:r.evaluation?.issues,action:r.action,allowed:r.allowed,review:r.review,
    ...(r.group==='first' ? {allPass:r.status!=='SUCCEEDED'?false:
      r.review?!!(r.review.aligned&&r.review.grounded&&r.review.single&&r.relationMatch&&!r.evaluation.issues.length):null}:{}),
  }));
  const scored=output.filter(r=>r.mode==='pairs' && r.expected!==undefined);
  for(const version of ['base','tuned']) {
    const entries=scored.filter(r=>r.version===version);
    assert.equal(entries.length,groups*60);
    assert.equal(entries.filter(r=>r.allPass).length,scores.all.versions[version].first.allPass);
    assert.equal(scores.all.versions[version].repeat.completeTriples,pairsOnly?0:groups*10);
    assert.equal(scores.all.versions[version].dialogues.started,pairsOnly?0:groups*10);
  }
  const results=output.map(r=>JSON.stringify(r)+'\n').join('');
  return {summary:{...scores,...(human?{human}:{}),resultSha:sha(results)},results};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const mode=process.argv[2];
  assert(['--write','--check','--dev'].includes(mode));
  const {summary,results}=summarizeStudy(mode==='--dev'?['dev']:undefined);
  if(mode==='--write') {
    writeFileSync(join(home,'ratings.jsonl'),results,{flag:'wx'});
    writeFileSync(join(home,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
  } else if(mode==='--check') {
    assert.deepEqual(summary,read('summary.json'));
    assert.equal(readFileSync(join(home,'ratings.jsonl'),'utf8').replaceAll('\r\n','\n'),results);
  }
  for (const [version,s] of Object.entries(summary.all.versions))
    console.log(version,s.first.n,s.first.committed,s.first.questionPass,s.first.allPass,
      'second advances',s.second.actions.ADVANCE,'full interviews',s.dialogues.completed,'pending',s.first.pending);
  console.log(summary.human);
}
