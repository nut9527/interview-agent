// 只用脱敏题号和阶段计数复算。候选正文、查询、摘要、资料散列均不进报告。
import assert from 'node:assert/strict';
import { evidenceOutput } from './evidence-output.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..',import.meta.url));
const evidence = join(root,'docs/evidence/source-check.json');
const read = file => JSON.parse(readFileSync(file,'utf8'));
const count = (list,fn) => list.filter(fn).length;
const stages = ['hybrid','bm25f','lock','recovery'];
const keys = ['firstBlock','rank','delivered','quotes','verbatim'];
const special = ['JG-20','JG-43','BOOK-03','BOOK-04'];

// 每条预标按题内顺序、同一来源与整句出现在单个候选块判定，不跨块拼接。
export function locateQuotes(pool, groups) {
  const questions = new Map(pool.cases.map(q=>[q.id,q]));
  const result = {};
  for (const mode of ['hybrid','bm25f']) {
    const pooled=[], sourceDelivered=[];
    for (const row of groups.find(g=>g.phase===mode).rows) {
      const q = questions.get(row.id);
      const docs = [...new Set(q.gold.map(g=>g.doc))];
      assert.equal(docs.length,row.gold.length);
      q.gold.forEach((gold,i)=>{
        const source = row.gold[docs.indexOf(gold.doc)];
        const hits = q[row.route];
        assert.equal(source.firstBlock,hits.findIndex(h=>h.doc===gold.doc)+1);
        if (!hits.some(h=>h.doc===gold.doc && h.content.includes(gold.text))) return;
        const id = q.id+'#'+(i+1);
        pooled.push(id);
        if (source.delivered) sourceDelivered.push(id);
      });
    }
    result[mode]={pooled,sourceDelivered};
  }
  return result;
}

export function totals(group) {
  const {rows, slots, peakWaitersAfterWave} = group;
  const positive = rows.filter(q => q.gold.length);
  const negative = rows.filter(q => !q.gold.length && !q.error);
  const gold = positive.flatMap(q => q.gold);
  const times = rows.map(q => q.ms).sort((a,b)=>a-b);
  assert.equal(new Set(rows.map(q=>q.id)).size, rows.length);
  for (const q of rows) {
    assert.deepEqual(Object.keys(q).sort(),
      ['candidates','eligible','error','gold','id','ms','responseDigest','returned','route']);
    assert(/^[\w-]+$/.test(q.id) && /^[0-9a-f]{64}$/.test(q.responseDigest));
    assert(Number.isFinite(q.ms) && q.ms>=0 && ['hybrid','bm25f'].includes(q.route));
    assert(q.eligible<=q.candidates && q.candidates<=30 && q.returned===(q.error?0:Math.min(3,q.eligible)));
    assert(!q.error || /^TOOL_[A-Z_]+$/.test(q.error));
    for (const g of q.gold) {
      assert.deepEqual(Object.keys(g).sort(),[...keys].sort());
      assert(g.firstBlock>=0 && g.firstBlock<=30 && g.rank>=0 && g.rank<=q.eligible);
      assert(!g.rank || g.firstBlock);
      assert.equal(g.delivered,!q.error && g.rank>0 && g.rank<=3);
      assert((group.phase?.startsWith('independent-') ? g.quotes===0 : g.quotes>0)
        && g.verbatim>=0 && g.verbatim<=g.quotes && (!g.verbatim || g.delivered));
    }
  }
  return {
    n:rows.length, slots, p95:times[Math.ceil(times.length*.95)-1], failures:count(rows,q=>q.error),
    over2500:count(rows,q=>q.ms>=2500), lexical:count(rows,q=>q.route==='bm25f'), peakWaitersAfterWave,
    gold:gold.length, at30:count(gold,g=>g.firstBlock), admitted:count(gold,g=>g.rank),
    top3:count(gold,g=>g.rank>0 && g.rank<=3), delivered:count(gold,g=>g.delivered),
    quotes:gold.reduce((n,g)=>n+g.quotes,0), verbatim:gold.reduce((n,g)=>n+g.verbatim,0),
    full:count(positive,q=>q.gold.every(g=>g.delivered)), positive:positive.length,
    falseReturns:count(negative,q=>q.returned), negatives:negative.length,
  };
}

