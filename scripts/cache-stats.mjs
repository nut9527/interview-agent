// 离线核账。复用业务账本的预留、终态、逐命令对账和匿名评审关联校验。
// 输入 Token 加权，不平均单请求百分比。用量未知、缓存缺失、缓存矛盾、本地拒绝分别保留。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { reconcile } from './eval/interview/behavior/behavior-ledger.mjs';
import { unknownFamilies } from './behavior-dialogues.mjs';
import { hasStudyFile, readStudyFile, studyBatches } from './study-fixtures.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function archive(flag='') {
  if (flag==='--quality') return 'docs/evidence/quality-study';
  assert(flag==='' || flag==='--recovery','Expected optional --recovery or --quality');
  return flag==='--recovery' ? 'docs/evidence/cache-recovery' : 'docs/evidence/cache-study';
}
const sha = data => createHash('sha256').update(data).digest('hex');
const count = n => Number.isSafeInteger(n) && n >= 0;
const divide = (a,b) => b ? Number((a/b).toFixed(4)) : null;
const pct = (a,b) => divide(100*a,b);
const p95 = ms => ms.length ? ms.sort((a,b)=>a-b)[Math.ceil(ms.length*.95)-1] : null;
const groups = (rows,key,fn) => Object.fromEntries([...Map.groupBy(rows,key)]
  .sort(([a],[b])=>a<b?-1:a>b?1:0).map(([name,list])=>[name,fn(list)]));

function cacheStatus(input, hit, miss) {
  if ([hit,miss].some(n=>n!=null && !count(n))) return 'INVALID';
  if (hit == null || miss == null) return 'MISSING';
  return hit+miss===input ? 'REPORTED' : 'INVALID';
}

function receipt(event) {
  if (event.kind==='UNKNOWN') return null;
  const {prompt_tokens:input,completion_tokens:output,total_tokens:tokens,
    prompt_cache_hit_tokens:hit,prompt_cache_miss_tokens:miss} = event;
  const status = cacheStatus(input,hit,miss);
  return { input,output,tokens,cacheStatus:status, ...(status==='REPORTED' ? {hit,miss} : {}) };
}

function usage(calls) {
  const out={ requests:calls.length, reported:0, unknownUsage:0, input:0, output:0, tokens:0,
    cacheReported:0, cacheMissing:0, cacheInvalid:0, cacheHit:0, cacheMiss:0, cacheUnclassifiedInput:0 };
  for (const {u} of calls) {
    if (!u) { out.unknownUsage++; continue; }
    out.reported++;
    out.input+=u.input;
    out.output+=u.output;
    out.tokens+=u.tokens;
    if (u.cacheStatus==='REPORTED') {
      out.cacheReported++;
      out.cacheHit+=u.hit;
      out.cacheMiss+=u.miss;
    } else {
      out.cacheUnclassifiedInput+=u.input;
      if (u.cacheStatus==='MISSING') out.cacheMissing++;
      else out.cacheInvalid++;
    }
  }
  const classified=out.cacheHit+out.cacheMiss;
  assert.equal(classified+out.cacheUnclassifiedInput,out.input);
  // 输入覆盖率以已知输入为分母。用量完全未知时仅能计算请求覆盖率。
  return {...out, hitRatePct:pct(out.cacheHit,classified),
    requestCoveragePct:pct(out.cacheReported,out.requests), knownInputCoveragePct:pct(classified,out.input),
    p95RequestMs:p95(calls.map(c=>c.ms).filter(count))};
}

