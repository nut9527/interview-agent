// 只保留校验字段、枚举、计数和脱敏调用标识，不发布提示词、模型原文或原始日志。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT as root } from './dev.mjs';
import { home, lines } from './eval/interview/behavior/behavior-review.mjs';
import { sha } from './phase2-runtime.mjs';
import { packedBatch } from './study-fixtures.mjs';

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// 与 InterviewReviewRejected.Detail 同步。旧日志和未识别的细分原因均不写入 detail。
const details = new Set([
  'UNSPECIFIED', 'DUPLICATE_DIMENSION', 'GOAL_EVIDENCE', 'EVIDENCE_SOURCE', 'BOUND_EVIDENCE',
  'CONTRAST', 'BOUNDARY_EVIDENCE', 'QUESTION_PUNCTUATION', 'BOUNDARY_FIELDS', 'BOUNDARY_GOAL',
  'BOUNDARY_SUBJECT', 'BOUNDARY_PREDICATE', 'BOUNDARY_CONDITION', 'BOUNDARY_CONCLUSION',
  'CLAIM_SELECTION', 'UNRESOLVED_ASSESSMENT', 'ANSWER_CITATION', 'PROBE_CONFLICT',
  'FACT_SHAPE', 'FACT_VALUE', 'FACT_CITATION', 'FACT_EVIDENCE', 'FACT_TARGET',
  'FACT_TARGET_LOCATION', 'FACT_TARGET_ACTION', 'FACT_TARGET_MISSING',
]);

export function parseRejection(line) {
  const fields = /run\.(validation|action)_rejected .*?attemptId=([\da-f-]+) .*?phase=(\w+) code=(\w+) reason=(\w+) fieldPath=([\w.$[\]-]+) repaired=(true|false)(?: detail=(\S+))?/.exec(line);
  if (!fields) return null;
  const [, kind, id, phase, code, reason, fieldPath, repaired, detail] = fields;
  return { kind, attemptId: sha(id), phase, code, reason, fieldPath, repaired: repaired === 'true',
    ...(details.has(detail) ? { detail } : {}) };
}

// 短编号只在当前请求内有效。旧实验没有内存中的请求时，不能假定 E2 以后全是资料。
function candidateMetadata(choice, call) {
  const parsed=parse(choice?.content);
  const messages=parse(call?.messages);
  const users=Array.isArray(messages) ? messages.filter(m=>m.role==='user') : [];
  const catalog=parse(users[0]?.content?.split('\n',1)[0])?.evidenceCatalog;
  const source=e=>{
    const id=e?.evidenceId;
    if (id==='E1') return 'ANSWER_SELF_REPORT';
    if (typeof id!=='string' || !/^E[1-9]\d*$/.test(id)) return 'INVALID';
    if (!Array.isArray(catalog)) return 'OTHER_ID';
    const type=catalog.find(item=>item?.evidenceId===id)?.type;
    return ['KNOWLEDGE_EXCERPT','QUESTION_REFERENCE','HISTORICAL_ANSWER'].includes(type) ? type : 'INVALID';
  };
  const metadata={candidatePhase:['ACTION','FINAL'].includes(parsed?.phase) ? parsed.phase : null};
  if (Array.isArray(parsed?.checks)) {
    metadata.technicalChecks=parsed.checks.filter(c=>c?.dimension==='TECHNICAL_CORRECTNESS').map(c=>({
      status:['SUPPORTED','CONTRADICTED','INSUFFICIENT'].includes(c.status) ? c.status : null,
      sources:Array.isArray(c.evidence) ? c.evidence.map(source) : null,
      hasContrast:c.contrast!=null,hasBoundary:c.boundary!=null
    }));
  }
  const result=parsed?.result;
  if (metadata.candidatePhase==='FINAL' || result) {
    const q=result?.nextQuestion;
    metadata.nextQuestionType=q===undefined ? 'missing' : typeof q==='string' ? 'string'
      : q!==null && typeof q==='object' && !Array.isArray(q) ? 'object' : 'other';
    metadata.claimIdCount=Array.isArray(result?.claimIds) ? result.claimIds.length : null;
    const d=result?.agentDecision;
    if (d && typeof d==='object') Object.assign(metadata,{
      action:['FOLLOW_UP','ADVANCE','FINISH'].includes(d.action)?d.action:null,
      emptyEvidence:typeof d.evidence!=='string'||!d.evidence.trim(),
      insufficient:d.level==='INSUFFICIENT'
    });
  }
  return metadata;
}

export function diagnose(batch, dir, archive=home, calls) {
  const target=join(archive,batch);
  const read=f=>readFileSync(f,'utf8');
  const manifest=lines(join(dir,'manifest.jsonl'))[0];
  const plan=JSON.parse(read(join(target,'plan.json')));
  assert.equal(plan.artifact,manifest.jarSha256);
  assert.equal(plan.limit,manifest.limit);
  const used = lines(join(dir,'usage.jsonl'));
  const ledger = lines(join(target,'usage.jsonl'));
  assert.deepEqual(used.map(t=>sha(t.attemptId)).sort(),ledger.map(t=>t.attemptId).sort());
  const attempts=new Map();
  for (const row of lines(join(target,'runs.jsonl'))) {
    for (const [i,t] of row.attempts.entries())attempts.set(t.id,{label:row.label,ordinal:row.ordinal,attempt:i+1});
  }
  const logs=read(join(dir,'backend.log')).split(/\r?\n/);
  const model = new Map();
  const choices = join(dir,'candidates.jsonl');
  for (const row of existsSync(choices) ? lines(choices) : []) {
    const id=sha(row.attemptId);
    if (attempts.has(id)) model.set(id,candidateMetadata(row.choices[0],calls?.get(row.attemptId)));
  }
  const candidates=Array.from(model,([attemptId,data])=>({...attempts.get(attemptId),attemptId,...data}));
  const events=[],actionEvents=[];
  for(const line of logs){
    const rejection=parseRejection(line);
    if(!rejection)continue;
    const {kind,...event}=rejection;
    const {attemptId}=event;
    assert(attempts.has(attemptId));
    const destination=kind==='action' ? actionEvents : events;
    destination.push({...attempts.get(attemptId),...event,...model.get(attemptId)});
  }
  const count=part=>logs.filter(x=>x.includes(part)).length;
  return {batch,events,actionEvents,candidates,answerAcceptRetries:count('run.answer_accept_retry'),commitRetries:count('run.commit_retry'),
    localAiGuardRejections:count('location=cn.edu.whu.zhizhida.ai.AiCallGuard.unavailable:'),
    lockExceptionLines:count('CannotAcquireLockException')};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  for(const pair of process.argv.slice(2)){
    const [batch,temp]=pair.split('=');
    assert(/^(?:base|tuned|candidate)-(?:pairs|dialogues|repeat)-[\d-]+$/.test(batch));
    assert(/^phase2-[a-zA-Z0-9]+$/.test(temp));
    assert(!packedBatch(home, batch), 'Batch already archived: ' + batch);
    const summary=diagnose(batch,join(root,'.runtime',temp));
    writeFileSync(join(home,batch,'diagnostics.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
    console.log(batch,summary.events.length,'rejections',summary.answerAcceptRetries,'accept retries');
  }
}
