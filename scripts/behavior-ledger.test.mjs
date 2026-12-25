// 离线伪造用量事件，不读取成绩、密钥或实际账本。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { reconcile } from './behavior-ledger.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const model = 'deepseek-flash';
function interview() {
  const name = 'base-pairs-1-10-1', fingerprint = hash('config'), id = hash('outbound');
  return {
    name, plan:{model, batch:name, version:'base', mode:'pairs', artifact:hash('jar'), fixture:hash('cases'), limit:3},
    end:{requests:1,used:15,unknown:0}, config:[{fingerprint}],
    usage:[
      { kind:'RESERVED', attemptId:id, requestSha256:hash('request'), maxOutputTokens:10 },
      { kind:'REPORTED', attemptId:id, httpStatus:200, prompt_tokens:12, completion_tokens:3,
        total_tokens:15, prompt_cache_hit_tokens:8, prompt_cache_miss_tokens:4 },
    ],
    runs:[{batch:name,version:'base',mode:'pairs',fingerprint,calls:2,unknown:1,input:12,output:3,tokens:15,
      attempts:[{id,tokens:15,cache:8},{id:hash('blocked'),status:'FAILED',code:'MODEL_UNAVAILABLE'}]}],
  };
}
function blind(missing = false) {
  const name = 'blind-main' + (missing ? '-missing' : '');
  const mapping = [{id:'card',index:0,label:'topic'}];
  const options = { seed:'dev', batchSize:missing ? 1 : 4, maxAttempts:2 };
  const first = { batch:0, ids:['card'], requestSha256:hash('blind body'),
    binding:hash([options.seed,options.batchSize,options.maxAttempts,mapping]),
    attempt:1,status:'INVALID_REVIEW',usage:{input:7,output:2,tokens:9} };
  return {
    name, plan:{ model, judgeSha:hash('judge'), sourceSha:hash('input'), options,
      ...(missing ? {parent:'blind-main',batches:[]} : {batches:[interview().name]}) },
    mapping, ledger:[first,{ ...first, attempt:2, status:missing ? 'OK' : 'INVALID_REVIEW' }],
    summary:{calls:2,retries:1,input:14,output:4,tokens:18,unknownUsage:0},
  };
}

test('local blocks, invalid paid reviews, retries and a separate single-card recheck reconcile', () => {
  const ledger = reconcile([interview(),blind(),blind(true)]);
  assert.equal(ledger.batches.length, 3);
  assert.equal(ledger.interview.reported, 1);
  assert.equal(ledger.reviews.reported, 4);
  assert.deepEqual(ledger.total, {
    attempts:6,blocked:1,requests:5,reported:5,unknownUsage:0,input:40,output:11,tokens:51,
    cacheHit:8,cacheMiss:4,cacheUnclassifiedInput:28,
  });
});

test('unknown outbound usage remains distinct from local attempts even with no known tokens', () => {
  const b = interview();
  b.usage[1] = {kind:'UNKNOWN',attemptId:b.usage[0].attemptId};
  Object.assign(b.end,{used:0,unknown:1});
  Object.assign(b.runs[0],{input:0,output:0,tokens:0,unknown:2});
  b.runs[0].attempts[0] = {id:b.usage[0].attemptId};
  const {total} = reconcile([b]);
  assert.equal(total.attempts,2);
  assert.equal(total.blocked,1);
  assert.equal(total.requests,1);
  assert.equal(total.unknownUsage,1);
  assert.equal(total.reported,0);
});

test('reject orphan receipts, duplicate attempts, altered cache counts and impossible totals', () => {
  for (const mutate of [
    b => b.usage.pop(), b => b.usage.shift(), b => b.usage.push(b.usage[1]),
    b => b.runs.splice(0), b => b.runs.push(b.runs[0]), b => b.config.splice(0),
    b => b.usage[1].prompt_cache_miss_tokens++, b => b.runs[0].attempts[0].tokens++,
    b => b.runs[0].attempts[1].tokens = 1, b => b.runs[0].unknown--,
    b => b.end.used++, b => b.end.unknown++, b => b.plan.limit = 0,
  ]) {
    const b = interview();
    mutate(b);
    assert.throws(() => reconcile([b]));
  }
});

test('reject paid rechecks with missing parents and inconsistent blind bindings, retries or summaries', () => {
  assert.throws(() => reconcile([interview(),blind(true)]), /original/);
  for (const mutate of [
    b => b.mapping[0].id = 'other', b => b.ledger[0].status = 'OK',
    b => b.ledger[1].requestSha256 = hash('changed'), b => b.ledger[1].attempt++,
    b => b.ledger[0].usage.tokens++, b => b.summary.calls++, b => b.summary.output++,
  ]) {
    const b = blind();
    mutate(b);
    assert.throws(() => reconcile([interview(),b]));
  }
});