function auditBlind(batch) {
  const calls=batch.ledger.map(r=>{
    if (!r.usage) return {u:null,ms:r.ms};
    const u=r.usage;
    const status=u.cacheStatus ?? cacheStatus(u.input,u.hit,u.miss);
    assert(['REPORTED','MISSING','INVALID'].includes(status));
    if (status==='REPORTED') assert.equal(cacheStatus(u.input,u.hit,u.miss),status);
    else assert(u.hit==null && u.miss==null);
    return {u:{...u,cacheStatus:status},ms:r.ms};
  });
  const totals=usage(calls);
  for (const key of ['cacheReported','cacheMissing','cacheInvalid','cacheHit','cacheMiss','cacheUnclassifiedInput']) {
    if (key in batch.summary) assert.equal(batch.summary[key],totals[key], 'Review summary mismatch: '+key);
  }
  return calls;
}

function backendStatus(a,u) {
  const b=a.backendUsage;
  if (!b || b.status!=='REPORTED') return 'NO_TOTALS';
  assert(u && u.input===b.inputTokens && u.output===b.outputTokens && u.tokens===b.totalTokens,
    'Backend and provider usage disagree');
  if (!b.cacheStatus) return 'LEGACY';
  assert(['REPORTED','MISSING','INVALID'].includes(b.cacheStatus));
  if (b.cacheStatus==='REPORTED') {
    assert(u.cacheStatus==='REPORTED' && b.cacheHitTokens===u.hit && b.cacheMissTokens===u.miss,
      'Backend and provider cache disagree');
  } else assert(b.cacheHitTokens==null && b.cacheMissTokens==null);
  return b.cacheStatus;
}

function auditInterview(batch,diagnose) {
  const receipts=new Map();
  const rejects=new Map();
  if (diagnose && batch.end.requests) {
    assert.equal(batch.diagnostics?.batch,batch.name,'Missing or mismatched diagnostics');
    for (const e of batch.diagnostics.events) {
      assert(!rejects.has(e.attemptId),'Duplicate rejection');
      rejects.set(e.attemptId,e);
    }
  }
  for (const c of batch.config) if (batch.plan.layout && c.claimBinding) {
    assert.equal(c.claimBinding.layout??'LEGACY',batch.plan.layout.toUpperCase(),'Prompt layout mismatch');
  }
  // 异常拆分不污染总用量。只在传给旧核账器的内存副本中去掉无效拆分，保留原始文件摘要。
  const events=batch.usage.map(e=>{
    if (e.kind==='RESERVED') return e;
    const u=receipt(e);
    receipts.set(e.attemptId,{u,rawHit:e.prompt_cache_hit_tokens});
    if (!u || u.cacheStatus==='REPORTED') return e;
    return {...e,prompt_cache_hit_tokens:undefined,prompt_cache_miss_tokens:undefined};
  });
  const commands=[];
  const runs=batch.runs.map(r=>{
    assert(batch.plan.selected.includes(r.family) && ['dev','heldout'].includes(r.split));
    assert(count(r.round) && r.round<=6 && (r.group==='seed')===(r.round===0));
    const calls=[];
    const attempts=r.attempts.map((a,i)=>{
      const rec=receipts.get(a.id);
      if (!rec) return a; // 未出站的本地拒绝由 reconcile 校验。
      const {u,rawHit}=rec;
      assert.equal(a.cache??null,rawHit??null,'Receipt and run cache disagree');
      const phase=a.requestPhase;
      assert(['ACTION','FINAL','FINAL_REPAIR','ACTION_REPAIR'].includes(phase),'Missing request phase');
      const e=rejects.get(a.id);
      if (e) {
        assert(e.label===r.label && e.ordinal===r.ordinal && e.attempt===i+1 &&
          e.phase==='VALIDATE' && e.code==='MODEL_OUTPUT_INVALID' &&
          typeof e.repaired==='boolean' && phase===(e.repaired?'FINAL_REPAIR':'FINAL'),
          'Rejection and attempt disagree');
        rejects.delete(a.id);
      }
      calls.push({u,ms:a.ms,phase,rejection:e,backend:backendStatus(a,u),system:a.systemSha,
        shared:a.sharedMessageChars,sameSystem:a.sameSystem,round:r.round});
      return u && u.cacheStatus!=='REPORTED' ? {...a,cache:undefined} : a;
    });
    commands.push({row:r,calls});
    return {...r,attempts};
  });
  assert.equal(rejects.size,0,'Unlinked rejection');
  return {normalized:{...batch,usage:events,runs},commands};
}

