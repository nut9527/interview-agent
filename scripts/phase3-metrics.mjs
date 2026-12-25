import assert from 'node:assert/strict';

const sum = values => values.reduce((a,b)=>a+b,0);
const mean = values => sum(values)/values.length;
const round = n => Math.round(n*1000)/1000;
export const score = hit => mean(hit.map(Number));
export const quantile = (values,p) => [...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];

export function compare(base, candidate) {
  assert.equal(base.length,candidate.length);
  const delta = candidate.map((v,i) => v-base[i]);
  return {win:delta.filter(d=>d>0).length,tie:delta.filter(d=>d===0).length,
    loss:delta.filter(d=>d<0).length,deltaPP:round(100*mean(delta))};
}

// 同一问题重采样，历史和新增两层分别保持 80、60 题，不能把多引文当独立样本。
export function interval(diffs) {
  assert.equal(diffs.length,140);
  let seed=508;
  function draw(size) {
    seed = (Math.imul(seed,1664525)+1013904223)>>>0;
    return Math.floor(seed/4294967296*size);
  }
  const samples=[];
  for (let n=0;n<10000;n++) {
    let delta=0;
    for (let i=0;i<80;i++) delta+=diffs[draw(80)];
    for (let i=0;i<60;i++) delta+=diffs[80+draw(60)];
    samples.push(delta/1.4);
  }
  return [0.025,0.975].map(p=>round(quantile(samples,p)));
}

export function summarizeWindows(rows) {
  const out=[];
  for (const route of ['bm25f','bge','hybrid','rerank']) {
    for (const budget of [1000,2000,4000]) {
      const pool = rows.filter(w=>w.budget===budget && w.route===route);
      const select = strategy => pool.filter(w=>w.strategy===strategy)
        .sort((a,b)=>a.cohort.localeCompare(b.cohort)||a.id.localeCompare(b.id));
      const base=select('prefix');
      const reference=rows.filter(w=>w.budget===budget && w.route==='hybrid' && w.strategy==='prefix')
        .sort((a,b)=>a.cohort.localeCompare(b.cohort)||a.id.localeCompare(b.id));
      if (!base.length) continue;
      for (const strategy of ['prefix','compact','paragraph','prose']) {
        const all=select(strategy);
        assert.equal(all.length,140);
        assert(all.every((w,i)=>w.cohort===(i<80?'anchor':'local') && w.id===base[i].id));
        const values=all.map(w=>score(w.hit));
        const delta=values.map((v,i)=>v-score(base[i].hit));
        const vsHybrid=route==='rerank' && strategy==='prefix'
          ? {...compare(reference.map(w=>score(w.hit)),values),
            ci95:interval(values.map((v,i)=>v-score(reference[i].hit)))} : undefined;
        const distribution=key=>round(quantile(all.map(w=>w[key]),.95));
        const group=(start,stop)=>{
          const v=values.slice(start,stop);
          return {recall:round(100*mean(v)),full:v.filter(x=>x===1).length,
            ...compare(base.slice(start,stop).map(r=>score(r.hit)),v)};
        };
        out.push({route,budget,strategy,...group(0,140),ci95:interval(delta),...(vsHybrid?{vsHybrid}:{}),
          anchor:group(0,80),local:group(80,140),quotes:all.flatMap(w=>w.hit).filter(Boolean).length,
          outsidePool:sum(all.map(w=>w.outsidePool)),unseen:sum(all.map(w=>w.unseen)),partial:sum(all.map(w=>w.partial)),
          tokens:round(mean(all.map(w=>w.tokens))),blocks:round(mean(all.map(w=>new Set(w.spans.map(s=>s[0])).size))),
          packP95:distribution('packMs'),searchP95:distribution('rankMs'),totalP95:distribution('totalMs')});
      }
    }
  }
  return out;
}

// 2026-12-24 本次执行在北京时间空闲时段。费用是按公开价的估算，未读取账户账单。
export const yuan = r => (r.cached*.02 + (r.input-r.cached) + r.output*4)/1e6;
export function summarizeAnswers(records) {
  const out=[];
  for (const budget of [1000,2000,4000]) for (const strategy of ['prefix','paragraph','prose','rerank']) {
    const group=records.filter(r=>r.budget===budget && r.strategy===strategy);
    assert.equal(new Set(group.map(r=>r.id)).size,35);
    const byId = new Map(records.filter(r=>r.budget===budget && r.strategy==='prefix').map(r=>[r.id,r]));
    const pos=group.filter(r=>!r.negative), neg=group.filter(r=>r.negative);
    assert.equal(pos.length,24);
    assert.equal(neg.length,11);
    const count=key=>pos.filter(r=>r.checked[key]).length;
    const total=key=>sum(group.map(r=>r[key]));
    const pass = r => Number(r.checked.passed);
    const identical=pos.filter(r=>r.digest===byId.get(r.id).digest);
    out.push({budget,strategy,correct:count('correct'),answered:pos.filter(r=>r.checked.valid&&!r.checked.refused).length,
      supported:count('supported'),success:count('passed'),falseRefusal:count('refused'),
      ...compare(pos.map(r=>pass(byId.get(r.id))),pos.map(pass)),
      unchanged:identical.length,flips:identical.filter(r=>pass(r)!==pass(byId.get(r.id))).length,
      citationCount:sum(pos.map(r=>r.checked.citations)),verified:sum(pos.map(r=>r.checked.verified)),
      abstained:neg.filter(r=>r.checked.passed).length,all:sum(group.map(pass)),
      p50:quantile(group.map(r=>r.ms),.5),p95:quantile(group.map(r=>r.ms),.95),
      input:total('input'),output:total('output'),cached:total('cached'),tokens:total('tokens'),
      yuan:Number(sum(group.map(yuan)).toFixed(8))});
  }
  return out;
}
