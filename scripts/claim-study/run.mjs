import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { parseEnv } from '../dev.mjs';
import { replayProvider } from '../generate-branch-replay.mjs';
import { bridge, compile, dir, freeze, ledgerPath, load, save } from './bridge.mjs';
import { families, sha } from './cases.mjs';

const topics = families();
const mode = process.argv[2];
const names = ['dev-v1','dev-v2','test-1','test-2','repeat','generate'];
const selection = '你在复核一份面试评价草稿。只从候选句中挑选能由回答与规则共同支持的句子。不得把自述当实际效果，禁止引用其他事实。只输出 JSON 对象，属性 selected 是所选编号的数组，允许为空。每个编号最多选一次。';
const rendering = '根据输入的已选评价，作为最终生成步骤逐条写成简洁的面试评价，保留各句事实、主语、条件、时序和证据强度，不得增加事实。只返回 JSON 对象，属性 items 是数组，每项只有 id 和 text，逐一对应原编号。';
const ledger = ledgerPath;
const registered = {
  families:27,claims:162,dev:48,heldout:114,
  model:'deepseek-flash',thinking:'disabled',response_format:'json_object',temperature:'PROVIDER_DEFAULT',
  design:'8 个开发情境先诊断，冻结改动后在剩余 19 个情境交错比较两版。额外重复首个留出情境两次。每组 6 条命题打乱后再做选择和自由表述，每条选择在 Java 独立观察中绑定 C1。',
  primary:'留出集按三分类完全一致计分，输出无效计失败。另报不支持及矛盾检出、误报、用量和最近秩耗时。正向判定若输出失败不视为被检出。',
  scope:'合成反事实压力测试。负例比例受配额控制，不估计线上错误率。仅做离线复核，模型没有工具、用户身份、历史会话或标签。',
  selection,rendering,
  topicsSha256:sha(JSON.stringify(topics)),repeatFamily:'f09',parallelism:5,
  limit:{calls:440,tokens:800000,unit:'provider input + output',maxOutput:1600},
};

