import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { budgets, routes, historical, frozen, hits, visible } from './phase3-pool.mjs';
import { negatives } from './phase3-negative.mjs';
import { examples } from './phase3-rubric.mjs';
import { summarizeWindows, summarizeAnswers, yuan } from './phase3-metrics.mjs';

const read=name=>JSON.parse(readFileSync(new URL('../docs/evidence/phase3/'+name+'.json',import.meta.url)));
const ranking=read('ranking'), manifest=read('manifest'), windows=read('windows');
const answers=read('answers'), summary=read('summary');
const byId=new Map(ranking.map(r=>[r.id,r]));

test('frozen corpus, exact ranks and same-pool cross encoder are independently checkable',()=>{
  assert.equal(manifest.fixtureSha256,historical.fixtureSha256);
  assert.deepEqual(manifest.environment.corpus,historical.corpus);
  assert.match(manifest.environment.counts,/budget-new:512\|508\|12139$/);
  assert.equal(byId.size,140);
  assert.equal(ranking.flatMap(r=>r.labels).length,175);
  for (const row of ranking) {
    for (const route of routes) {
      const ref=frozen.get(row.id+'/'+route);
      assert.deepEqual(row.ranks[route],ref.rankedIds);
      assert.equal(row.labels.length,ref.gold.length);
    }
    assert.deepEqual([...row.ranks.rerank].sort(),[...row.ranks.hybrid].sort());
    assert(row.rerankMs>0 && row.overflow>=0);
  }
});

test('a citation must fit a single span from its exact block, without stitching or split surrogate pairs',()=>{
  const labels=[[[3,2,8]]];
  assert.deepEqual(hits(labels,[[3,2,5],[3,5,8],[4,2,9]]),[false]);
  assert.deepEqual(hits(labels,[[3,1,8]]),[true]);
  assert.deepEqual(hits(labels,[[3,2,7]]),[false]);
  assert.throws(()=>visible([[1,0,1]],{1:{body:'😀'}}));
  assert.deepEqual(visible([[1,0,2]],{1:{body:'😀'}}),['😀']);
});

test('all budget windows preserve candidate order, baseline visibility and full failure denominators',()=>{
  assert.equal(windows.length,6720);
  const seen=new Set();
  for (const w of windows) {
    const row=byId.get(w.id);
    const key=[w.id,w.route,w.budget,w.strategy].join('/');
    assert(!seen.has(key));
    seen.add(key);
    assert(budgets.includes(w.budget) && w.tokens>0 && w.tokens<=w.budget);
    let index=-1, end=0;
    for(const [id,a,b] of w.spans) {
      const p=row.ranks[w.route].indexOf(id);
      assert(p>=0 && (p>index || (p===index && a>=end)));
      assert(a>=0 && a<b);
      index=p; end=b;
    }
    assert.deepEqual(hits(row.labels,w.spans),w.hit);
    assert.equal(w.outsidePool+w.unseen+w.partial+w.hit.filter(Boolean).length,row.labels.length);
    assert(w.packMs>0 && w.totalMs>=w.rankMs);
    if(w.route!=='rerank' && w.strategy==='prefix') {
      const ref=frozen.get(w.id+'/'+w.route);
      const old=ref.windows.find(s=>s.budget===w.budget);
      assert.equal(old.tokens,w.tokens);
      assert.deepEqual(w.hit,ref.gold.map(p=>p.rank>0 &&
        (p.rank<old.kept || (p.rank===old.kept && p.end<=old.lastChars))));
    }
  }
  assert.deepEqual(summarizeWindows(windows),summary.retrieval);
});

test('all 35 frozen questions have four independent model responses at each budget',()=>{
  const order=new Map(manifest.answers.order);
  const ids=new Set([...examples,...negatives].map(r=>r.id));
  assert.equal(answers.length,420);
  assert.equal(order.size,answers.length);
  const seen=new Set();
  for(const r of answers) {
    assert(ids.has(r.id) && !seen.has(r.key));
    seen.add(r.key);
    assert.equal(r.key,[r.id,r.budget,r.strategy].join('/'));
    assert.equal(r.digest,order.get(r.key));
    assert.equal(r.model,'deepseek-flash');
    assert.equal(r.negative,negatives.some(c=>c.id===r.id));
    assert.equal(r.input+r.output,r.tokens);
    assert(r.input>=r.cached && r.cached>=0 && yuan(r)>0 && r.ms>0);
    assert(!('reply' in r || 'answer' in r || 'contexts' in r));
    if (!r.negative) {
      const w=windows.find(w=>w.id===r.id && w.budget===r.budget &&
        (r.strategy==='rerank' ? w.route==='rerank' && w.strategy==='prefix'
          : w.route==='hybrid' && w.strategy===r.strategy));
      assert.equal(r.digest,w.digest);
      assert.deepEqual(r.hit,w.hit);
      assert.equal(r.checked.passed,r.checked.correct && r.checked.supported);
    } else if (r.checked.passed) assert(r.checked.refused);
  }
  assert.deepEqual(summarizeAnswers(answers),summary.answers);
});