export function compare({before,after}, {allowNewCandidates=false,extra=[]}={}) {
  const phases = {};
  for (const phase of [...stages,...extra]) {
    const get = data => data.groups.find(g=>g.phase===phase);
    const a = get(before), b = get(after);
    const identity = group => group.rows.map(q=>[q.id,q.gold.map(g=>g.quotes)]);
    assert.deepEqual(identity(a),identity(b),'Question set changed');
    assert.equal(a.slots,b.slots);
    const gained=[], lost=[], changedRoute=[], fixedNegative=[], brokenNegative=[];
    a.rows.forEach((q,i)=>{
      const next=b.rows[i];
      if (q.route!==next.route) changedRoute.push(q.id);
      else if (!allowNewCandidates || q.route==='bm25f')
        assert.deepEqual(q.gold.map(g=>g.firstBlock),next.gold.map(g=>g.firstBlock),'Candidate stage changed');
      if (q.error || next.error) return;
      if (!q.gold.length) {
        if (q.returned && !next.returned) fixedNegative.push(q.id);
        if (!q.returned && next.returned) brokenNegative.push(q.id);
      }
      q.gold.forEach((g,j)=>{
        if (g.delivered!==next.gold[j].delivered)
          (g.delivered?lost:gained).push(q.id+'#'+(j+1));
      });
    });
    const result = {before:totals(a),after:totals(b),gained,lost,changedRoute,fixedNegative,brokenNegative};
    if (['hybrid','bm25f'].includes(phase)) {
      const old = before.visible[phase], updated = after.visible[phase];
      assert.equal(new Set(old).size,result.before.verbatim);
      assert.equal(new Set(updated).size,result.after.verbatim);
      result.lostQuotes = old.filter(k=>!updated.includes(k));
      result.gainedQuotes = updated.filter(k=>!old.includes(k));
      const detail = (rows, data) => ({
        both:count(rows,q=>q.gold.length===2 && q.gold.every(g=>g.delivered)),
        dual:count(rows,q=>q.gold.length===2),
        pooled:data.quoteStages[phase].pooled.length,
        inDeliveredSource:data.quoteStages[phase].sourceDelivered.length,
        outsidePool:data.visible[phase].filter(k=>!data.quoteStages[phase].sourceDelivered.includes(k)),
        examples:rows.filter(q=>special.includes(q.id)).map(q=>({id:q.id,returned:q.returned,gold:q.gold})),
      });
      Object.assign(result.before,detail(a.rows,before));
      Object.assign(result.after,detail(b.rows,after));
    }
    phases[phase] = result;
  }
  return phases;
}

function collect(tag) {
  assert(/^source-check-[\w-]{6}$/.test(tag));
  const work = join(root,'.runtime',tag);
  assert.equal(realpathSync(work),join(realpathSync(root),'.runtime',tag));
  const {corpus, counts, modelArtifact, javaVersion, imageId, pgImage, node} = read(join(work,'session.json'));
  const load = name => read(join(work,'out',name+'.json'));
  const probeSha = createHash('sha256').update(readFileSync(join(root,'scripts/SourceQuotes.java'))).digest('hex');
  const data = {corpus, counts, modelArtifact, javaVersion, imageId, pgImage, node, probeSha};
  const pool = load('pool');
  const negatives = read(join(root,'backend/src/test/resources/rag-corpus/full-library-answerability.json'))
    .cases.filter(q=>!q.answerable).map(q=>q.id).sort();
  assert.equal(negatives.length,11);
  for (const key of ['before','after']) {
    const groups = ['hybrid','bm25f','lock'].flatMap(mode=>load(key+'-'+mode));
    const hashes = Object.fromEntries(Object.entries(load(key+'-hashes')).map(([k,v])=>[k.split('/').at(-1),v]));
    const visible = load(key+'-quotes');
    assert(Object.entries(hashes).every(([k,s])=>/^[\w.-]+$/.test(k) && /^[0-9a-f]{64}$/.test(s)));
    assert(Object.values(visible).flat().every(s=>/^[\w-]+#\d+$/.test(s)));
    for (const g of groups) {
      const s = totals(g);
      if (['bm25f','hybrid'].includes(g.phase)) {
        assert.equal(s.n,151);
        assert.equal(s.quotes,175);
        assert.deepEqual(g.rows.filter(r=>!r.gold.length).map(r=>r.id).sort(),negatives);
      }
    }
    data[key] = {hashes,groups,visible,quoteStages:locateQuotes(pool,groups)};
  }
  return data;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [tag, option] = process.argv.slice(2);
  const data = tag ? collect(tag) : read(evidence);
  const report = compare(data);
  if (tag && option==='--archive') writeFileSync(evidenceOutput(tag, 'source-check.json'),JSON.stringify(data)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report,null,2));
}
