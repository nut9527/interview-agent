// 在本机把实收指纹与原文、实际候选和补查核对。只保存题号、题内编号和计数。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readBaseline } from './source-check-baseline.mjs';
import { compare, totals } from './source-check-report.mjs';
import { verifyPrior } from './source-recovery-report.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const load=file=>JSON.parse(readFileSync(file,'utf8'));
const archive=name=>join(root,'docs','evidence',name+'.json');
const sha=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const prior=load(archive('source-recovery'));
const modes=['hybrid','bm25f'];
const extra=modes.flatMap(m=>['development-'+m,'blind-'+m]);
const phase=(data,name)=>data.groups.find(g=>g.phase===name);
const gap='\n〔节选间隔〕\n';

function fixture(blind) {
  const name=blind?'answerability-holdout-v2.json':'answerability-holdout.json';
  const set=load(join(root,'scripts',name));
  const digest=sha(set.cases);
  assert.equal(digest,blind?'a42a6aaf5b7e70ab40cf09452e3265d94799371f23bccb61546a6c0dd8ec6acc':prior.holdoutSha);
  return {name,digest,corpus:set.corpusSha256,targets:set.cases.map(q=>[q.id,q.expected.length,sha(q.expected)])};
}

export function files(tag) {
  assert(/^source-check-[\w-]{6}$/.test(tag));
  const work=join(root,'.runtime',tag);
  assert.equal(realpathSync(work),join(realpathSync(root),'.runtime',tag));
  const session=load(join(work,'session.json'));
  assert(session.support && session.corpus.sha256===prior.corpus.sha256 && session.counts===prior.counts);
  return {session,out:n=>load(join(work,'out',n+'.json'))};
}

export function verifyGroup(group,pool,docs,live,{blindVersion=2,onVerified}={}) {
  const cases=new Map(pool.cases.map(q=>[q.id,q]));
  const sources=new Map(pool.docs.map((d,i)=>{
    assert.equal(d.title,docs[i].meta.title);
    return [d.id,{...d,body:docs[i].content}];
  }));
  const checks=new Map(live?.map(r=>[r.id,r]));
  const paired=new Map();
  if(group.phase.startsWith('blind-') || group.phase.startsWith('development2-')) {
    const num=group.phase.startsWith('blind-')?blindVersion:2;
    const set=load(join(root,'scripts','answerability-holdout-v'+num+'.json'));
    const positives=new Map(set.cases.filter(c=>c.expected.length).map(c=>[c.group,c.expected[0]]));
    for(const q of set.cases) {
      const doc=pool.docs[docs.findIndex(d=>d.key==='seed:'+positives.get(q.group))];
      if(q.expected.length) assert.equal(cases.get(q.id).gold[0].doc,doc.id);
      paired.set(q.id,doc.id);
    }
  }
  if (live) assert.deepEqual(live.map(c=>c.id),group.rows.filter(q=>!q.error).map(q=>q.id));
  return group.rows.map(row=>{
    const q=cases.get(row.id), hits=q[row.route], ranked=q.old[row.route];
    assert(hits.length<=30);
    const ids=[...new Set(q.gold.map(g=>g.doc))];
    assert.equal(ids.length,row.gold.length);
    for(const [i,key] of ids.entries()) {
      assert.equal(row.gold[i].firstBlock,1+hits.findIndex(h=>h.doc===key));
      assert.equal(row.gold[i].rank,ranked.find(h=>h.doc===key)?.rank??0);
    }
    const selected=row.error?[]:ranked.filter(s=>s.rank>0 && s.rank<=3).sort((a,b)=>a.rank-b.rank);
    const refs=selected.map(s=>{
      const {title,url}=sources.get(s.doc);
      return {title,url,summary:s.summary};
    });
    assert.equal(sha(refs),row.responseDigest,'MCP body changed '+row.id);
    onVerified?.(group.phase,row.id,refs);
    const proof=checks.get(row.id);
    const item={id:row.id,supplement:proof?.supplement??0,extra:proof?.extra??[],visible:[],second:[],
      split:0,longest:0,outsideBody:0,outsideBodyAndNote:0,restricted:proof?.restricted??null,
      maxPerSource:proof?.maxPerSource??0,restrictedOffBlock:0};
    for(const s of selected) {
      const parts=s.summary.split(gap);
      assert(parts.length<=2 && parts.every(x=>x.trim()));
      if(parts.length===2) item.split++;
      item.longest=Math.max(item.longest,s.summary.length);
      const doc=sources.get(s.doc);
      for(const p of parts) {
        if(item.restricted && !hits.some(h=>h.doc===s.doc&&h.content.includes(p))) item.restrictedOffBlock++;
        if(!doc.body.includes(p)) {
          item.outsideBody++;
          if(!doc.summary?.includes(p)) item.outsideBodyAndNote++;
        }
      }
    }
    const owners=[],initial=[];
    q.gold.forEach((g,j)=>{
      assert(g.text && sources.get(g.doc).body.includes(g.text),'Missing original statement '+q.id);
      owners.push(ids.indexOf(g.doc)+1);
      if(hits.some(h=>h.doc===g.doc && h.content.includes(g.text))) initial.push(j+1);
      const parts=selected.find(d=>d.doc===g.doc)?.summary.split(gap)??[];
      const which=parts.findIndex(s=>s.includes(g.text));
      if(which>=0) item.visible.push(j+1);
      if(which===1) item.second.push(j+1);
    });
    if(proof) assert.deepEqual(item,proof);
    // 上一次开发集只评来源。完整响应摘要匹配后才为旧版追加原句标签。
    if(!live && group.phase.startsWith('development-')) for(const g of row.gold) {
      assert.equal(g.quotes,0);
      g.quotes=1;
      g.verbatim=item.visible.length;
    }
    const pairedRank=paired.has(row.id)?1+selected.findIndex(s=>s.doc===paired.get(row.id)):0;
    return {...item,owners,initial,pairedRank,chars:refs.reduce((n,s)=>n+s.summary.length,0)};
  });
}