const callsOf = commands => commands.flatMap(c=>c.calls);
const sumCalls = commands => usage(callsOf(commands));
function overlap(list) {
  return {pairs:list.length,sameSystem:list.filter(c=>c.sameSystem).length,
    meanSharedMessageChars:divide(list.reduce((n,c)=>n+c.shared,0),list.length)};
}

function cohort(sessions) {
  const commands=sessions.flatMap(s=>s.commands);
  const total=sumCalls(commands);
  // 与上轮首次同阶段请求比较，统计序列化 messages 的 UTF-16 公共前缀，不代替供应商 Token 回执。
  const shared=callsOf(commands).filter(c=>c.shared!=null);
  return {sessions:sessions.length, total, round:groups(commands,c=>c.row.round,sumCalls),
    sharedMessages:groups(shared,c=>c.phase,list=>({...overlap(list),round:groups(list,c=>c.round,overlap)})),
    missPerSession:total.requests===total.cacheReported ? divide(total.cacheMiss,sessions.length) : null};
}

function sessions(commands) {
  const multi=commands.filter(c=>c.row.mode==='dialogues');
  return [...Map.groupBy(multi,c=>c.row.batch+'/'+c.row.family).values()].map(group=>{
    const turns=group.filter(c=>c.row.group==='multi').map(c=>c.row);
    const seed=group.filter(c=>c.row.group==='seed').map(c=>c.row);
    assert.equal(turns.length+seed.length,group.length);
    const started=seed.some(r=>r.status==='SUCCEEDED');
    assert(turns.every((r,i)=>r.round===i+1),'Repeated or out-of-order dialogue turn');
    const previous=new Map();
    for (const c of callsOf(group)) {
      if (!c.round) continue;
      const prior=previous.get(c.phase);
      if (c.shared!=null || c.sameSystem!=null) {
        assert(count(c.shared) && prior?.round===c.round-1 && c.system && prior.system &&
          c.sameSystem===(c.system===prior.system),'Unmatched message prefix comparison');
      }
      if (prior?.round!==c.round) previous.set(c.phase,c);
    }
    const complete=started && turns.length===6 && turns.every(r=>r.status==='SUCCEEDED') &&
      turns.at(-1).action==='FINISH';
    return {family:group[0].row.family,started,complete,commands:group};
  });
}

function dialogues(commands,common) {
  const all=sessions(commands);
  const complete=all.filter(s=>s.complete);
  const result=cohort(all), {total}=result;
  const multi=all.flatMap(s=>s.commands).filter(c=>c.row.round);
  return {...result, started:all.filter(s=>s.started).length, completed:complete.length,
    completionPct:pct(complete.length,all.length),
    // 分子含未完成场和重试。缺少任一缓存回执时不把已知部分当作完整场均。
    missPerCompletion:total.cacheReported===total.requests ? divide(total.cacheMiss,complete.length) : null,
    tokensPerCompletion:!total.unknownUsage ? divide(total.tokens,complete.length) : null,
    p95AnswerMs:p95(multi.map(c=>c.row.ms).filter(count)),
    phaseByRound:groups(multi,c=>c.row.round,list=>groups(callsOf(list),a=>a.phase,usage)),
    completeOnly:cohort(complete),
    ...(common ? {commonComplete:cohort(complete.filter(s=>common.has(s.family)))} : {})};
}

