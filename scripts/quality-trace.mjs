// 只复算已经归档的执行事实。候选检查、校验结果、最终入选主张分别统计，不替代评分。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import {existsSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import { hasStudyFile, readStudyFile, studyBatches } from './study-fixtures.mjs';

const home=fileURLToPath(new URL('../docs/evidence/quality-study/',import.meta.url));
const mode=process.argv[2];
assert(['--preview','--write','--check'].includes(mode),'Usage: node scripts/quality-trace.mjs --preview|--write|--check');
const read=file=>readStudyFile(file).replaceAll('\r\n','\n');
const counts=(rows,key)=>Object.fromEntries([...Map.groupBy(rows,key)].map(([k,v])=>[k,v.length]));
const reference=s=>s==='KNOWLEDGE_EXCERPT'||s==='QUESTION_REFERENCE';
const both=c=>['SUPPORTED','CONTRADICTED'].includes(c.status)
  && c.sources?.includes('ANSWER_SELF_REPORT') && c.sources.some(reference);
function proposal(last) {
  if (last?.candidatePhase!=='ACTION'||!last.technicalChecks) return 'UNAVAILABLE';
  const checks=last.technicalChecks;
  if (!checks.length) return 'NO_TECHNICAL_CHECK';
  if (checks.length!==1) return 'MULTIPLE_CHECKS';
  const [c]=checks;
  if (c.status==='INSUFFICIENT') return c.status;
  if (both(c)) return c.status;
  return c.sources?.length && c.sources.every(reference) ? 'RULE_ONLY' : 'UNVERIFIED_SOURCES';
}

function summarizeRun(run,candidates,rejections) {
  const {batch,label,family,split,group,kind,ordinal,round,status,need,relationMatch}=run;
  const attempts=run.attempts.map(({id,requestPhase},i)=>{
    const c=candidates.get(id),e=rejections.get(id);
    for (const row of [c,e]) if (row) {
      assert(row.label===label && row.ordinal===ordinal && row.attempt===i+1,'Unlinked diagnostic');
    }
    return {attempt:i+1,requestPhase,candidatePhase:c?.candidatePhase??null,
      technicalChecks:c?.technicalChecks?.map(({status,sources})=>({status,sources})),
      nextQuestionType:c?.nextQuestionType,claimIdCount:c?.claimIdCount,
      rejected:e && {phase:e.phase,reason:e.reason,fieldPath:e.fieldPath,repaired:e.repaired}};
  });
  const actions=attempts.filter(t=>t.requestPhase==='ACTION');
  const last=actions.at(-1);
  const lastProposal=proposal(last);
  const bilateralProposed=actions.some(a=>a.candidatePhase==='ACTION' && a.technicalChecks?.some(both));
  const searches=run.tools.filter(t=>t.actor==='model' && t.tool==='search_knowledge');
  const retrieved=searches.some(t=>t.execution==='EXECUTED'&&t.status==='FOUND'&&t.delivered&&t.hiddenVisible);
  const committed=status==='SUCCEEDED';
  const claims=committed ? run.claims?.map(({dimension,status})=>({dimension,status})) : undefined;
  const tech=claims?.find(c=>c.dimension==='TECHNICAL_CORRECTNESS')?.status;
  const submitted=!committed ? 'NOT_COMMITTED' : tech==='DISPUTED' ? 'CONTRADICTED' : tech==='SUPPORTED' ? tech : 'UNKNOWN';
  const failure=committed ? null : run.error || 'NOT_COMMITTED';
  const wrongOutcome=kind!=='wrong' ? undefined : failure ?? (submitted==='CONTRADICTED'
    ? (relationMatch===true ? 'MATCHED' : 'MATCH_NOT_CONFIRMED')
    : submitted==='SUPPORTED' ? 'SUBMITTED_SUPPORTED' : 'UNKNOWN_AFTER_'+lastProposal);
  return {batch,label,family,split,group,kind,ordinal,round,status,failure,need,searches:searches.length,
    retrieved,bilateralProposed,lastProposal,lastProposalRejected:!!last?.rejected,
    submitted,relationMatch,wrongOutcome,claims,attempts};
}

function wrongSummary(rows) {
  const wrong=rows.filter(r=>r.group==='first' && r.kind==='wrong');
  const required=wrong.filter(r=>r.need==='required');
  return {n:wrong.length,required:required.length,requiredSearched:required.filter(r=>r.searches).length,
    requiredRetrieved:required.filter(r=>r.retrieved).length,
    bilateralProposed:wrong.filter(r=>r.bilateralProposed).length,
    lastProposal:counts(wrong,r=>r.lastProposal),lastProposalRejected:wrong.filter(r=>r.lastProposalRejected).length,
    submitted:counts(wrong,r=>r.submitted),outcomes:counts(wrong,r=>r.wrongOutcome)};
}

