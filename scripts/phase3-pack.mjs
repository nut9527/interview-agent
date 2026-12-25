import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join, sep } from 'node:path';
import { PROJECT_ROOT as root, capture, findExecutable } from './dev.mjs';
import { hash, json, loadPool, verifyWindow } from './phase3-pool.mjs';

const {dir,rows,chunks} = loadPool(process.argv[2]);
const re = process.argv[3] === '--rerank';
assert.equal(process.argv.length,re ? 4 : 3);
const classes = join(dir,'classes');
await mkdir(classes,{recursive:true});
const jars = (await readFile(join(dir,'backend.txt'),'utf8')).trim().split(delimiter);
assert(jars.every(p=>p.startsWith(join(root,'.m2','repository')+sep) && p.endsWith('.jar') && !/["\r\n]/.test(p)));
const cp = [classes,...jars].join(delimiter).replaceAll('\\','/');
const opts = join(dir,'cp.args');
await writeFile(opts,'-cp "' + cp + '"\n');
const module = 'java/cn/edu/whu/zhizhida/';
const sources = ['main/' + module + 'common/UserInputException.java',
  ...['api/KnowledgeDocument','domain/KnowledgeText'].map(s=>'main/'+module+'knowledge/'+s+'.java'),
  ...['TokenBudgetContext','EvidenceWindow','ParagraphWindow','Phase3Packing'].map(s=>'test/'+module+'knowledge/'+s+'.java')]
  .map(p=>'backend/src/'+p);
const fingerprint = Object.fromEntries(await Promise.all(sources.map(async p=>[p,hash(await readFile(p))])));
async function execute(name, args) {
  const env = {...process.env,TMP:dir,TEMP:dir,TMPDIR:dir};
  for (let i = 1; i <= 2; i++) {
    try {
      const result = await capture(findExecutable(name),args,{env,timeout:290000});
      if (result.code !== 0) throw new Error(result.output.slice(-1400));
      console.log(result.output.trim());
      return;
    } catch (e) {
      if (i === 2 || !e.message.includes('超时')) throw e;
    }
  }
}
await execute('javac',['-J-XX:-UsePerfData','-proc:none','-encoding','UTF-8','@'+opts,'-d',classes,...sources]);
const order = new Map();
if (re) {
  for (const name of ['rerank.json','rerank-negative.json'])
    for (const r of json(join(dir,name)).rows) order.set(r.id,r.rankedIds);
  assert.equal(order.size,151);
}
const input = [];
for (const {id,query,cohort,ranks} of rows) {
  if (re) {
    const rerank = order.get(id);
    assert.deepEqual([...rerank].sort(),[...ranks.hybrid].sort());
    ranks.rerank = rerank;
    input.push({id,query,ranks:{rerank}});
  } else input.push({id,query,ranks:cohort === 'negative' ? {hybrid:ranks.hybrid} : ranks});
}
const src = join(dir,'input.json'), dst = join(dir,'windows.json');
await writeFile(src,JSON.stringify({chunks,rows:input}));
await execute('java',['-XX:-UsePerfData','-Djava.io.tmpdir='+dir,'-Xmx2g','@'+opts,
  'cn.edu.whu.zhizhida.knowledge.Phase3Packing',src,dst]);
const windows = json(dst).map(w=>verifyWindow(w,rows.find(r=>r.id===w.id),chunks));
assert.equal(windows.length,(re?151:431)*12);
const result = {fingerprint,windows};
await writeFile(join(dir,re?'reranked.json':'paired.json'),JSON.stringify(result),{flag:'wx'});
console.log('Checked',windows.length,'windows against the same candidates.');