function section(commands,common) {
  const calls=callsOf(commands);
  const repeatOpenings=[];
  const seeds=commands.filter(c=>c.row.group==='seed');
  for (const list of Map.groupBy(seeds,c=>c.row.batch+'/'+c.row.family).values()) repeatOpenings.push(...list.slice(1));
  // 同一命令的后续 ACTION 还可能用于工具往返等，不能一律视为失败重试。
  const laterActions=commands.flatMap(c=>c.calls.filter(a=>a.phase==='ACTION').slice(1));
  return {total:usage(calls), mode:groups(commands,c=>c.row.mode,sumCalls),
    split:groups(commands,c=>c.row.split,sumCalls),
    phase:groups(calls,c=>c.phase,usage), backend:groups(calls,c=>c.backend,list=>list.length),
    laterActions:usage(laterActions),
    group:groups(commands,c=>c.row.group,sumCalls),
    primary:sumCalls(commands.filter(c=>c.row.mode==='pairs' && c.row.group==='first')),
    repeatsOfOpening:sumCalls(repeatOpenings),
    failedCommands:sumCalls(commands.filter(c=>c.row.status!=='SUCCEEDED')),
    dialogues:dialogues(commands,common)};
}

// 固定分支与自然多轮的连续未知分开统计。未到第二答的情境不算该轮失败。
function unknownSecond(rows,mode) {
  const cohort=rows.filter(r=>r.mode===mode && (mode==='pairs' || unknownFamilies.includes(r.family)));
  const families=new Set(cohort.map(r=>r.family)).size;
  const second=cohort.filter(r=>r.round===2);
  assert.equal(new Set(second.map(r=>r.family)).size,second.length,'Duplicate second answer');
  for (const r of second) {
    assert(cohort.some(first=>first.family===r.family && first.round===1 && first.status==='SUCCEEDED' &&
      (mode==='dialogues' || (first.kind==='unanswered' && r.group==='second' && r.label===first.label+'-second'))),
      'Second answer without a matching first answer');
  }
  const committed=second.filter(r=>r.status==='SUCCEEDED');
  const advance=committed.filter(r=>r.action==='ADVANCE').length;
  const followUp=committed.filter(r=>r.action==='FOLLOW_UP').length;
  assert.equal(advance+followUp,committed.length,'Unexpected second action');
  return {families,attempted:second.length,notReached:families-second.length,advance,followUp,
    failed:second.length-committed.length,
    hasChoice:committed.filter(r=>r.allowed?.includes('ADVANCE') && r.allowed.includes('FOLLOW_UP')).length};
}

function recoveryMetrics(commands) {
  const rows=commands.map(c=>c.row);
  const primary=commands.filter(c=>c.row.mode==='pairs' && c.row.group==='first');
  const required=primary.filter(c=>c.row.need==='required');
  const search=t=>t.actor==='model' && t.tool==='search_knowledge' && t.execution==='EXECUTED';
  const executed=required.filter(c=>c.row.tools.some(search));
  const fetched=executed.filter(c=>c.row.tools.some(t=>search(t) && t.status==='FOUND' &&
    t.delivered===true && t.hiddenVisible===true));
  const sufficient=primary.filter(c=>c.row.need==='sufficient');
  const extra=sufficient.filter(c=>c.row.tools.some(t=>t.actor==='model' && t.execution==='EXECUTED'));
  const submissions=list=>({attempted:list.length,committed:list.filter(c=>c.row.status==='SUCCEEDED').length});
  const calls=callsOf(commands);
  const missing=a=>a?.rejection?.reason==='MISSING_FIELD' && a.rejection.fieldPath==='agentDecision.action';
  const events=calls.filter(missing), affected=commands.filter(c=>c.calls.some(missing));
  const counts=list=>({events:list.length,initial:list.filter(a=>a.phase==='FINAL').length,
    afterRepair:list.filter(a=>a.phase==='FINAL_REPAIR').length});
  const repair=a=>a.phase==='FINAL_REPAIR';
  // 只有同一命令内紧随首次缺字段拒绝的修复请求才归因于此。修复后再拒绝只算事件。
  const caused=affected.flatMap(c=>c.calls.filter((a,i)=>repair(a) &&
    c.calls[i-1]?.phase==='FINAL' && missing(c.calls[i-1])));
  return {
    commands:submissions(commands),primary:{...submissions(primary),
      matched:primary.filter(c=>c.row.status==='SUCCEEDED' && c.row.relationMatch===true).length,
      sufficient:sufficient.length,unnecessary:extra.length},
    search:{required:required.length,executed:executed.length,fetched:fetched.length,
      fetchedPct:pct(fetched.length,required.length),fetchedAndCommitted:fetched.filter(c=>c.row.status==='SUCCEEDED').length},
    validationRejected:calls.filter(a=>a.rejection).length,
    missingAction:{...counts(events),round:groups(events,a=>a.round,counts),commands:affected.length,
      failed:affected.filter(c=>c.row.status!=='SUCCEEDED').length,finalRepairs:usage(caused)},
    unknownSecond:{pairs:unknownSecond(rows,'pairs'),dialogues:unknownSecond(rows,'dialogues')},
    finalRepairs:usage(calls.filter(repair)),primaryFinalRepairs:usage(callsOf(primary).filter(repair)),
  };
}

