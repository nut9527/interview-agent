// 各轮共用选块和实收校验。只有重新构建的旧版响应与上次实收摘要一致，才追加双段重复统计。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readBaseline } from './source-check-baseline.mjs';
import { totals } from './source-check-report.mjs';
import { collectRound, files, summarizeRound, verifyGroup, view } from './source-support-report.mjs';

const load=f=>JSON.parse(readFileSync(f,'utf8'));
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const archive=name=>new URL('../docs/evidence/source-'+name+'.json',import.meta.url);
const prior=load(archive('support'));
const modes=['hybrid','bm25f'];
const cohorts=['development','development2','blind'];
const extra=cohorts.flatMap(k=>modes.map(m=>k+'-'+m));
const group=(v,phase)=>v.groups.find(g=>g.phase===phase);
const rename=phase=>phase.replace('blind-','development2-');

function grams(text) {
  const letters=[...text],out=new Set();
  for(let i=0;i<=letters.length-4;i++) out.add(letters.slice(i,i+4).join(''));
  return out;
}

export function overlap(first,last) {
  const normalize=x=>x.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
  const a=normalize(first),b=normalize(last),x=grams(a),y=grams(b);
  return {same:first===last,normalized:!!a && a===b,
    shared:[...x].filter(k=>y.has(k)).length,shorter:Math.min(x.size,y.size)};
}

function record(into) {
  return (phase,id,refs)=>{
    const pairs=into[phase]??=[];
    refs.forEach(({summary},j)=>{
      const parts=summary.split('\n〔节选间隔〕\n');
      if(parts.length===2) pairs.push({id,position:j+1,...overlap(...parts)});
    });
  };
}

function baseline({session,out},pairs) {
  assert(session.precision);
  for(const {file,sha} of readBaseline('precision')) assert.equal(out('pool-hashes')[file],sha);
  const pools=[out('pool'),out('dev-pool'),out('dev2-pool')],docs=out('documents');
  const groups=[],details={};
  let matched=0;
  for(const previous of prior.after.groups) {
    if(previous.phase==='warm') continue;
    const g={...previous,phase:rename(previous.phase)};
    groups.push(g);
    if(['lock','recovery'].includes(g.phase)) continue;
    const pool=pools[g.phase.startsWith('development2-')?2:g.phase.startsWith('development-')?1:0];
    const saved=prior.after.details[previous.phase];
    const proof=saved.map(({owners,initial,pairedRank,chars,...item})=>item);
    assert.equal(g.rows.length,pool.cases.length);
    assert(g.rows.every(q=>!q.error));
    const checked=verifyGroup(g,pool,docs,proof,{onVerified:record(pairs)});
    assert.deepEqual(checked,saved);
    details[g.phase]=checked;
    matched+=checked.length;
  }
  assert.equal(matched,470);
  return {groups,details,matched};
}

function sets() {
  const names=[...prior.sets.map(s=>s.name),'answerability-holdout-v3.json'];
  const pins=[...prior.sets.map(s=>s.digest),'c75f6bba26e62fac63a992dadc0069ad5ec8bf2345846301b6c671a410b63d10'];
  return names.map((name,i)=>{
    const set=load(new URL(name,import.meta.url));
    const digest=sha(set.cases);
    assert.equal(digest,pins[i]);
    return {name,digest,corpus:set.corpusSha256,targets:set.cases.map(q=>[q.id,q.expected.length,sha(q.expected)])};
  });
}

function collect(tag) {
  const env=files(tag),pairs={before:{},after:{}};
  const old=baseline(env,pairs.before);
  const data=collectRound(env,old,sets(),prior,{blindVersion:3,
    onVerified:{before:record(pairs.before),after:record(pairs.after)}});
  return {...data,pairs};
}

export function redundancy(pairs,items,rows) {
  const assigned=new Set(),perId=new Map(rows.map(q=>[q.id,q.returned]));
  const counts=new Map();
  let high=0,same=0,normalized=0,short=0;
  for(const p of pairs) {
    assert.deepEqual(Object.keys(p).sort(),['id','normalized','position','same','shared','shorter']);
    assert(Number.isInteger(p.position)&&p.position>=1&&p.position<=perId.get(p.id));
    const id=p.id+'#'+p.position;
    assert(!assigned.has(id));
    assigned.add(id);
    counts.set(p.id,(counts.get(p.id)??0)+1);
    assert(Number.isInteger(p.shared)&&Number.isInteger(p.shorter)&&p.shared>=0&&p.shared<=p.shorter);
    assert(typeof p.same==='boolean'&&typeof p.normalized==='boolean');
    if(!p.shorter) short++;
    else if(5*p.shared>=4*p.shorter) high++;
    if(p.same) same++;
    if(p.normalized) normalized++;
  }
  for (const p of items) assert.equal(counts.get(p.id)??0,p.split);
  return {split:pairs.length,high,short,same,normalized};
}

