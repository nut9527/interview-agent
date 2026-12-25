// 离线核账，不加载独立题库。cache-stats 已校验预留、回执、后端 usage、全局调用号、盲评重试及批次总量。
// 这里补查配置、诊断和补评来源；盲评请求正文及评分重放由 quality-report 单独校验。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { summarizeCache } from './cache-stats.mjs';
import { sources } from './quality-review.mjs';
import { readStudyFile } from './study-fixtures.mjs';

const home=fileURLToPath(new URL('../docs/evidence/quality-study/',import.meta.url));
const sha=s=>createHash('sha256').update(s).digest('hex');
const digest=s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const stamp=value=>{
  const time=Date.parse(value);
  assert.equal(new Date(time).toISOString(),value,'Invalid UTC timestamp');
  return time;
};
const sum=(rows,key)=>rows.reduce((n,r)=>n+(r[key]??0),0);
const keys=['requests','reported','unknownUsage','input','output','tokens','cacheHit','cacheMiss',
  'cacheUnclassifiedInput','cacheReported','cacheMissing','cacheInvalid'];
function subtotal(items) {
  const expenses=[...keys,'blocked','commands','failedCommands','failedReviewCalls',
    'failedTokens','retries','retryTokens','repairRequests','repairTokens','supplementalRequests','supplementalTokens'];
  const out=Object.fromEntries(expenses.map(k=>[k,sum(items,k)]));
  const classified=out.cacheHit+out.cacheMiss;
  return {batches:items.length,...out,hitRatePct:classified?Number((100*out.cacheHit/classified).toFixed(4)):null};
}

// 两次读取间文件必须一致，摘要按缓存报告的 LF 规则计算。
function read(item,file) {
  const text=readStudyFile(join(home,item.name,file)).replaceAll('\r\n','\n');
  assert.equal(sha(text),item.files[file],'Source changed during audit: '+item.name+'/'+file);
  return file.endsWith('.jsonl')?text.split('\n').filter(Boolean).map(s=>JSON.parse(s)):JSON.parse(text);
}

function diagnostics(d,runs) {
  const attempts=new Map(),candidates=new Map(),rejected=new Set(),repairs=new Set();
  for (const r of runs) for (const [i,a] of r.attempts.entries()) {
    attempts.set(a.id,{r,i,a});
    if (a.requestPhase?.endsWith('_REPAIR')) repairs.add(a.id);
  }
  for (const c of d.candidates) {
    const ref=attempts.get(c.attemptId);
    assert(ref && !candidates.has(c.attemptId) && c.label===ref.r.label &&
      c.ordinal===ref.r.ordinal && c.attempt===ref.i+1,'Candidate linked to wrong attempt');
    candidates.set(c.attemptId,c);
  }
  for (const [id,{a}] of attempts) {
    if (a.status==='SUCCEEDED') assert(candidates.has(id),'Successful response missing from diagnostics');
  }
  for (const [phase,events] of [['ACTION',d.actionEvents],['FINAL',d.events]]) {
    for (const {phase:kind,code,reason,fieldPath,repaired,...c} of events) {
      const {attemptId:id}=c;
      assert.deepEqual(c,candidates.get(id),'Rejection metadata does not match candidate');
      const {r,i,a}=attempts.get(id);
      assert(!rejected.has(id) && reason && fieldPath && typeof repaired==='boolean','Invalid rejection');
      rejected.add(id);
      if (phase==='ACTION') {
        // 取证修复在部分批次仍记为 ACTION。只认同一命令里紧随首次拒绝的调用。
        assert(kind==='ACTION_VALIDATE' && code==='MODEL_ACTION_INVALID' && a.requestPhase.startsWith('ACTION'));
        const next=r.attempts[i+1];
        if (!repaired && next?.requestPhase?.startsWith('ACTION')) repairs.add(next.id);
      }
    }
  }
  const calls=[...repairs].map(id=>attempts.get(id).a).filter(a=>a.requestPhase);
  return {candidates:candidates.size,actionRejected:d.actionEvents.length,finalRejected:d.events.length,
    repairRequests:calls.length,repairTokens:sum(calls,'tokens'),
    answerAcceptRetries:d.answerAcceptRetries,commitRetries:d.commitRetries,
    localAiGuardRejections:d.localAiGuardRejections,lockExceptionLines:d.lockExceptionLines};
}