// 每个对照独立计算完整场交集。同一个 LEGACY 情境可能只在其中一组进入交集。
function comparison(commands,recovery) {
  const completed={};
  for (const [version,list] of Map.groupBy(commands,c=>c.row.version)) {
    const all=sessions(list);
    assert.equal(new Set(all.map(s=>s.family)).size,all.length,'Duplicate formal dialogue');
    completed[version]=new Set(all.filter(s=>s.complete).map(s=>s.family));
  }
  const common=new Set([...(completed.base??[])].filter(f=>completed.tuned?.has(f)));
  const versions=groups(commands,c=>c.row.version,list=>{
    const result=section(list,common);
    if (recovery) result.recovery={...recoveryMetrics(list),split:groups(list,c=>c.row.split,recoveryMetrics)};
    return result;
  });
  return {versions,families:[...common].sort()};
}

// 质量对照的 hybrid 是基线布局，不是上一轮额外复用基线的补测批次。
function auditQualityPlans(batches) {
  const samples=new Map(), families=new Set();
  for (const {name,plan:p,runs} of batches) {
    if (name.startsWith('blind-')) continue;
    const {version,mode,first,last,selected,fixture}=p;
    const suffix=name.split('-').at(-1);
    assert(['base','tuned'].includes(version) && ['pairs','repeat','dialogues'].includes(mode) &&
      !p.hybrid && p.layout===(version==='base'?'hybrid':'quality'),'Wrong quality layout or mode');
    assert(/^[1-9]\d?$/.test(suffix) && name===[version,mode,first,last,suffix].join('-') &&
      count(first) && first>0 && count(last) && first<=last && selected.length===last-first+1 &&
      new Set(selected).size===selected.length,'Invalid quality batch');
    const independent=first===21 && last===30;
    const formal=suffix==='1' && !independent;
    assert(p.formal===formal && (p.transfer??false)===independent && (p.independent??false)===independent &&
      (independent ? mode==='pairs' && suffix==='1' : formal ? [1,11].includes(first) && last===first+9 : last<=10),
      'Wrong quality cohort');
    assert(runs.every(r=>r.split===(first<=10?'dev':'heldout')),'Wrong quality split');
    if (suffix!=='1') continue;
    if (samples.has(first)) {
      assert.deepEqual({selected,fixture},samples.get(first),'Quality sample mismatch');
    } else {
      assert(selected.every(f=>!families.has(f)),'Overlapping quality samples');
      selected.forEach(f=>families.add(f));
      samples.set(first,{selected,fixture});
    }
  }
}