function historical(out) {
  const old=out('pool'),dev=out('dev-pool'),docs=out('documents');
  const matched=verifyPrior(old,prior.after);
  const groups=[],details={};
  for(const m of modes) {
    const q=phase(prior.after,m);
    details[m]=verifyGroup(q,old,docs);
    const development=structuredClone(phase(prior.after,'independent-'+m));
    development.phase='development-'+m;
    details[development.phase]=verifyGroup(development,dev,docs);
    groups.push(q,development);
  }
  groups.push(phase(prior.after,'lock'),phase(prior.after,'recovery'));
  return {groups,details,matched:matched+2*dev.cases.length};
}

export function collectRound({session,out},old,sets,reference,options={}) {
  const docs=out('documents');
  const {corpus,counts,javaVersion,imageId,pgImage,node,modelArtifact}=session;
  const bodySha=createHash('sha256').update(docs.map(d=>d.hash).sort().join('\n')).digest('hex');
  for(const s of sets) assert.equal(s.corpus,bodySha);
  const data={corpus,counts,javaVersion,imageId,pgImage,node,modelArtifact,priorSha:sha(reference),sets,matched:old.matched};
  for(const version of ['before','after']) {
    const baseline=version==='before';
    const hashes=Object.fromEntries(Object.entries(out(version+'-hashes')).map(([k,v])=>[k.split('/').at(-1),v]));
    assert(Object.entries(hashes).every(([k,v])=>/^[\w.-]+$/.test(k)&&/^[a-f0-9]{64}$/.test(v)));
    const live=out(version+'-proof');
    const groups=baseline?old.groups:out('after-lock'),details=baseline?old.details:{};
    for(const mode of modes) {
      const current=out(version+'-'+mode), pool=out(version+'-'+mode+'-support');
      for(const g of current) if(g.phase!=='warm') {
        assert(Array.isArray(live[g.phase]));
        details[g.phase]=verifyGroup(g,pool,docs,live[g.phase],{blindVersion:options.blindVersion,
          onVerified:options.onVerified?.[version]});
      }
      groups.push(...current);
    }
    data[version]={hashes,groups,details};
    if(groups.some(g=>g.phase.endsWith('hybrid') && g.rows.some(q=>q.route==='bm25f')))
      data[version].repeat=out('repeat-'+version);
  }
  return data;
}

function collect(tag) {
  const env=files(tag);
  assert(!env.session.precision);
  return collectRound(env,historical(env.out),[fixture(false),fixture(true)],prior);
}

