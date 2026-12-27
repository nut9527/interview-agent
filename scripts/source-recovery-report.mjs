// 上轮实际 MCP 响应作为 151 题基线。本轮重建的两套旧排序必须先逐条复现全部响应摘要。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compare, locateQuotes, totals } from './source-check-report.mjs';
import { readBaseline } from './source-check-baseline.mjs';

const root = fileURLToPath(new URL('..',import.meta.url));
const file = name => join(root,'docs','evidence',name+'.json');
const load = path => JSON.parse(readFileSync(path,'utf8'));
const digest = text => createHash('sha256').update(text).digest('hex');
const modes = ['hybrid','bm25f'];
const extra = modes.map(x=>'independent-'+x);
const prior = load(file('source-check'));
const oldDigest = digest(JSON.stringify(prior));
const holdout=load(join(root,'scripts','answerability-holdout.json'));
const holdoutSha=digest(JSON.stringify(holdout.cases));
assert.equal(holdoutSha,'69ee4730e80daad82f7d9fd7fb8f07a6a6b6b4370632b6658732d6c04c869f89');
const targets=holdout.cases.map(q=>[q.id,digest(JSON.stringify(q.expected))]);

function paths(tag) {
  assert(/^source-check-[\w-]{6}$/.test(tag));
  const work=join(root,'.runtime',tag);
  assert.equal(realpathSync(work),join(realpathSync(root),'.runtime',tag));
  const session=load(join(work,'session.json'));
  assert(session.recovery && session.corpus.sha256===prior.corpus.sha256 && session.counts===prior.counts);
  return { session, out:name=>load(join(work,'out',name+'.json')) };
}

export function verifyPrior(pool,baseline=prior.after) {
  const docs = new Map(pool.docs.map(d=>[d.id,d]));
  const byId = new Map(pool.cases.map(q=>[q.id,q]));
  assert.equal(docs.size,508);
  assert.equal(byId.size,151);
  for (const mode of modes) {
    const group=baseline.groups.find(g=>g.phase===mode);
    for (const row of group.rows) {
      assert(!row.error && row.route===mode);
      const q=byId.get(row.id);
      const sorted=q.old[mode].filter(s=>s.pass && s.rank<=3).sort((a,b)=>a.rank-b.rank);
      const refs=sorted.map(s=>{
        const {title,url}=docs.get(s.doc);
        return {title,url,summary:s.summary};
      });
      assert.equal(digest(JSON.stringify(refs)),row.responseDigest,'Previous MCP response changed '+row.id);
      const docIds=[...new Set(q.gold.map(g=>g.doc))];
      assert.deepEqual(docIds.map(id=>q.old[mode].find(d=>d.doc===id)?.rank??0),row.gold.map(g=>g.rank));
    }
  }
  assert.deepEqual(locateQuotes(pool,baseline.groups),baseline.quoteStages);
  return 302;
}

// 题内来源从 1 编号。引用终态按实际可见优先，再区分召回、来源筛选和摘要。
export function traceQuotes(pool, groups, visible) {
  const byId = new Map(pool.cases.map(q=>[q.id,q]));
  const result={};
  for (const mode of modes) {
    const bins={outside:[], filtered:[], belowTop3:[], failed:[], excerpt:[], visible:[]};
    for (const row of groups.find(g=>g.phase===mode).rows) {
      const q=byId.get(row.id);
      const ids=[...new Set(q.gold.map(g=>g.doc))];
      q.gold.forEach((g,i)=>{
        const key=q.id+'#'+(i+1), source=row.gold[ids.indexOf(g.doc)];
        const present=q[row.route].some(h=>h.doc===g.doc && h.content.includes(g.text));
        if (visible[mode].includes(key)) {
          assert(source.delivered);
          bins.visible.push(key);
        } else if (!present) bins.outside.push(key);
        else if (!source.rank) bins.filtered.push(key);
        else if (source.rank>3) bins.belowTop3.push(key);
        else if (row.error) bins.failed.push(key);
        else bins.excerpt.push(key);
      });
    }
    assert.deepEqual(bins.visible,visible[mode]);
    result[mode]=bins;
  }
  return result;
}