export function cacheStudy(batches,{quality=false,recovery:historical=false}={}) {
  const recovery=historical || quality;
  if (quality) auditQualityPlans(batches);
  const formal=[], hybrid=[], pilots=[], transfer=[], blind=[], normalized=[], byName=new Map();
  const index=new Map(batches.map(b=>[b.name,b.plan])), pairedBase=new Set();
  for (const batch of batches) {
    if (batch.name.startsWith('blind-')) {
      const calls=auditBlind(batch);
      byName.set(batch.name,calls);
      blind.push(...calls);
      normalized.push(batch);
    } else {
      const result=auditInterview(batch,recovery);
      normalized.push(result.normalized);
      const {commands}=result;
      byName.set(batch.name,callsOf(commands));
      const {plan}=batch;
      if (recovery && plan.hybrid) {
        assert(plan.hybrid===true && plan.formal===false && plan.version==='tuned' && plan.layout==='hybrid',
          'Invalid hybrid plan');
        if (plan.transfer) transfer.push(...commands);
        else {
          // 预览时只比较已跑完的同模式、同题集批次。复用基线只影响比较，不能重复计费。
          const name=batch.name.replace(/^tuned-/,'base-').replace(/-2$/,'-1');
          const base=index.get(name);
          assert(base?.formal===true && base.version==='base' && base.mode===plan.mode &&
            base.fixture===plan.fixture && !pairedBase.has(name),'Missing or mismatched hybrid baseline');
          assert.deepEqual(base.selected,plan.selected,'Hybrid sample mismatch');
          pairedBase.add(name);
          hybrid.push(...commands);
        }
      } else if (plan.formal===true) {
        assert(['base','tuned'].includes(plan.version));
        formal.push(...commands);
      } else if (recovery && plan.transfer) transfer.push(...commands);
      else pilots.push(...commands);
    }
  }
  const ledger=reconcile(normalized);
  const main=comparison(formal,recovery);
  const supplement=hybrid.length && comparison([...formal.filter(c=>pairedBase.has(c.row.batch)),...hybrid],true);
  const layout=c=>index.get(c.row.batch).layout??c.row.version;
  const items=ledger.batches.map(b=>{
    const totals=usage(byName.get(b.name));
    for (const key of Object.keys(totals)) if (key in b) assert.equal(totals[key],b[key]);
    const p=index.get(b.name);
    return {name:b.name,kind:b.kind,...(b.kind==='interview' ?
      {formal:p.formal===true,...(p.hybrid ? {hybrid:true} : {}),...(quality && p.independent ? {independent:true} : {}),
        version:p.version,layout:p.layout,mode:p.mode,
        artifact:p.artifact,linkageSha256:b.linkageSha256,limit:p.limit,blocked:b.blocked} :
      {sources:b.sources,retries:b.retries}), ...totals,files:b.files};
  });
  const interviews=callsOf([...formal,...pilots,...transfer,...hybrid]);
  assert.equal(interviews.length,ledger.interview.requests,'Interview request count mismatch');
  const extraStudy=list=>({...section(list), recovery:recoveryMetrics(list)});
  return {schema:'cache-study-v1', model:ledger.model, blocked:ledger.total.blocked,
    total:usage([...interviews,...blind]),interview:usage(interviews),blind:usage(blind),
    // 修复试跑包含多次调整，同名布局按批次分别记账。全新题单列，不扩大原对照分母。
    pilots:recovery ? groups(pilots,c=>c.row.batch,extraStudy) : groups(pilots,layout,list=>section(list)),
    ...(transfer.length ? {transfer:groups(transfer,c=>index.get(c.row.batch).hybrid?'hybrid':c.row.version,extraStudy)} : {}),
    formal:main.versions,commonFamilies:main.families,
    ...(supplement ? {hybrid:supplement.versions,hybridCommonFamilies:supplement.families} : {}),
    batches:items};
}