// 一条原句同时保留“原始候选”和“补查”两个位置，收到的原句不能倒推初次召回。
export function evidence(group,items) {
  assert.deepEqual(items.map(p=>p.id),group.rows.map(q=>q.id));
  const stage={initial:[],delivered:[],extra:[],visible:[],second:[],outside:[],filtered:[],below:[],
    excerpt:[],failed:[],supplemented:0,blocks:0,split:0,longest:0,outsideBody:0,outsideBodyAndNote:0,
    restricted:0,restrictedSplit:0,restrictedBlocks:0,restrictedOffBlock:0,maxPerSource:0,maxPerQuery:0,
    refs:0,chars:0,pairedReturn:0};
  for (const [i,p] of items.entries()) {
    const row=group.rows[i];
    const scalar=['supplement','split','longest','outsideBody','outsideBodyAndNote','restrictedOffBlock','maxPerSource','chars','pairedRank'];
    const lists=['initial','extra','visible','second'];
    assert.deepEqual(Object.keys(p).sort(),['id','owners','restricted',...scalar,...lists].sort());
    assert(p.restricted===null || typeof p.restricted==='boolean');
    if(p.restricted) {
      stage.restricted++;
      stage.restrictedSplit+=p.split;
      stage.restrictedBlocks+=p.supplement;
      stage.restrictedOffBlock+=p.restrictedOffBlock;
    }
    assert(scalar.every(k=>Number.isInteger(p[k])&&p[k]>=0));
    assert(p.split<=row.returned && (!p.extra.length || p.supplement>0));
    assert(p.second.every(n=>p.visible.includes(n)));
    for(const k of lists) {
      assert.equal(new Set(p[k]).size,p[k].length);
      assert(p[k].every(n=>Number.isInteger(n)&&n>0&&n<=p.owners.length));
    }
    stage.blocks+=p.supplement;
    assert(p.pairedRank<=row.returned);
    if(!row.gold.length && p.pairedRank) stage.pairedReturn++;
    assert(p.longest<=p.chars && p.chars<=row.returned*p.longest);
    stage.refs+=row.returned;
    stage.chars+=p.chars;
    if(p.supplement) stage.supplemented++;
    stage.longest=Math.max(stage.longest,p.longest);
    stage.maxPerSource=Math.max(stage.maxPerSource,p.maxPerSource);
    stage.maxPerQuery=Math.max(stage.maxPerQuery,p.supplement);
    assert(p.maxPerSource<=p.supplement && p.supplement<=p.maxPerSource*row.returned);
    for(const k of ['split','outsideBody','outsideBodyAndNote']) stage[k]+=p[k];
    row.gold.forEach((g,j)=>{
      assert.equal(p.owners.filter(x=>x===j+1).length,g.quotes);
      assert.equal(p.visible.filter(n=>p.owners[n-1]===j+1).length,g.verbatim);
    });
    p.owners.forEach((owner,j)=>{
      const id=p.id+'#'+(j+1),source=row.gold[owner-1],hit=p.initial.includes(j+1);
      assert(source && (!hit || source.firstBlock));
      for(const k of lists) if(p[k].includes(j+1)) stage[k].push(id);
      if(hit && source.delivered) stage.delivered.push(id);
      if(p.extra.includes(j+1)) assert(source.delivered);
      if(p.visible.includes(j+1)) assert(source.delivered);
      else if(!hit) stage.outside.push(id);
      else if(!source.rank) stage.filtered.push(id);
      else if(source.rank>3) stage.below.push(id);
      else if(row.error) stage.failed.push(id);
      else stage.excerpt.push(id);
    });
  }
  stage.mean=stage.refs?Math.round(10*stage.chars/stage.refs)/10:null;
  return stage;
}

export function view(data,extraPhases=extra) {
  const visible={},quoteStages={},proof={};
  for(const phaseName of [...modes,...extraPhases]) {
    const group=phase(data,phaseName);
    const detail=evidence(group,data.details[phaseName]);
    proof[phaseName]=detail;
    visible[phaseName]=detail.visible;
    quoteStages[phaseName]={pooled:detail.initial,sourceDelivered:detail.delivered};
  }
  return {groups:data.groups,visible,quoteStages,proof};
}

function validate(data) {
  assert.equal(data.priorSha,sha(prior));
  assert.equal(data.matched,374);
  assert.deepEqual(data.sets,[fixture(false),fixture(true)]);
  for(const {file,sha} of readBaseline('support')) {
    assert.equal(data.before.hashes[file],sha);
    assert.equal(prior.after.hashes[file],sha);
  }
  for(const m of [...modes,'lock','recovery']) assert.deepEqual(phase(data.before,m),phase(prior.after,m));
  for(const version of [data.before,data.after]) {
    for(const g of [...version.groups,...(version.repeat??[])]) {
      assert.deepEqual(Object.keys(g).sort(),['peakWaitersAfterWave','phase','rows','slots']);
      assert(['warm','lock','recovery',...modes,...extra,'repeat','development-repeat','blind-repeat'].includes(g.phase));
      totals(g);
    }
    for(const m of modes) for(const [i,prefix] of ['development','blind'].entries()) {
      const group=phase(version,prefix+'-'+m), fixture=data.sets[i];
      assert.equal(version.hashes[fixture.name],fixture.digest);
      assert.deepEqual(group.rows.map(q=>[q.id,q.gold.length]),fixture.targets.map(([id,n])=>[id,n]));
      if(i===0 && version===data.before) {
        const rows=group.rows.map(q=>({...q,gold:q.gold.map(s=>({...s,quotes:0,verbatim:0}))}));
        assert.deepEqual(rows,phase(prior.after,'independent-'+m).rows);
      }
    }
  }
}