// 旧、新混合池由两次真实检索独立得到。归档只保留变动题号与块/来源数量。
export function changes(previous, current, groups) {
  const before=new Map(previous.cases.map(q=>[q.id,q.hybrid]));
  const rows=new Map(groups.find(g=>g.phase==='hybrid').rows.map(r=>[r.id,r]));
  const deltas=[];
  for (const q of current.cases) {
    if (rows.get(q.id).route!=='hybrid') continue;
    const a=before.get(q.id), b=q.hybrid;
    if (a.length===b.length && a.every((h,i)=>h.chunk===b[i].chunk)) continue;
    const diff=(x,y,key)=>[...new Set(x.map(h=>h[key]))].filter(s=>!y.some(h=>h[key]===s)).length;
    deltas.push({id:q.id,newBlocks:diff(b,a,'chunk'),lostBlocks:diff(a,b,'chunk'),
      newSources:diff(b,a,'doc'),lostSources:diff(a,b,'doc')});
  }
  return deltas;
}

function collect(tag) {
  const {session,out}=paths(tag);
  const {corpus,counts,javaVersion,imageId,pgImage,node,modelArtifact}=session;
  const previous=out('pool'), current=out('after-pool');
  const baselineMatched=verifyPrior(previous);
  const data={corpus,counts,javaVersion,imageId,pgImage,node,modelArtifact,oldDigest,baselineMatched,holdoutSha,targets};
  for (const name of ['before','after']) {
    const baseline=name==='before';
    const hashes=Object.fromEntries(Object.entries(out(name+'-hashes')).map(([k,v])=>[k.split('/').at(-1),v]));
    assert.equal(hashes['answerability-holdout.json'],holdoutSha);
    assert(Object.keys(hashes).every(n=>/^[\w.-]+$/.test(n)) && Object.values(hashes).every(s=>/^[a-f0-9]{64}$/.test(s)));
    if (baseline) for(const {file,sha} of readBaseline(true)) assert.equal(hashes[file],sha);
    const groups=(baseline?modes:[...modes,'lock']).flatMap(m=>out(name+'-'+m));
    for(const phase of extra) {
      const list=groups.find(g=>g.phase===phase).rows;
      assert.deepEqual(list.map(r=>[r.id,r.gold.length]),holdout.cases.map(q=>[q.id,q.expected.length]));
    }
    if (baseline) groups.push(...prior.after.groups.filter(g=>g.phase!=='warm'));
    const visible=baseline ? prior.after.visible : out('after-quotes');
    const pool=baseline?previous:current;
    const quoteStages=locateQuotes(pool,groups);
    const trace=traceQuotes(pool,groups,visible);
    for(const group of groups) {
      assert.deepEqual(Object.keys(group).sort(),['peakWaitersAfterWave','phase','rows','slots']);
      totals(group);
    }
    data[name]={hashes,groups,visible,quoteStages,trace};
    if (groups.some(g=>['independent-hybrid','hybrid'].includes(g.phase) && g.rows.some(q=>q.route==='bm25f'))) {
      const check=out('repeat-'+name);
      for (const g of check) {
        assert.deepEqual(Object.keys(g).sort(),['peakWaitersAfterWave','phase','rows','slots']);
        totals(g);
      }
      const retrySha=out('repeat-'+name+'-hashes');
      for (const [k,sha] of Object.entries(hashes)) {
        if (k.endsWith('.java') && !k.startsWith('Source')) assert.equal(retrySha[k],sha);
      }
      data[name].repeat={groups:check,probeSha:retrySha['SourceCheck.java']};
    }
  }
  data.deltas=changes(previous,current,data.after.groups);
  data.segments=out('after-segments');
  return data;
}

