// 离线核对正式实验的实际请求配置和逐题分母。开发试跑不会作为正式采样。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cases } from './behavior-cases.mjs';
import { cases as extra } from './quality-holdout.mjs';
import { sources } from './quality-review.mjs';
import { qualityLedger } from './quality-ledger.mjs';
import { readStudyFile } from './study-fixtures.mjs';

const home=new URL('../docs/evidence/quality-study/',import.meta.url);
const read=file=>readStudyFile(new URL(file,home)).replaceAll('\r\n','\n');
const json=file=>JSON.parse(read(file));
const lines=file=>read(file).trim().split('\n').map(x=>JSON.parse(x));
const sha=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');

test('new and old cohorts used a single frozen artifact with mirrored orders and the declared prompts',()=>{
  const freeze=read('freeze.md');
  const [previous]=lines('../cache-recovery/tuned-pairs-1-10-2/config.jsonl');
  const all=['blind-dev','blind-heldout','blind-new'].flatMap(sources);
  assert.equal(all.length,14);
  for (const name of all) {
    const plan=json(name+'/plan.json');
    const opposite=json(name.replace(/^(base|tuned)-/,plan.version==='base'?'tuned-':'base-')+'/plan.json');
    assert.deepEqual(plan.waves,[...opposite.waves].reverse());
    assert.deepEqual(plan.waves.flat().sort(),[...plan.selected].sort());
    assert.equal(plan.slots,5);
    const samples=plan.independent?extra:cases.filter(c=>c.split===(plan.first===1?'dev':'heldout'));
    assert.equal(plan.fixture,sha(samples));
    assert.deepEqual(plan.selected,[...new Set(samples.map(c=>c.family))]);
    const configs=lines(name+'/config.jsonl');
    assert.equal(configs.length,1);
    const [config]=configs;
    assert.equal(config.claimBinding.layout,plan.layout.toUpperCase());
    if (plan.version==='base') assert.deepEqual(config.claimBinding,previous.claimBinding);
    for (const key of ['prompt','templateSha256','policy','loopPolicy','decisionProtocol','toolset'])
      assert.deepEqual(config[key],previous[key]);
    for (const value of [plan.artifact,plan.runner,config.claimBinding.templateSha256]) assert(freeze.includes(value));
  }
});

test('the full ledger includes every pilot, failure and supplementary call exactly once',()=>{
  const ledger=qualityLedger();
  assert.equal(JSON.stringify(ledger,null,2)+'\n',read('ledger.json'));
  assert.equal(ledger.groups.pilots.batches,5);
  assert.equal(ledger.groups.pilots.requests,788);
  assert.equal(ledger.total.requests,ledger.total.reported+ledger.total.unknownUsage);
  assert.equal(ledger.total.input,ledger.total.cacheHit+ledger.total.cacheMiss+ledger.total.cacheUnclassifiedInput);
  assert.equal(ledger.groups.formal.batches,12);
  assert.equal(ledger.groups.independent.batches,2);
});

test('proposals rejected by the server do not count as committed technical judgments',()=>{
  const traces=lines('trace.jsonl');
  const rejected=traces.find(r=>r.batch==='tuned-pairs-1-10-2' && r.label==='catalog-miss-wrong');
  assert(rejected.lastProposalRejected);
  assert.equal(rejected.submitted,'NOT_COMMITTED');
  assert(rejected.attempts.some(t=>t.technicalChecks?.some(c=>c.sources?.includes('INVALID'))));
  for (const row of traces) {
    if (row.failure) assert.equal(row.submitted,'NOT_COMMITTED');
    if (row.submitted==='CONTRADICTED')
      assert(row.claims.some(c=>c.dimension==='TECHNICAL_CORRECTNESS'&&c.status==='DISPUTED'));
  }
  assert.equal(traces.length,json('ledger.json').total.commands);
});

test('the old and new evaluations have separate fixed denominators including failed cases',()=>{
  const old=json('quality.json').all.versions;
  const independent=json('independent-quality.json').all.versions;
  for (const version of ['base','tuned']) {
    const main=old[version],fresh=independent[version];
    assert.equal(main.first.n,120);
    assert.equal(main.byKind.wrong.n,20);
    const triples=Object.values(main.repeat.byLabel);
    assert.equal(triples.length,20);
    assert(triples.every(samples=>samples.length===3));
    assert.equal(fresh.first.n,60);
    assert.equal(fresh.byKind.wrong.n,10);
    assert.equal(Object.keys(fresh.repeat.byLabel).length,0);
    for (const s of [main,fresh]) for (const k of Object.values(s.byKind))
      assert.equal(Object.values(k.outcomes).reduce((n,v)=>n+v,0),k.n);
  }
});