function readBatch(home,name) {
  const dir=join(home,name),files={};
  if (!hasStudyFile(join(dir,name.startsWith('blind-')?'summary.json':'end.json'))) return null;
  function read(file,optional=false) {
    const path=join(dir,file);
    if (optional && !hasStudyFile(path)) return [];
    const text=readStudyFile(path).replaceAll('\r\n','\n');
    files[file]=sha(text);
    return file.endsWith('.jsonl') ? text.split('\n').filter(Boolean).map(l=>JSON.parse(l)) : JSON.parse(text);
  }
  const plan=read('plan.json');
  if(name.startsWith('blind-')) return {name,files,plan,summary:read('summary.json'),mapping:read('mapping.json'),
    ledger:read('ledger.jsonl',true)};
  const end=read('end.json');
  if (end.requests && !hasStudyFile(join(dir,'diagnostics.json'))) return null;
  const diagnostics=end.requests ? read('diagnostics.json') : null;
  if (end.requests) assert.equal(diagnostics.batch,name);
  return {name,files,plan,end,diagnostics,config:read('config.jsonl',!end.requests),runs:read('runs.jsonl',!end.requests),
    usage:read('usage.jsonl',!end.requests)};
}

function readStudy(preview,flag,reference=false) {
  const recovery=flag==='--recovery',quality=flag==='--quality';
  const home=join(root,archive(flag));
  assert.equal(realpathSync(home),join(realpathSync(root),archive(flag)));
  const all=studyBatches(home);
  const batches=all.map(name=>readBatch(home,name)).filter(Boolean);
  if (batches.length!==all.length) {
    const pending=all.filter(n=>!batches.some(b=>b.name===n)).join(', ');
    assert(preview,'Incomplete batches: '+pending);
    console.error('Preview excludes unfinished batches:',pending);
  }
  assert(batches.length,'No completed cache study batches');
  if (recovery) for (const {plan} of batches) {
    if (plan.formal===true) assert.equal(plan.layout,plan.version==='base'?'legacy':'recovery','Wrong formal layout');
  }
  const report=cacheStudy(batches,{quality,recovery:recovery || reference});
  if (quality && !preview) {
    // 已校验编号、模式、版本和批次唯一性。正式对照每版 2 个分组 × 3 种模式，独立题每版仅首答批。
    assert.equal(report.batches.filter(b=>b.formal).length,12,'Incomplete quality comparison');
    assert.equal(report.batches.filter(b=>b.independent).length,2,'Incomplete independent comparison');
  }
  if (!preview) assert.deepEqual(studyBatches(home),all,'Batch inventory changed during audit');
  return report;
}

export function summarizeCache(preview=false,flag='') {
  return readStudy(preview,flag);
}

// 仅读历史档案，使用相同指标作参照，不写回旧版 cache-stats.json。
export const summarizeCacheReference=()=>readStudy(false,'',true);

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,flag]=process.argv.slice(2);
  assert(['--write','--check','--preview'].includes(mode) && process.argv.length<=4,
    'Use --write|--check|--preview [--recovery|--quality]');
  const result=summarizeCache(mode==='--preview',flag);
  const file=join(root,archive(flag),'cache-stats.json');
  if(mode==='--write') writeFileSync(file,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  if(mode==='--check') assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),result);
  for (const [kind,sections] of [['pilot',result.pilots],['formal',result.formal],
    ['hybrid',result.hybrid??{}],['transfer',result.transfer??{}]]) {
    for (const [name,r] of Object.entries(sections)) {
      const d=r.dialogues;
      console.log(kind,name,'requests',r.total.requests,'hit %',r.total.hitRatePct,'complete',
        d.completed+'/'+d.sessions,'miss per complete',d.missPerCompletion,
        'completed round 6 hit %',d.completeOnly.round[6]?.hitRatePct??null);
      if (r.recovery) {
        const {primary,search,missingAction,unknownSecond:{pairs}}=r.recovery;
        console.log('first submitted',primary.committed+'/'+primary.attempted,'fetched',search.fetched+'/'+search.required,
          'missing action',missingAction.events,'advance on second unknown',pairs.advance+'/'+pairs.families);
      }
    }
  }
  console.log(JSON.stringify({batches:result.batches.length,...result.total}));
}