function interview(item,p,rows) {
  const end=read(item,'end.json');
  const count=p.selected.length;
  const quota={pairs:30,repeat:14,dialogues:27}[p.mode]*count;
  assert.equal(p.limit,quota);
  assert.equal(p.tokenGuard,count*145000);
  assert.equal(p.slots,count===10?5:count);
  const waves=count===10?[0,1].map(n=>p.selected.filter((_,i)=>i%2===(p.version==='tuned'?1-n:n))):[p.selected];
  assert.deepEqual(p.waves,waves);
  assert(p.thinking==='disabled' && digest(p.runner) && (p.mode!=='dialogues'||digest(p.dialogues)));
  if (p.independent) assert.equal(p.fixture,'da651e19ba37df9fe1d07597519a2588f042af6fb4c2d18b78c31d6126c708bf');
  const start=stamp(p.at),endTime=stamp(end.ended);
  assert(endTime>=start && Math.abs(endTime-start-end.elapsedMs)<=1,'Elapsed time mismatch');
  for (const e of item.files['usage.jsonl']?read(item,'usage.jsonl'):[]) {
    const at=stamp(e.at);
    assert(at>=start && at<=endTime,'Usage outside batch');
  }
  const config=item.files['config.jsonl']?read(item,'config.jsonl'):[];
  for (const c of config) {
    assert(c.loopPolicy==='A1' && c.decisionProtocol==='phased-v2' && c.claimBinding?.layout===p.layout.toUpperCase()
      && digest(c.templateSha256) && digest(c.claimBinding.templateSha256),'Unexpected interview config');
  }
  const failures=rows.filter(r=>r.status!=='SUCCEEDED');
  assert.equal(end.completed,rows.length-failures.length);
  // 连续未知的两次命令在批次末尾共用第一次作答的标签。
  assert.deepEqual(failures.map(r=>r.label.replace(/-second$/,'')).sort(),
    end.failures.filter(f=>f.type==='business').map(f=>f.label).sort(),'Failure labels differ');
  return {group:p.formal?'formal':p.transfer?'independent':'pilots',started:p.at,ended:end.ended,
    elapsedMs:end.elapsedMs,build:p.build,runner:p.runner,fixture:p.fixture,dialogues:p.dialogues,config,
    tokenGuard:p.tokenGuard,slots:p.slots,commands:rows.length,completed:end.completed,
    failedCommands:failures.length,failedTokens:sum(failures,'tokens'),
    failureCodes:Object.fromEntries([...Map.groupBy(failures,r=>r.error)].map(([k,v])=>[k,v.length])),
    environmentFailures:end.failures.filter(f=>f.type!=='business'),
    ...(item.requests?diagnostics(read(item,'diagnostics.json'),rows):{})};
}

