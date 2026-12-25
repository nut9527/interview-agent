// 只读本次 Docker 运行产生的排名。正文不进入永久归档。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { PROJECT_ROOT as root } from './dev.mjs';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const json = path => JSON.parse(readFileSync(path, 'utf8'));
export const batches = [0,40,80,110,140];
export const budgets = [1000,2000,4000];
export const routes = ['bm25f','bge','hybrid'];
export const historical = json(join(root,'docs/evidence/global-token-budget.json'));
export const frozen = new Map(historical.details.filter(r => r.variant === 'new' && r.depth === 30)
  .map(r => [r.id + '/' + r.route,r]));
export function loadPool(path) {
  const dir = realpathSync(resolve(path));
  assert.equal(dirname(dir),join(realpathSync(root),'.runtime'));
  assert.match(basename(dir),/^phase3-pool-[0-9a-zA-Z_-]+$/);
  const env = json(join(dir, 'environment.json'));
  assert.equal(env.corpus.sha256, historical.corpus.sha256);
  const rows = [], chunks = {};
  for (const n of batches) {
    const b = json(join(dir, 'rank-' + n + '.json'));
    assert.equal(b.fixture,historical.fixtureSha256);
    for (const row of b.rows) {
      assert.equal(row.labels.length === 0,row.cohort === 'negative');
      for (const route of routes) {
        const ids = row.ranks[route];
        assert(ids.length <= 30 && new Set(ids).size === ids.length && ids.every(id => b.chunks[id]));
        if (row.cohort !== 'negative') {
          const ref = frozen.get(row.id + '/' + route);
          assert.deepEqual(ids,ref.rankedIds,'Rank drift ' + row.id + '/' + route);
          assert.equal(row.labels.length,ref.gold.length);
        }
      }
      rows.push(row);
    }
    for (const [key,val] of Object.entries(b.chunks)) {
      if (chunks[key]) assert.deepEqual(chunks[key],val);
      chunks[key] = val;
    }
  }
  assert.equal(new Set(rows.map(q=>q.id)).size,151);
  assert.equal(rows.length,151);
  assert.equal(rows.reduce((n,r)=>n+r.labels.length,0),175);
  return {dir,rows,chunks,env};
}
export function visible(spans,chunks) {
  return spans.map(([id,a,b]) => {
    const body = chunks[id].body;
    assert(Number.isInteger(a) && a >= 0 && a < b && Number.isInteger(b) && b <= body.length);
    const text = body.slice(a,b);
    assert.equal(Buffer.from(text).toString(),text,'Broken UTF-16');
    return text;
  });
}
export function hits(labels,spans) {
  return labels.map(options => options.some(([key,start,end]) =>
    spans.some(([id,a,b]) => id === key && a <= start && end <= b)));
}
export function verifyWindow(w, row, chunks) {
  const ids = row.ranks[w.route];
  const order = w.spans.map(([id])=>ids.indexOf(id));
  assert(order.every((p,i)=>p>=0 && (!i || p>order[i-1] ||
    (p===order[i-1] && w.spans[i][1]>=w.spans[i-1][2]))));
  assert(budgets.includes(w.budget) && w.tokens >= 0 && w.tokens<=w.budget);
  assert(['prefix','compact','paragraph','prose'].includes(w.strategy));
  const hit = hits(row.labels, w.spans);
  if (row.cohort !== 'negative' && w.strategy === 'prefix' && w.route !== 'rerank') {
    const ref = frozen.get(row.id + '/' + w.route);
    const old = ref.windows.find(a=>a.budget===w.budget);
    assert.equal(w.tokens,old.tokens);
    assert.equal(w.spans.length,old.kept);
    assert.deepEqual(hit,ref.gold.map(p=>p.rank>0 && (p.rank<old.kept ||
      (p.rank===old.kept && p.end<=old.lastChars))), 'Baseline drift ' + row.id);
  }
  return {...w,hit, digest:hash(JSON.stringify(visible(w.spans,chunks)))};
}
