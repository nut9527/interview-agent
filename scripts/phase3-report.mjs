// 只归档题号、排名、坐标、散列与评分。临时材料和原始模型输出不属于公开结果。
import assert from 'node:assert/strict';
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_ROOT as root } from './dev.mjs';
import { evidenceOutput } from './evidence-output.mjs';
import { hash,historical,json,loadPool,verifyWindow,visible } from './phase3-pool.mjs';
import { summarizeAnswers,summarizeWindows } from './phase3-metrics.mjs';
import { grade } from './phase3-rubric.mjs';

const {dir,rows,chunks,env} = loadPool(process.argv[2]);
const rerank=json(join(dir,'rerank.json')), paired=json(join(dir,'paired.json'));
const extra=json(join(dir,'reranked.json'));
const neg=json(join(dir,'rerank-negative.json'));
assert.equal(neg.rows.length,11);
assert.equal(rerank.rows.length,140);
assert.deepEqual(extra.fingerprint,paired.fingerprint);
const keyed=new Map(rows.map(row=>[row.id,row]));
for (const item of [...rerank.rows,...neg.rows]) {
  const row=keyed.get(item.id);
  assert.deepEqual([...item.rankedIds].sort(),[...row.ranks.hybrid].sort());
  row.ranks.rerank=item.rankedIds;
  row.rerankMs=item.ms;
  row.overflow=item.overflow;
}

const ranking=rows.filter(r=>r.cohort!=='negative').map(({query,...r})=>r);
const windows=[];
for (const w of [...paired.windows,...extra.windows]) {
  const row=keyed.get(w.id);
  if (row.cohort==='negative') continue;
  const {nanos,...item}=verifyWindow(w,row,chunks);
  const [a,b,c]=row.nanos;
  const rankMs=(w.route==='bm25f'?a:w.route==='bge'?b:a+b+c)/1e6
    +(w.route==='rerank'?row.rerankMs:0);
  const ids=new Set(row.ranks[w.route]);
  let outsidePool=0,unseen=0,partial=0;
  row.labels.forEach((options,i)=>{
    if (item.hit[i]) return;
    if (!options.some(([id])=>ids.has(id))) outsidePool++;
    else if (!options.some(([id])=>w.spans.some(([k])=>id===k))) unseen++;
    else partial++;
  });
  windows.push({...item,cohort:row.cohort,rankMs,packMs:nanos/1e6,totalMs:rankMs+nanos/1e6,outsidePool,unseen,partial});
}
assert.equal(windows.length,6720);
const manifest=json(join(dir,'model.json'));
assert.equal(manifest.rubric,hash(readFileSync(join(root,'scripts/phase3-rubric.mjs'))));
const second=json(join(dir,'rerank-model.json'));
for (const key of ['params','system','rubric']) assert.deepEqual(second[key],manifest[key]);
manifest.order.push(...second.order);
const results=['replies.jsonl','rerank-replies.jsonl'].flatMap(name=>
  readFileSync(join(dir,name),'utf8').trim().split(/\r?\n/).map(JSON.parse));
const checked=results.map(({reply,...r})=>{
  const w=r.strategy==='rerank'
    ? extra.windows.find(w=>w.id===r.id && w.budget===r.budget && w.strategy==='prefix')
    : paired.windows.find(w=>w.id===r.id && w.route==='hybrid' && w.budget===r.budget && w.strategy===r.strategy);
  assert.equal(r.digest,w.digest);
  assert.equal(r.input+r.output,r.tokens);
  assert.equal(r.negative,keyed.get(r.id).cohort==='negative');
  assert.deepEqual(grade(r.id,reply,visible(w.spans,chunks),r.negative),r.checked);
  return {...r,hit:w.hit,replyHash:hash(JSON.stringify(reply))};
}).sort((a,b)=>a.key.localeCompare(b.key));
assert.equal(checked.length,420);
assert.equal(new Set(checked.map(r=>r.key)).size,420);
const files=['scripts/phase3-pack.mjs','scripts/phase3-pool.mjs','scripts/phase3-answers.mjs','scripts/phase3-metrics.mjs',
  'scripts/phase3-report.mjs','scripts/phase3-negative.mjs','scripts/phase3-rubric.mjs','scripts/phase3-rerank.py',
  'scripts/phase3-rerank-negative.py'];
const digests=Object.fromEntries(files.map(k=>[k,hash(readFileSync(join(root,k)))]));
const output=evidenceOutput('phase3-'+env.runId);
const summary={retrieval:summarizeWindows(windows),answers:summarizeAnswers(checked)};
mkdirSync(output);
const save=(name,data)=>writeFileSync(join(output,name+'.json'),JSON.stringify(data)+'\n',{flag:'wx'});
save('ranking',ranking);
save('windows',windows);
save('answers',checked);
save('manifest',{environment:env,fixtureSha256:historical.fixtureSha256,
  packing:paired.fingerprint,scripts:digests,reranker:rerank.model,negativeReranker:neg.model,answers:manifest});
writeFileSync(join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
console.log(output);