// 仅从业务命令恢复匿名卡片索引，核对单卡补评恰好覆盖父批未判卡。计费始终包含原始无效响应。
export function blindCharges({name,plan:p,summary,mapping,ledger},inputs,pending) {
  assert.deepEqual(p.batches,sources(name));
  assert.equal(p.parent,name.endsWith('-missing')?name.slice(0,-8):undefined);
  const {seed,batchSize,maxAttempts}=p.options;
  assert.equal(batchSize,p.parent?1:4);
  assert.equal(maxAttempts,2);
  assert.equal(seed,p.parent?'zhizhida-single':'zhizhida-ask-1');
  const rows=p.parent?pending.get(p.parent):p.batches.flatMap(batch=>inputs.get(batch));
  assert(rows?.length,'Missing blind inputs');
  const eligible=rows.flatMap((r,index)=>r.status==='SUCCEEDED' && r.next?
    [{id:sha(JSON.stringify([seed,index])).slice(0,12),index,label:r.label}]:[]);
  assert.deepEqual(mapping,eligible.sort((a,b)=>a.id.localeCompare(b.id)),'Anonymous card mapping changed');
  const covered=new Set(ledger.filter(e=>e.status==='OK').flatMap(e=>e.ids));
  const missing=new Set(mapping.filter(m=>!covered.has(m.id)).map(m=>m.index));
  pending.set(name,rows.filter((_,i)=>missing.has(i)));
  assert(summary.n===rows.length && summary.eligible===mapping.length && summary.pending===missing.size &&
    summary.reviewed===covered.size,'Blind summary mismatch');
  let start=Infinity,end=-Infinity;
  for (const e of ledger) {
    const at=stamp(e.at);
    assert(Number.isSafeInteger(e.ms) && e.ms>=0 && (!e.usage||e.usage.output<=160+220*e.ids.length));
    start=Math.min(start,at);
    end=Math.max(end,at+e.ms);
  }
  const cost=calls=>sum(calls.map(c=>c.usage??{}),'tokens');
  const failed=ledger.filter(e=>e.status!=='OK');
  return {group:'blind',started:new Date(start).toISOString(),estimatedEnd:new Date(end).toISOString(),
    elapsedMs:end-start,sourceSha:p.sourceSha,judgeSha:p.judgeSha,batchSize,maxAttempts,
    requestLimit:new Set(ledger.map(e=>e.batch)).size*maxAttempts,eligible:mapping.length,
    reviewed:covered.size,pending:missing.size,failedReviewCalls:failed.length,failedTokens:cost(failed),
    retryTokens:cost(ledger.filter(e=>e.attempt>1)),
    supplementalRequests:p.parent?ledger.length:0,supplementalTokens:p.parent?cost(ledger):0};
}

export function qualityLedger(preview=false) {
  const cache=summarizeCache(preview,'--quality');
  const inputs=new Map(),pending=new Map();
  const batches=[];
  for (const kind of ['interview','blind']) for (const item of cache.batches.filter(v=>v.kind===kind)) {
    const p=read(item,'plan.json');
    if (kind==='blind') {
      const review={name:item.name,plan:p,summary:read(item,'summary.json'),mapping:read(item,'mapping.json'),
        ledger:read(item,'ledger.jsonl')};
      batches.push({...item,...blindCharges(review,inputs,pending)});
    }
    else {
      const rows=item.files['runs.jsonl']?read(item,'runs.jsonl'):[];
      inputs.set(item.name,rows.filter(r=>r.round));
      batches.push({...item,...interview(item,p,rows)});
    }
  }
  const groups=Object.fromEntries(['pilots','formal','independent','blind']
    .map(name=>[name,subtotal(batches.filter(b=>b.group===name))]));
  const total=subtotal(batches);
  for (const k of keys) assert.equal(total[k],cache.total[k]);
  const frozen=batches.filter(b=>b.formal||b.independent);
  for (const k of ['artifact','runner']) assert(new Set(frozen.map(b=>b[k])).size<=1,'Changed frozen '+k);
  assert(new Set(batches.filter(b=>b.kind==='blind').map(b=>b.judgeSha)).size<=1,'Changed blind reviewer');
  const outstanding={};
  for (const name of ['blind-dev','blind-heldout','blind-new']) {
    const missing=name+'-missing';
    if (!preview) assert(pending.has(name) && (!pending.get(name).length||pending.has(missing)),'Incomplete '+name);
    if (pending.has(name)) outstanding[name]=(pending.get(missing)??pending.get(name)).length;
  }
  return {schema:'quality-ledger-v1',model:cache.model,groups,total,outstanding,batches};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,...extra]=process.argv.slice(2);
  assert(!extra.length && ['--preview','--write','--check'].includes(mode),'Use --preview, --write or --check');
  const report=qualityLedger(mode==='--preview');
  const file=join(home,'ledger.json'),text=JSON.stringify(report,null,2)+'\n';
  if (mode==='--write') writeFileSync(file,text,{flag:'wx'});
  if (mode==='--check') assert.equal(readFileSync(file,'utf8').replaceAll('\r\n','\n'),text);
  console.log(JSON.stringify({groups:report.groups,total:report.total,outstanding:report.outstanding},null,2));
}
