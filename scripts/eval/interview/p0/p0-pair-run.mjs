// 只给已固定的两场 e01 分配目录。基线交接文件在六轮成功且每笔回执均已落盘后才创建。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pairBatches, pairLimits, retryBatches, retryLimits, retryOpening,
  v3Batches, v3Limits } from './p0-session-budget.mjs';
import { reserve, settle, sha } from './p0-design.mjs';
import { readArchived } from '../../../evidence-archive.mjs';
import { collectSession } from '../../../p0-session-study.mjs';
import { pairReport } from '../../../p0-pair-study.mjs';

// 本次授权仅接续原场第 3 轮 FINAL 出站前中断。实跑还须与原机逐笔账本完全相符。
function checkOpening(runtime, real) {
  const data = JSON.parse(readArchived('p0-prefix/pair.json.gz'));
  const protocol = '99196496202223cae589057a12a85130efed2c3ca072fd5351828d072ac7b8d2';
  const report = pairReport(data,protocol);
  assert.deepEqual(report.budget,{ ...retryOpening, unknown:0 });
  assert(!report.arms.pairSession.started);
  const { stop,plan } = data.pairFinal;
  assert(stop.reason === 'TLS_PREFLIGHT' && stop.round === 3 && stop.phase === 'FINAL');
  if (real) {
    const dir = join(runtime,'p0-live-pair');
    assert(!existsSync(dir + '-candidate') && !existsSync(join(dir,'active')));
    assert.equal(sha(readFileSync(join(dir,'usage.jsonl'),'utf8')),
      'ff8d77570ccd3d129c8bdb97e3cd572b379392a108a2be07c488b30c37469a78');
    assert.deepEqual(collectSession(dir,{ batch:'pairFinal',layout:'FINAL_PREFIX',limits:pairLimits }), data.pairFinal);
  }
  return plan;
}

export function firstArm(usage, row, baseline = 'pairFinal') {
  const retry = baseline === 'pairFinalRetry';
  assert(retry || baseline === 'pairFinal' || baseline === 'v3Final');
  const limits = retry ? retryLimits : baseline === 'v3Final' ? v3Limits : pairLimits;
  const opening = retry ? retryOpening : { count:0, spent:0 };
  const events = usage.trimEnd().split('\n').map(JSON.parse);
  assert(row.status === 'SUCCEEDED' && row.id === 'e01' && row.rounds.length === 6);
  const attempts = row.rounds.flatMap((round,i) => {
    assert(round.round === i + 1 && round.status === 'SUCCEEDED' && round.attempts === round.ledger.length);
    return round.ledger.map(e => e.attempt);
  });
  assert(attempts.length >= 12 && attempts.length <= limits.perArm && row.attempts === attempts.length);
  assert.equal(new Set(attempts).size, attempts.length);
  assert.equal(events.length, attempts.length * 2);
  let spent = opening.spent;
  for (const [count,id] of attempts.entries()) {
    const a = events[2*count], b = events[2*count+1];
    for (const e of [a,b]) assert(e.name === baseline && e.caseId === 'e01' && e.attempt === id);
    assert(a.kind === 'RESERVED' && a.maxOutputTokens === 3000);
    reserve({ count:opening.count + count, spent }, a.requestBytes, a.maxOutputTokens, limits);
    assert(b.kind === 'REPORTED' && b.httpStatus === 200);
    const split = [b.prompt_cache_hit_tokens,b.prompt_cache_miss_tokens];
    assert(split.every(n => Number.isSafeInteger(n) && n >= 0) && split[0]+split[1] === b.prompt_tokens);
    spent += settle({ input:b.prompt_tokens, output:b.completion_tokens, total:b.total_tokens,
      bytes:a.requestBytes, maxOutput:a.maxOutputTokens });
  }
  return { spent, count:opening.count + attempts.length, held:0 };
}

export function pairRun(runtime, real, name, extra) {
  const retry = Object.hasOwn(retryBatches,name);
  const v3 = Object.hasOwn(v3Batches,name);
  assert(retry || v3 || Object.hasOwn(pairBatches,name));
  const baseline = v3 ? 'v3Final' : retry ? 'pairFinalRetry' : 'pairFinal';
  const limits = v3 ? v3Limits : retry ? retryLimits : pairLimits;
  const first = name === baseline;
  assert.equal(extra.length, !first && !real ? 1 : 0);
  if (!first && !real) assert.match(extra[0], /^p0-live-probe-[a-zA-Z0-9]{6}$/);
  const original = retry && checkOpening(runtime,real);
  const base = real ? join(runtime,v3 ? 'p0-live-v3' : retry ? 'p0-live-pair-retry' : 'p0-live-pair')
    : first ? mkdtempSync(join(runtime,'p0-live-probe-')) : join(runtime,extra[0]);
  if (first && real) {
    assert(!existsSync(base + '-candidate'));
    mkdirSync(base);
  }
  assert.equal(realpathSync(base),base);
  // P0Study 限定输出为 .runtime/p0-live-* 的直属目录。次臂沿用同一根名加后缀。
  const dir = first ? base : base + '-candidate', control = base;
  const receipt = join(base,'handoff.json');
  const read = file => {
    const path = join(control,file);
    assert.equal(realpathSync(path),path);
    return readFileSync(path,'utf8');
  };
  function handoff() {
    const usage = read('usage.jsonl'), rows = read(baseline + '-rows.json'), plan = read(baseline + '.json');
    const prior = JSON.parse(plan);
    assert(prior.real === real && prior.variant === pairBatches.pairFinal.variant);
    assert.deepEqual(prior.limits,limits);
    assert(!existsSync(join(control,baseline + '-stop.json')));
    return { budget:firstArm(usage,JSON.parse(rows)[0],baseline), digest:sha(JSON.stringify([plan,usage,rows])) };
  }
  let opening = retry ? retryOpening : { count:0, spent:0, held:0 };
  if (!first) {
    assert(!existsSync(join(control,'active')) && realpathSync(receipt) === receipt);
    const prior = handoff();
    assert.deepEqual(prior,JSON.parse(readFileSync(receipt,'utf8')));
    opening = prior.budget;
  }
  // 独占创建，无覆盖、续跑或跨额度复用。
  if (!first) mkdirSync(dir);
  return { dir, pair:{ name,...opening },
    verify(plan) {
      if (v3) {
        assert.equal(plan.variant, v3Batches[name].variant);
        assert.deepEqual(plan.limits,limits);
      }
      if (original) for (const k of ['source','fixture','config','driver','study','arm','model','thinking','run'])
        assert.deepEqual(plan[k],original[k], 'Original configuration mismatch: '+k);
      if (first) return;
      const prior = JSON.parse(read(baseline + '.json'));
      for (const k of ['real','source','protocol','fixture','config','driver','study','arm','model','thinking','run'])
        assert.deepEqual(plan[k],prior[k], 'Pair configuration mismatch: '+k);
    },
    finish(budget) {
      if (!first) return;
      const data = handoff();
      assert.deepEqual(data.budget,budget);
      writeFileSync(receipt, JSON.stringify(data), { flag:'wx', flush:true });
    },
  };
}
