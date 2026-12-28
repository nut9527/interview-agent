// 一次性重开只写新增的两臂。首场失败保留原档，每次复算均先按旧协议独立审计。
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './dev.mjs';
import { readArchived } from './evidence-archive.mjs';
import { encode } from './evidence-codec.mjs';
import { sha } from './eval/interview/p0/p0-design.mjs';
import { auditArms, collectArms, pairReport } from './p0-pair-study.mjs';
import { sessionStats } from './p0-session-study.mjs';

const home = join(PROJECT_ROOT, 'docs/evidence/p0-prefix');
const limits = { cap:180000, limit:32, perArm:13 };
const layouts = { pairFinalRetry:'FINAL_PREFIX', pairSessionRetry:'SESSION_PREFIX' };
const digest = name => sha(readFileSync(join(home, name), 'utf8').replaceAll('\r\n', '\n'));
const original = JSON.parse(readArchived('p0-prefix/pair.json.gz'));
const prior = pairReport(original, digest('pair.md'));
const failed = original.pairFinal;
assert.deepEqual(prior.budget, { count:6, spent:23471, held:0, unknown:0 });
assert.deepEqual(Object.keys(original), ['pairFinal']);
assert(failed.row.status === 'FAILED' && prior.arms.pairFinal.observed.cacheReported === 6);
assert.deepEqual([failed.stop.reason, failed.stop.round, failed.stop.phase], ['TLS_PREFLIGHT', 3, 'FINAL']);

function baselineAll(data, retry) {
  const first = prior.arms.pairFinal;
  const calls = [...failed.calls, ...data.calls];
  const summarize = list => sessionStats({ calls:list }, null).observed;
  const observed = summarize(calls);
  // 两场都有第 1 轮等同号轮次，分别去重后再相加。未收到轮次记录时不能推算轮率。
  const add = key => retry[key] == null ? null : first[key] + retry[key];
  const sentRounds = add('sentRounds'), repairRounds = add('repairRounds');
  const finished = Number(retry.complete);
  return { sessions:2, finished, failed:2 - finished, observed,
    bands:data.row && { '1':summarize(calls.filter(c => c.round === 1)),
      '2-6':summarize(calls.filter(c => c.round >= 2)), '4-6':summarize(calls.filter(c => c.round >= 4)) },
    budget:{ ...retry.budget, count:observed.requests, spent:observed.tokens },
    sentRounds, repairRounds, repairRoundPct:sentRounds ? Number((100 * repairRounds / sentRounds).toFixed(4)) : null,
    rejections:add('rejections'), tools:add('tools'),
    rejectedByKind:retry.rejectedByKind ? Object.fromEntries(['action','validation'].map(kind =>
      [kind, first.rejectedByKind[kind] + retry.rejectedByKind[kind]])) : null,
    perFinished:{ tokens:finished ? observed.tokens / finished : null,
      uncached:finished ? observed.uncached / finished : null } };
}

// 仅重开基线的首次 ACTION。分段是序列化 messages 的字节数，不能当作命中 Token。
function lateActionGrowth({ row, calls }) {
  if (!row) return null;
  const rounds = calls.filter(c => c.phase === 'ACTION').map(c => {
    const parts = c.trace.parts.filter(p => p.i === 1 && p.role === 'user');
    const bytes = label => parts.filter(p => p.label === label).reduce((n,p) => n + p.bytes, 0) || null;
    const untrustedEvidenceBytes = bytes('untrustedEvidence'), turnBytes = bytes('turn');
    const messageBytes = c.trace.bytes;
    const split = c.cached != null && c.uncached != null && c.cached + c.uncached === c.input;
    return { round:c.round, input:c.input ?? null, cached:split ? c.cached : null, uncached:split ? c.uncached : null,
      firstChange:c.change?.first ?? null, prefixBytes:c.change?.prefix ?? null, suffixBytes:c.change?.suffix ?? null,
      messageBytes, untrustedEvidenceBytes, turnBytes,
      otherBytes:untrustedEvidenceBytes == null || turnBytes == null ? null : messageBytes - untrustedEvidenceBytes - turnBytes };
  });
  if (!rounds.length) return null;
  const from = rounds.find(r => r.round === 3), to = rounds.find(r => r.round === 6);
  const fields = ['input','cached','uncached','messageBytes','untrustedEvidenceBytes','turnBytes','otherBytes'];
  const delta3To6 = from && to ? Object.fromEntries(fields.map(k =>
    [k, from[k] == null || to[k] == null ? null : to[k] - from[k]])) : null;
  return { rounds, delta3To6 };
}

export function pairRetryReport(data, protocol) {
  const retry = data.pairFinalRetry;
  assert(retry && Date.parse(retry.plan.started) > Date.parse(failed.plan.started));
  for (const key of ['fixture','config','driver','source']) assert.equal(retry.plan[key], failed.plan[key]);
  const attempts = new Set([...failed.calls.map(c => c.attempt), failed.stop.attempt]);
  const result = auditArms(data, protocol, { layouts, limits, opening:prior.budget, attempts });
  const { count, spent, held, unknown } = result.budget;
  return { ...result, priorBudget:{ ...prior.budget },
    retryBudget:{ count:count - prior.budget.count, spent:spent - prior.budget.spent, held, unknown },
    baselineAll:baselineAll(retry, result.arms.pairFinalRetry), lateActionGrowth:lateActionGrowth(retry) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, ...extra] = process.argv.slice(2);
  assert(!extra.length && ['--write','--check'].includes(flag));
  const data = flag === '--write' ? collectArms('p0-live-pair-retry', layouts, limits)
    : JSON.parse(readArchived('p0-prefix/pair-retry.json.gz'));
  const report = pairRetryReport(data, digest('pair-retry.md'));
  if (flag === '--write') {
    assert.equal(realpathSync(home), home);
    const { gzip } = encode(Buffer.from(JSON.stringify(data) + '\n'));
    writeFileSync(join(home, 'pair-retry.json.gz'), gzip, { flag:'wx' });
  }
  console.log(JSON.stringify(report));
}