function readRows() {
  return existsSync(ledger) ? readFileSync(ledger,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}
function book(row) {appendFileSync(ledger, JSON.stringify({at:new Date().toISOString(),...row})+'\n',{flush:true});}
const body = (system,user) => ({
  model:registered.model,messages:[{role:'system',content:system},{role:'user',content:user}],
  stream:false,thinking:{type:'disabled'},response_format:{type:'json_object'},max_tokens:registered.limit.maxOutput,
});
function archiveVersion(label) {
  assert(!process.env.CLAIM_STUDY_REPLAY);
  const baseline = existsSync(dir+'v1.json');
  const spec = freeze();
  assert.equal(spec.policy,'interview-shadow-'+label);
  if (!baseline) {
    assert.equal(label,'v1');
    mkdirSync(dir,{recursive:true});
    save('design',registered);
  } else {
    assert.equal(label,'v2');
    assert.deepEqual(registered,load('design'));
    assert.equal(load('v1').responsesSha256,spec.responsesSha256);
    assert.equal(readRows().filter(r=>r.kind==='reported' && r.batch==='dev-v1').length,48);
  }
  save(label,{...spec,at:new Date().toISOString()});
  console.log(label,spec.topicsSha256,spec.responsesSha256);
}

async function run() {
  assert(names.includes(mode) && process.argv[3]==='--real' && process.argv.length===4);
  assert.deepEqual(registered,load('design'));
  const log = readRows();
  const started = log.filter(r=>r.kind==='reserved');
  const completed = log.filter(r=>r.kind==='reported');
  assert(started.length===completed.length && started.every(r=>completed.some(c=>c.id===r.id)), 'unconfirmed usage');
  let n=started.length,spent=completed.reduce((s,r)=>s+r.tokens,0),pending=0,stop=false;
  const known = new Map(completed.map(r=>[r.id,r]));
  if (existsSync(dir+'results.json')) {
    assert(process.env.CLAIM_STUDY_REPLAY, 'Set a new CLAIM_STUDY_REPLAY tag to avoid changing archived results');
    compile();
  }
  const {model,key} = replayProvider(parseEnv(readFileSync('.env','utf8')));
  assert.equal(model,registered.model);
  const versions = {v1:load('v1')};
  if (mode!=='dev-v1' || existsSync(dir+'v2.json')) versions.v2=load('v2');
  const entries = bridge(topics);
  const fixed = new Map(entries.rows.map(r=>[r.key,r.body]));
  assert.equal(sha(JSON.stringify(entries.rows)),versions.v1.responsesSha256);
  const frozen = versions.v2 || versions.v1;
  assert.equal(entries.policy,frozen.policy);
  assert.equal(entries.system,frozen.system);
  const tasks=[];
  const startedAt = performance.now();
  const pause = () => stop || performance.now()-startedAt>210000;
  async function invoke(id,task,settings,payload) {
    const bytes = JSON.stringify(payload);
    const fingerprint = sha(bytes);
    if (known.has(id)) {
      const stored=started.find(r=>r.id===id);
      assert.equal(stored.fingerprint,fingerprint);
      return known.get(id);
    }
    if (pause()) return null;
    const reserve = Buffer.byteLength(bytes) + registered.limit.maxOutput + 256;
    assert(n<registered.limit.calls && spent+pending+reserve<=registered.limit.tokens);
    n++;
    pending+=reserve;
    book({kind:'reserved',id,batch:mode,task,...settings,model,fingerprint,reserve});
    const at=performance.now();
    let data,http;
    try {
      const res = await fetch('https://api.deepseek.com/chat/completions',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','X-Client-Request-Id':'claim-'+id},
        body:bytes,
      });
      http=res.status;
      if (!res.ok) throw Error('HTTP');
      const raw = await res.text();
      assert(raw.length<1000000 && !raw.includes(key));
      data=JSON.parse(raw);
      const u=data.usage;
      assert([u.prompt_tokens,u.completion_tokens,u.total_tokens].every(x=>Number.isInteger(x)&&x>=0));
      assert.equal(u.prompt_tokens+u.completion_tokens,u.total_tokens);
    } catch (e) {
      stop=true;
      book({kind:'unknown',id,batch:mode,http,error:e.cause?.code || e.name,ms:Math.round(performance.now()-at)});
      console.log('unconfirmed',id,http,e.cause?.code || e.name);
      return null;
    }
    const u=data.usage,c=data.choices?.[0];
    const result={kind:'reported',id,batch:mode,ms:Math.round(performance.now()-at),http,
      input:u.prompt_tokens,output:u.completion_tokens,tokens:u.total_tokens,cached:u.prompt_cache_hit_tokens,
      providerModel:data.model,finish:c?.finish_reason,content:c?.message?.content??''};
    book(result);
    pending-=reserve;
    spent+=u.total_tokens;
    known.set(id,result);
    if (known.size%15===0) console.log(mode,known.size,'reported, tokens',spent);
    return result;
  }
  if (mode==='generate') {
    for (const t of topics) tasks.push(async()=>{
      const options=t.claims.map((c,i)=>({id:'C'+(i+1),text:c.claim}));
      const choice=await invoke(t.id+'-select','select',{family:t.id},body(selection,JSON.stringify({answer:t.answer,rule:t.rule,options})));
      if (!choice) return;
      let ids;
      try { ids = JSON.parse(choice.content).selected; } catch {return;}
      if (!Array.isArray(ids) || ids.length===0 || new Set(ids).size!==ids.length ||
          !ids.every(k=>options.some(o=>o.id===k))) return;
      await invoke(t.id+'-render','render',{family:t.id},body(rendering,JSON.stringify(options.filter(k=>ids.includes(k.id)))));
    });
  } else {
    const dev=mode.startsWith('dev');
    const repeat=mode==='repeat';
    for (const [index,t] of topics.entries()) {
      if (dev && t.split!=='dev' || repeat && t.id!==registered.repeatFamily ||
          mode==='test-1' && (index<8 || index>=18) || mode==='test-2' && index<18) continue;
      for (const c of t.claims) for (const round of (repeat?[2,3]:[1])) {
        const order = dev ? [mode.slice(-2)] : Number.parseInt(c.key.at(0),16)%2?['v1','v2']:['v2','v1'];
        tasks.push(async()=>{
          for (const v of order) {
            await invoke(c.key+'-'+v+'-'+round,'review',{family:t.id,key:c.key,version:v,round},body(versions[v].system,fixed.get(c.key)));
          }
        });
      }
    }
  }
  let next=0;
  await Promise.all(Array.from({length:registered.parallelism},async()=>{
    while (!pause()&&next<tasks.length) await tasks[next++]();
  }));
  console.log({mode,next,tasks:tasks.length,reported:known.size,tokens:spent,stop,elapsed:Math.round(performance.now()-startedAt)});
  if (pause()) process.exitCode=2;
}
if (['v1','v2'].includes(mode)) archiveVersion(mode);
else await run();
