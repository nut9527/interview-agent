// 真实收费入口。只读取登记的合成题，复用项目 HTTP、Worker、MySQL 与一次性计量代理。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, appendFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { PROJECT_ROOT as root } from './dev.mjs';
import { sha, withStack } from './phase2-runtime.mjs';
import { client, fixture } from './phase2-session.mjs';
import { inspect } from './phase2-results.mjs';
import { cases as originalCases } from './behavior-cases.mjs';
import { diagnose } from './behavior-diagnostics.mjs';
import { packedBatch } from './study-fixtures.mjs';

const [confirm, version, mode, a, b, suffix = '1', build = version] = process.argv.slice(2);
const quality = confirm==='--real-quality';
const hybrid = confirm==='--real-hybrid';
const recovery = confirm==='--real-recovery' || hybrid;
const cache = quality || recovery || confirm==='--real-cache';
const layout=quality ? ({base:'hybrid',tuned:'quality'})[version]
  : hybrid ? 'hybrid' : recovery ? ({base:'legacy',candidate:'prefix',tuned:'recovery'})[version]
  : cache ? ({base:'legacy',candidate:'rules',tuned:'prefix'})[version] : undefined;
assert([version, 'verified'].includes(build) && (cache || confirm === '--real') && /^(base|tuned|candidate)$/.test(version) &&
  ['pairs','dialogues','repeat'].includes(mode) && /^[1-9]\d?$/.test(suffix),
  'node --use-system-ca scripts/behavior-run.mjs --real|--real-cache|--real-recovery|--real-hybrid|--real-quality base|candidate|tuned pairs|dialogues|repeat firstFamily lastFamily [batch] [build]');
const first = Number(a), last = Number(b);
const independent=quality && first===21 && last===30;
if (quality) assert(version!=='candidate' && (independent ? mode==='pairs' && suffix==='1'
  : suffix==='1' ? [1,11].includes(first) && last===first+9 : last<=10));
const transfer = recovery && first===21 && last===24;
if (hybrid) assert(version==='tuned' && suffix==='2' && (transfer ||
  ([1,11].includes(first) && last===first+9)));
if (transfer) assert(mode==='pairs' && version!=='candidate');
const cases = independent ? originalCases.concat((await import('./quality-holdout.mjs')).cases)
  : transfer ? originalCases.concat((await import('./cache-transfer.mjs')).cases) : originalCases;
const families = [...new Set(cases.map(c => c.family))];
assert(Number.isInteger(first) && Number.isInteger(last) && first > 0 && first <= last &&
  last <= families.length && last - first < 10);
const batch = [version, mode, first, last, suffix].join('-');
const selected = families.slice(first - 1,last);
const trial = cases.filter(c => selected.includes(c.family));
const candidate = mode === 'dialogues' ? (await import('./behavior-dialogues.mjs')).candidate : null;
const cacheFolder = quality ? 'quality-study' : recovery ? 'cache-recovery' : 'cache-study';
const archive = cache ? 'docs/evidence/'+cacheFolder : 'docs/evidence/behavior-study';
const home = join(root, archive);
await mkdir(home, {recursive:true});
assert.equal(await realpath(home),join(await realpath(root),archive));
const dir = join(home, batch);
assert(!packedBatch(home, batch), 'Batch already archived: ' + batch);
await mkdir(dir);
const dest = key => join(dir,key);
const save = (key, value) => writeFile(dest(key+'.json'), JSON.stringify(value,null,2)+'\n', {flag:'wx'});
// 不重写既有的批次。账本中的请求号用摘要代替，避免保存凭据、会话 ID 和原始提示。
let queue = Promise.resolve();
const add = (key, value) => queue = queue.then(() => appendFile(dest(key+'.jsonl'), JSON.stringify(value)+'\n'));
const formal=cache && selected.length===10 && version!=='candidate' && [1,11].includes(first) && suffix==='1';
const paired=formal || (quality && selected.length===10) || (hybrid && !transfer);
const slots = paired ? 5 : selected.length;
const limit = selected.length * (mode === 'pairs' ? 30 : mode === 'dialogues' ? 27 : 14);
const jar = 'backend/target/'+(hybrid?'cache-hybrid':cache?cacheFolder:'behavior-study-'+build)+'/zhizhida-backend-0.1.0-SNAPSHOT.jar';
process.env.PHASE2_JAR = jar;
const artifact = sha(await readFile(join(root,jar)));
const model = 'deepseek-flash';
const start = Date.now();
const completed = [], failures = [], configs = new Set();
let used = 0, requests = 0, unknown = 0;
const checks = {build,slots, limit, version, mode, first, last, batch, selected, artifact, model,
  fixture:sha(JSON.stringify(trial)), at:new Date(start).toISOString()};