const minus=(a,b)=>a.filter(x=>!b.includes(x));
export function movements(a,b) {
  const gained=minus(b.visible,a.visible),lost=minus(a.visible,b.visible);
  const previous={};
  for(const kind of ['outside','filtered','below','excerpt','failed']) {
    const ids=a[kind];
    const recovered=gained.filter(x=>ids.includes(x));
    previous[kind]={n:ids.length,recovered,remaining:minus(ids,recovered),
      fromSupplement:recovered.filter(x=>!b.initial.includes(x)&&b.extra.includes(x)),
      fromInitial:recovered.filter(x=>b.initial.includes(x)),
      fromOther:recovered.filter(x=>!b.initial.includes(x)&&!b.extra.includes(x))};
  }
  const stillMissing={
    absent:minus(b.outside,b.extra),supplement:b.outside.filter(k=>b.extra.includes(k)),
    initial:b.excerpt,rank:b.below,filtered:b.filtered,failed:b.failed};
  return {gained,lost,previous,stillMissing};
}

export function summarize(data) {
  validate(data);
  const views={before:view(data.before),after:view(data.after)};
  for(const mode of modes) {
    assert.deepEqual(views.before.visible[mode],prior.after.visible[mode]);
    assert.deepEqual(views.before.quoteStages[mode],prior.after.quoteStages[mode]);
  }
  return summarizeRound(data,views,extra);
}

export function summarizeRound(data,views,extraPhases) {
  const result=compare(views,{allowNewCandidates:true,extra:extraPhases});
  for(const [name,r] of Object.entries(result)) {
    for(const v of ['before','after']) {
      const rows=phase(data[v],name).rows;
      const ids=fn=>rows.filter(q=>!q.error && fn(q)).map(q=>q.id);
      r[v].falseReturnIds=ids(q=>!q.gold.length && q.returned);
      r[v].refused=ids(q=>q.gold.length && !q.returned);
      r[v].wrongSource=ids(q=>q.gold.length && q.returned && !q.gold.some(g=>g.delivered));
      r[v].partial=ids(q=>q.gold.some(g=>g.delivered) && q.gold.some(g=>!g.delivered));
      if(name.startsWith('blind-') || name.startsWith('development2-')) {
        const errors=data[v].details[name].filter(p=>r[v].falseReturnIds.includes(p.id));
        r[v].falseReturnScope={
          unrestricted:errors.filter(p=>!p.restricted).map(p=>p.id),
          restricted:errors.filter(p=>p.restricted).map(p=>p.id),
          withoutPairedSource:errors.filter(p=>!p.pairedRank).map(p=>p.id)};
      }
      if(name.endsWith('hybrid')) {
        const fallback=rows.filter(q=>q.route==='bm25f');
        const repeat=data[v].repeat?.find(g=>g.phase===name.replace('hybrid','repeat'));
        assert.deepEqual(repeat?.rows.map(q=>q.id)??[],fallback.map(q=>q.id),'Missing serial repeat');
        if(repeat) r[v].repeat={...totals(repeat),ids:fallback.map(q=>q.id),
          changed:fallback.filter((q,i)=>q.responseDigest!==repeat.rows[i].responseDigest).map(q=>q.id)};
      }
      const d=views[v].proof[name];
      if(!d) continue;
      assert.equal(d.visible.length,r[v].verbatim);
      r[v].detail=Object.fromEntries(Object.entries(d).map(([key,x])=>[key,Array.isArray(x)?x.length:x]));
      r[v].detail.extraVisible=d.extra.filter(k=>d.visible.includes(k)&&!d.initial.includes(k)).length;
    }
    if(views.before.proof[name]) {
      r.quotations=movements(views.before.proof[name],views.after.proof[name]);
      const missing=Object.values(r.quotations.stillMissing).flat();
      assert.equal(missing.length,r.after.quotes-r.after.verbatim);
      assert.equal(new Set(missing).size,missing.length);
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [tag,option]=process.argv.slice(2);
  if(tag && option==='--check-base') {
    const base=historical(files(tag).out);
    assert.equal(base.matched,374);
    console.log('Verified previous MCP responses',base.matched);
    for(const m of modes) console.log(totals(phase(base,'development-'+m)));
  } else {
    const data=tag?collect(tag):load(archive('source-support'));
    const report=summarize(data);
    if(tag && option==='--archive') writeFileSync(evidenceOutput(tag, 'source-support.json'),JSON.stringify(data)+'\n',{flag:'wx'});
    console.log(JSON.stringify(report,null,2));
  }
}
