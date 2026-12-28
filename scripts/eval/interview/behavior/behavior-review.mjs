// 一次批量盲评独立于面试请求。开发阶段与最终比较分开，留出题两个版本混排。
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync, appendFileSync, realpathSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT as root, parseEnv } from '../../../dev.mjs';
import { replayProvider } from '../../../generate-branch-replay.mjs';
import { cases } from '../../../behavior-cases.mjs';
import { sha } from '../../../phase2-runtime.mjs';
import { judgeBehavior, auditBehavior } from './behavior-judge.mjs';
import { packedBatch, readStudyFile } from '../../../study-fixtures.mjs';

export const home = join(root,'docs/evidence/behavior-study');
export const cacheHome = join(root,'docs/evidence/cache-study');
export const recoveryHome = join(root,'docs/evidence/cache-recovery');
export const qualityHome = join(root,'docs/evidence/quality-study');
const read = readStudyFile;
export const lines = f=>read(f).split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s));
const readJSON = f=>JSON.parse(read(f));
const print = (file,x)=>writeFileSync(file,JSON.stringify(x,null,2)+'\n',{flag:'wx'});
const batchName = /^(base|tuned|candidate)-(pairs|repeat|dialogues)-\d{1,2}-\d{1,2}-\d{1,2}$/;
const name = /^blind-[a-z0-9-]{1,40}$/;
function prepare(batches, parent, base, fixtures) {
  assert([home,cacheHome,recoveryHome,qualityHome].includes(base));
  if (parent) {
    assert(!batches.length && !parent.endsWith('-missing'));
    return archived(parent,base,fixtures).rows.filter(r => r.status === 'SUCCEEDED' && r.next && !r.review);
  }
  assert(batches.length && batches.length<=12 && new Set(batches).size===batches.length);
  const rows = [];
  for (const batch of batches) {
    assert(batchName.test(batch));
    const dir=join(base,batch);
    const p=readJSON(join(dir,'plan.json'));
    const end=readJSON(join(dir,'end.json'));
    const samples = fixtures.filter(c=>p.selected.includes(c.family));
    assert.equal(sha(JSON.stringify(samples)),p.fixture);
    assert.equal(end.unknown,0);
    assert(!end.failures.some(f=>f.type!=='business'));
    for (const row of lines(join(dir,'runs.jsonl'))) {
      assert(row.batch===batch && p.selected.includes(row.family));
      if (!row.round) continue;
      const {resume,material}=samples.find(c=>c.family===row.family);
      rows.push({...row,resume,material});
    }
  }
  return rows;
}
export function archived(study,base=home,fixtures=cases) {
  assert(name.test(study));
  const dir=join(base,study);
  const {batches,options,sourceSha,parent}=readJSON(join(dir,'plan.json'));
  const rows=prepare(batches,parent,base,fixtures);
  assert.equal(sha(JSON.stringify(rows)),sourceSha);
  const result=auditBehavior(rows,{...options,ledger:lines(join(dir,'ledger.jsonl'))});
  assert.deepEqual(result.summary,readJSON(join(dir,'summary.json')));
  assert.deepEqual(result.mapping,readJSON(join(dir,'mapping.json')));
  return result;
}
export async function evaluate(study,batches,base=home,fixtures=cases) {
  assert(name.test(study));
  assert(!packedBatch(base, study), 'Review already archived: ' + study);
  const {key,model}=replayProvider(parseEnv(readFileSync(join(root,'.env'),'utf8')));
  assert.equal(model,'deepseek-flash');
  const parent = study.endsWith('-missing') ? study.slice(0,-8) : undefined;
  const rows=prepare(batches,parent,base,fixtures);
  assert(rows.length && rows.length<=500);
  const dir=join(base,study);
  const options={batchSize:parent ? 1 : 4,maxAttempts:2,seed:parent ? 'zhizhida-single' : 'zhizhida-ask-1'};
  const plan={model,batches,...(parent ? {parent}:{}),options,sourceSha:sha(JSON.stringify(rows)),
    judgeSha:sha(read(join(root,'scripts/eval/interview/behavior/behavior-judge.mjs')))};
  const path=join(dir,'plan.json');
  const expected=join(realpathSync(root),'docs/evidence',basename(base));
  assert.equal(realpathSync(base),expected);
  if(!existsSync(dir))mkdirSync(dir);
  assert.equal(realpathSync(dir),join(expected,study));
  if(existsSync(path))assert.deepEqual(readJSON(path),plan);
  else print(path,plan);
  const book=join(dir,'ledger.jsonl');
  const ledger=existsSync(book)?lines(book):[];
  const onAttempt=e=>appendFileSync(book,JSON.stringify(e)+'\n');
  const request=async body=>{
    const res=await fetch('https://api.deepseek.com/chat/completions',{method:'POST',redirect:'error',
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify({...body,model,thinking:{type:'disabled'},stream:false}),
      signal:AbortSignal.timeout(30000)});
    if(!res.ok)throw new Error('Blind judge HTTP '+res.status);
    return res.json();
  };
  const result=await judgeBehavior(rows,{...options,concurrency:6,ledger,onAttempt,request});
  for(const [file,obj] of [['mapping',result.mapping],['summary',result.summary]]) {
    const dest=join(dir,file+'.json');
    if(!existsSync(dest))print(dest,obj);
    else assert.deepEqual(readJSON(dest),obj);
  }
  console.log(study,JSON.stringify(result.summary));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [mode,study,...batches]=process.argv.slice(2);
  if(mode==='--audit')console.log(archived(study).summary);
  else if(mode==='--real')await evaluate(study,batches);
  else throw new Error('Use --audit blind-name or --real blind-name batch ...');
}