function validate(data) {
  assert.equal(data.priorSha,sha(prior));
  assert.equal(data.matched,470);
  assert.deepEqual(data.sets,sets());
  for(const file of readBaseline('precision')) {
    assert.equal(data.before.hashes[file.file],file.sha);
    assert.equal(prior.after.hashes[file.file],file.sha);
  }
  for(const g of prior.after.groups.filter(g=>g.phase!=='warm')) {
    const name=rename(g.phase);
    assert.deepEqual(group(data.before,name),{...g,phase:name});
    assert.deepEqual(data.before.details[name],prior.after.details[g.phase]);
  }
  for(const version of [data.before,data.after]) {
    const required=[...modes,...extra,'lock','recovery'];
    assert.deepEqual(version.groups.filter(g=>g.phase!=='warm').map(g=>g.phase).sort(),required.sort());
    for(const g of [...version.groups,...(version.repeat??[])]) {
      assert.deepEqual(Object.keys(g).sort(),['peakWaitersAfterWave','phase','rows','slots']);
      totals(g);
    }
    for(const mode of modes) for(const [i,prefix] of cohorts.entries()) {
      const rows=group(version,prefix+'-'+mode).rows,set=data.sets[i];
      assert.equal(version.hashes[set.name],set.digest);
      assert.deepEqual(rows.map(q=>[q.id,q.gold.length]),set.targets.map(([id,n])=>[id,n]));
    }
  }
}

export function transition(a,b) {
  const stage=p=>{
    const byQuote=new Map();
    for(const category of ['visible','excerpt','below','filtered','failed','outside'])
      for(const id of p[category]) {
        assert(!byQuote.has(id));
        byQuote.set(id,category==='outside'?(p.extra.includes(id)?'supplement':'absent'):category);
      }
    return byQuote;
  };
  const first=stage(a),last=stage(b);
  assert.deepEqual([...first.keys()].sort(),[...last.keys()].sort());
  const transfers={};
  for(const [id,from] of first) {
    const to=last.get(id);
    if(from==='visible'&&to==='visible') continue;
    const flow=transfers[from]??={};
    (flow[to]??=[]).push(id);
  }
  return transfers;
}

export function pairedGroups(cases,rows) {
  const byId=new Map(rows.map(q=>[q.id,q]));
  const groups=Map.groupBy(cases,q=>q.group);
  const pass=[],withQuote=[];
  for(const set of groups.values()) {
    const positive=set.filter(q=>q.expected.length),negative=set.filter(q=>!q.expected.length);
    assert.equal(positive.length,1);
    assert.equal(negative.length,2);
    const yes=byId.get(positive[0].id),no=negative.map(q=>byId.get(q.id));
    assert(yes.gold.length===1 && no.every(q=>!q.gold.length));
    if(yes.error || !yes.gold[0].delivered || no.some(q=>q.error || q.returned)) continue;
    pass.push(yes.id);
    if(yes.gold[0].verbatim===yes.gold[0].quotes) withQuote.push(yes.id);
  }
  return {total:groups.size,passed:pass.length,complete:withQuote.length,pass,withQuote};
}

export function summarize(data) {
  validate(data);
  const views={before:view(data.before,extra),after:view(data.after,extra)};
  const report=summarizeRound(data,views,extra);
  for(const name of [...modes,...extra]) {
    const result=report[name];
    result.transitions=transition(views.before.proof[name],views.after.proof[name]);
    for(const version of ['before','after']) {
      const g=group(data[version],name);
      if(name.startsWith('blind-') || name.startsWith('development2-')) {
        const set=data.sets[name.startsWith('blind-')?2:1];
        result[version].pairedGroups=pairedGroups(load(new URL(set.name,import.meta.url)).cases,g.rows);
      }
      result[version].pairs=redundancy(data.pairs[version][name],data[version].details[name],g.rows);
      const errors=data[version].details[name].filter(p=>result[version].falseReturnIds.includes(p.id));
      result[version].triggeredErrors=errors.filter(p=>p.restricted).map(p=>p.id);
    }
  }
  return report;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [tag,option]=process.argv.slice(2);
  if(tag && option==='--check-base') {
    const pairs={};
    const old=baseline(files(tag),pairs);
    console.log('Verified previous MCP responses',old.matched);
    for(const [phase,items] of Object.entries(pairs))
      console.log(phase,redundancy(items,old.details[phase],group(old,phase).rows));
  } else {
    const data=tag?collect(tag):load(archive('precision'));
    const result=summarize(data);
    if(tag && option==='--archive') writeFileSync(evidenceOutput(tag, 'source-precision.json'),JSON.stringify(data)+'\n',{flag:'wx'});
    console.log(JSON.stringify(result,null,2));
  }
}