const waves = paired ? [0,1].map(n=>selected.filter((_,i)=>i%2===(version==='tuned'?1-n:n))) : [selected];
if(cache) Object.assign(checks,{layout,formal,waves,tokenGuard:selected.length*145000,thinking:'disabled',
  runner:sha(await readFile(join(root,'scripts/behavior-run.mjs')))});
if (transfer || independent) checks.transfer=true;
if (independent) checks.independent=true;
if (hybrid) checks.hybrid=true;
if (candidate) checks.dialogues = sha(await readFile(join(root,'scripts/behavior-dialogues.mjs')));
await save('plan',checks);
async function onRecord(type,data) {
  if (type !== 'usage') return;
  if (data.kind === 'REPORTED') used += data.total_tokens;
  if (data.kind === 'RESERVED') requests++;
  if (data.kind === 'UNKNOWN') unknown++;
  await add('usage',{...data,attemptId:sha(data.attemptId),at:new Date().toISOString()});
}
let temp, calls;
async function processBatch(stack) {
  temp=stack.dir;
  if (quality) calls=stack.calls;
  const jobs = new Map();
  for (const family of selected) {
    const variants = trial.filter(c => c.family === family);
    const sample = variants[0];
    const previous=new Map();
    assert.equal(variants.length,6);
    let roundId, ordinal = 1;
    const user = await client(stack, async raw => {
      const {config,session,round,attempts} = raw;
      if(cache) assert.equal(config.claimBinding?.layout ?? 'LEGACY',layout.toUpperCase());
      const fingerprint = sha(JSON.stringify(config));
      if (!configs.has(fingerprint)) {
        configs.add(fingerprint);
        await add('config',{fingerprint, prompt:config.prompt, templateSha256:config.templateSha256,
          claimBinding:config.claimBinding, policy:config.policy, loopPolicy:config.loopPolicy,
          decisionProtocol:config.decisionProtocol, toolset:config.toolset, budget:config.budget});
      }
      const result = inspect(raw,undefined,variants);
      const out = {...result,version,mode,batch,family,split:sample.split,ordinal,round,
        fingerprint, allowed:attempts.find(t=>t.allowed)?.allowed,
        attempts:attempts.map(t=>({id:sha(t.id),status:t.status,code:t.code,phase:t.phase,
          ms:t.ms,cache:t.cache, tokens:t.tokens,initial:t.initial, revealed:t.revealed?.length}))};
      if (out.group === 'first') out.kind = variants.find(c=>c.id===out.label).kind;
      if (cache) {
        const seen=new Set();
        for (const [i,t] of attempts.entries()) {
          const info=out.attempts[i];
          const {requestPhase,backendUsage}=t;
          Object.assign(info,{requestPhase,backendUsage,systemSha:t.systemSha});
          // 仅比较相邻作答的同阶段首次请求，不落盘原始模型输入。
          if (!round || mode!=='dialogues' || seen.has(requestPhase) || !stack.calls.has(t.id)) continue;
          seen.add(requestPhase);
          const messages=stack.calls.get(t.id).messages;
          const prior=previous.get(requestPhase);
          if (prior?.round===round-1) {
            let common=0;
            while (common<messages.length && messages[common]===prior.messages[common]) common++;
            info.sharedMessageChars=common;
            info.sameSystem=prior.sha===t.systemSha;
          }
          previous.set(requestPhase,{round,sha:t.systemSha,messages});
        }
      }
      if (session && out.status === 'SUCCEEDED') {
        const questions = session.turns.filter(t=>t.speaker==='interviewer').map(t=>t.content);
        const answers = session.turns.filter(t=>t.speaker==='user').map(t=>t.content);
        if (!round) out.opening = questions[0];
        else {
          out.question = questions[round-1]; out.answer = answers[round-1];
          out.history = answers.slice(0,round-1).map((answer,i)=>({question:questions[i],answer}));
          const e = session.agent.evaluations.find(ev=>ev.round===round);
          out.claims = e.assessment.detail.items.filter(i=>i.status==='OBSERVED').map(i=>({
            dimension:i.dimension, status:i.claim.status, text:i.claim.claimText,
            quotes:i.citations.map(l=>e.assessment.detail.evidence.find(v=>v.evidenceId===l.evidenceId)?.quote)
          }));
        }
      }
      await add('runs',out);
      if (out.status === 'SUCCEEDED') completed.push(out.label);
    });
    const doc = await user.api('/api/knowledge/documents','POST',{title:sample.title,content:sample.material});
    jobs.set(family,async () => {
      const attempt = async (label,fn) => {
        if (!stack.live()) return;
        try {return await fn();}
        catch (e) {
          // 仅允许已记账的真实业务失败继续；实验输入或审计错误必须显式暴露。
          failures.push({label,type:e.recorded?'business':'environment',code:e.code ?? e.name});
          if (!e.recorded) throw e;
        }
      };
      let seed, branch;
      for (let n=1; n<=2 && !branch && stack.live(); n++) {
        branch = await attempt(family+'-seed',()=>fixture(stack,sample,user,doc,s=>{seed=s;}));
      }
      if (!branch) return;
      if (mode === 'dialogues') {
        const respond = candidate(family);
        const num = families.indexOf(family)+1;
        let session = seed;
        for (let round=1; round<=6 && session; round++) {
          const question = session.turns.filter(t=>t.speaker==='interviewer').at(-1).content;
          const answer = respond(question,round);
          assert.equal(typeof answer,'string');
          roundId = 'm'+num+'-main-'+round;
          session = await attempt(roundId,()=>user.run('/api/interviews/sessions/'+session.sessionId+'/answer-commands',
            {requestId:randomUUID(),expectedTurn:round,answer},roundId,sample));
        }
        return;
      }
      if (mode === 'repeat') {
        // 首轮样本是 pairs 的第 1 次，预先指定每族各补两次。三种主要边界按族轮换。
        const kind = ['wrong','shallow','conflict'][families.indexOf(family)%3];
        const c = variants.find(t=>t.kind===kind);
        for (ordinal=2;ordinal<=3;ordinal++) await attempt(c.id,()=>branch(c));
        return;
      }
      for (const c of variants) await attempt(c.id,()=>branch(c));
    });
  }
  for(const wave of waves) {
    const work = await Promise.allSettled(wave.map(f=>jobs.get(f)()));
    const problem=work.find(i=>i.status==='rejected');
    if(problem) throw problem.reason;
  }
}
try {
  const alternate=hybrid?first===11:quality && suffix!=='1'?mode!=='dialogues':cache && version==='tuned';
  await withStack(limit,processBatch,{slots,onRecord,promptLayout:layout,alternate,beforeSend(req,configured) {
    assert.equal(configured,model);
    assert.equal(req.model,model);
    assert(used < selected.length*145000 && !unknown,'Usage guard stopped');
  }});
} finally {
  await queue;
  await save('end',{ended:new Date().toISOString(),elapsedMs:Date.now()-start,completed:completed.length,
    failures,used,requests,unknown});
  console.log('Archived', batch, completed.length, 'successful commands,', failures.length, 'failed,', used, 'tokens');
  if (cache && temp && requests) await save('diagnostics',diagnose(batch,temp,home,calls));
}