function dialogueSummary(plan,rows) {
  const stopped=[];
  let completed=0,opened=0;
  for (const family of plan.selected) {
    const familyRuns=rows.filter(r=>r.family===family);
    const multi=familyRuns.filter(r=>r.group==='multi');
    if (familyRuns.some(r=>r.group==='seed' && !r.failure)) opened++;
    if (multi.length===6 && multi.every((r,i)=>r.round===i+1 && !r.failure)) {completed++;continue;}
    const last=familyRuns.at(-1);
    const failed=last?.failure ? last : null;
    const terminal=failed?.attempts.at(-1);
    stopped.push({family,label:failed?.label,round:failed?.round??null,error:failed?.failure??'NOT_REACHED',
      requestPhase:terminal?.requestPhase,rejection:terminal?.rejected,nextQuestionType:terminal?.nextQuestionType});
  }
  return {planned:plan.selected.length,opened,completed,byError:counts(stopped,r=>r.error),
    byRound:counts(stopped,r=>r.round??'NOT_REACHED'),
    byTerminalField:counts(stopped,r=>r.rejection?.fieldPath??'UNAVAILABLE'),stopped};
}

const summary={definitions:{
  requiredRetrieved:'need=required 且模型搜索已执行、命中、送达且隐藏片段可见。未搜索与已搜索未取回分开计数。',
  bilateralProposed:'任一次 ACTION 同一技术检查含本轮自述和独立资料，状态为 SUPPORTED 或 CONTRADICTED。包含被拒绝的候选。',
  lastProposal:'按出站顺序取最后一次 ACTION 请求的候选，另记是否被拒绝。未检测到候选不回溯取旧值。',
  submitted:'只看成功提交的技术主张，DISPUTED 记为 CONTRADICTED，无确定主张为 UNKNOWN，命令失败为 NOT_COMMITTED。',
  outcomes:'错答取账本原有 relationMatch。UNKNOWN_AFTER 仅描述最后候选与提交的先后关系，不能据此断言失败原因。',
  stopped:'每场只计终止请求对应的拒绝字段。首轮前失败记 0，未观测到终止命令记 NOT_REACHED。'
},batches:[],pending:[]};
const traces=[];
for (const name of studyBatches(home)) {
  const path=f=>join(home,name,f);
  if (!hasStudyFile(path('plan.json'))) continue;
  const plan=JSON.parse(read(path('plan.json')));
  if (!['pairs','repeat','dialogues'].includes(plan.mode)) continue;
  if (!['end.json','runs.jsonl','diagnostics.json'].every(f=>hasStudyFile(path(f)))) {
    summary.pending.push(name); continue;
  }
  const end=JSON.parse(read(path('end.json'))),diag=JSON.parse(read(path('diagnostics.json')));
  assert(plan.batch===name && diag.batch===name);
  const candidates=new Map(diag.candidates.map(c=>[c.attemptId,c]));
  const rejections=new Map([...diag.actionEvents,...diag.events].map(e=>[e.attemptId,e]));
  const runs=read(path('runs.jsonl')).split(/\r?\n/).filter(Boolean).map(JSON.parse);
  assert(runs.every(r=>r.batch===name) && runs.filter(r=>r.status==='SUCCEEDED').length===end.completed);
  const rows=runs.map(r=>summarizeRun(r,candidates,rejections));
  traces.push(...rows);
  summary.batches.push({name,layout:plan.layout,formal:plan.formal,mode:plan.mode,commands:rows.length,
    ...(plan.mode==='dialogues' ? {dialogues:dialogueSummary(plan,rows)} : {wrong:wrongSummary(rows)})});
}
const report=JSON.stringify(summary,null,2)+'\n';
if (mode==='--preview') console.log(report);
else {
  assert(summary.batches.length && !summary.pending.length,'Incomplete batches: use --preview');
  const files=[['trace.json',report],['trace.jsonl',traces.map(t=>JSON.stringify(t)).join('\n')+'\n']];
  if (mode==='--write') assert(files.every(([name])=>!existsSync(evidenceOutput('quality-study', name))),'Trace already archived');
  for (const [name,data] of files) {
    if (mode==='--write') writeFileSync(evidenceOutput('quality-study', name),data,{flag:'wx'});
    else assert(read(join(home,name))===data,name+' differs from the archived runs');
  }
  console.log(mode,summary.batches.length,'batches,',traces.length,'commands');
}