export function summarize(data) {
  assert.equal(data.oldDigest,oldDigest,'Historical measurement changed');
  assert.equal(data.holdoutSha,holdoutSha,'Independent case set changed');
  assert.deepEqual(data.targets,targets,'Independent targets changed');
  for (const sample of [data.before,data.after]) {
    assert.equal(sample.hashes['answerability-holdout.json'],holdoutSha);
    for(const phase of extra) {
      const list=sample.groups.find(g=>g.phase===phase).rows;
      assert.deepEqual(list.map(r=>[r.id,r.gold.length]),holdout.cases.map(q=>[q.id,q.expected.length]));
    }
  }
  assert.equal(data.baselineMatched,302);
  const historical=v=>v.groups.filter(g=>[...modes,'lock','recovery'].includes(g.phase));
  assert.deepEqual(historical(data.before),historical(prior.after));
  assert.deepEqual(data.before.visible,prior.after.visible);
  assert.deepEqual(data.before.quoteStages,prior.after.quoteStages);
  const reports=compare(data,{allowNewCandidates:true,extra});
  reports.hybrid.candidates={changed:data.deltas.length};
  for (const key of ['newBlocks','lostBlocks','newSources','lostSources'])
    reports.hybrid.candidates[key]=data.deltas.reduce((n,d)=>n+d[key],0);
  for (const [phase,report] of Object.entries(reports)) {
    for(const version of ['before','after']) {
      const rows=data[version].groups.find(g=>g.phase===phase).rows;
      if (phase==='hybrid'||phase==='independent-hybrid') {
        const original=rows.filter(q=>q.route==='bm25f');
        const check=data[version].repeat?.groups.find(g=>g.phase===phase.replace('hybrid','repeat'));
        assert.deepEqual(check?.rows.map(q=>q.id)??[],original.map(q=>q.id),'Missing fallback check');
        if (check) {
          assert.equal(check.slots,1);
          report[version].repeat={
            ...totals(check),
            ids:original.map(q=>q.id),
            changed:original.filter((q,i)=>q.responseDigest!==check.rows[i].responseDigest).map(q=>q.id),
            changedAbstention:original.filter((q,i)=>!q.error && !check.rows[i].error
              && !q.gold.length && Boolean(q.returned)!==Boolean(check.rows[i].returned)).map(q=>q.id),
          };
        }
      }
      report[version].wrongNegative=rows.filter(q=>!q.gold.length && !q.error && q.returned).map(q=>q.id);
      const missed={outside:[],filtered:[],belowTop3:[],failed:[]};
      for(const row of rows) row.gold.forEach((s,i)=>{
        if(s.delivered) return;
        const reason=!s.firstBlock?'outside':!s.rank?'filtered':s.rank>3?'belowTop3':'failed';
        missed[reason].push(row.id+'#'+(i+1));
      });
      report[version].missingSources=missed;
    }
  }
  for (const mode of modes) {
    const r=reports[mode];
    for(const version of ['before','after']) {
      const bins=data[version].trace[mode];
      assert.deepEqual(bins.visible,data[version].visible[mode]);
      const ids=data[version].groups.find(g=>g.phase===mode).rows.flatMap(q=>
        Array.from({length:q.gold.reduce((n,s)=>n+s.quotes,0)},(_,i)=>q.id+'#'+(i+1)));
      assert.deepEqual(Object.values(bins).flat().sort(),ids.sort());
      assert.equal(ids.length,175);
      r[version].losses=Object.fromEntries(Object.entries(bins).map(([k,v])=>[k,v.length]));
    }
    r.previousLoss=prior.before.visible[mode].filter(k=>!prior.after.visible[mode].includes(k));
    r.recovered=r.previousLoss.filter(k=>data.after.visible[mode].includes(k));
    const segments=data.segments[mode];
    const rows=data.after.groups.find(g=>g.phase===mode).rows;
    assert.deepEqual(Object.keys(segments).sort(),['references','secondOnly','split']);
    assert.equal(segments.references,rows.reduce((n,q)=>n+q.returned,0));
    assert(segments.split>=0 && segments.split<=segments.references);
    assert.equal(new Set(segments.secondOnly).size,segments.secondOnly.length);
    assert(segments.secondOnly.every(k=>data.after.visible[mode].includes(k)));
    r.after.segments={...segments,gained:segments.secondOnly.filter(k=>r.gainedQuotes.includes(k))};
  }
  return reports;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [tag,option]=process.argv.slice(2);
  if (tag && option==='--check-base') console.log('Verified previous responses:',verifyPrior(paths(tag).out('pool')));
  else {
    const data=tag?collect(tag):load(file('source-recovery'));
    const summary=summarize(data);
    if (tag && option==='--archive') writeFileSync(evidenceOutput(tag, 'source-recovery.json'),JSON.stringify(data)+'\n',{flag:'wx'});
    console.log(JSON.stringify(summary,null,2));
  }
}
