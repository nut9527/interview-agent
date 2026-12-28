// 只读归档，独立从零起算。模拟只提供 UTF-8 请求结构，不使用模拟用量或命中数。
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { readArchived } from '../../../evidence-archive.mjs';
import { model, reserve, settle } from './p0-design.mjs';
import { minimumToFinish } from './p0-prefix.mjs';
import { archived, audit } from '../../../p0-prefix-study.mjs';
import { envelope } from './p0-session-plan.mjs';

const load = file => JSON.parse(readArchived(file + '.json.gz'));
const sum = (xs, key) => xs.reduce((n, x) => n + x[key], 0);
const hold = c => reserve({ spent:0, count:0 }, c.bytes, c.maxOutput);
const escaped = text => Buffer.byteLength(JSON.stringify(text)) - 2;

// sessionV3 纯本地模拟。扣掉原问答、路由、目录、证据表和交接消息。末轮 true 少一字节。
// 路由按能力对齐，模拟的第 4、5 轮与 prefixFinalRecovery 顺序相反。
const frame = { ACTION:5633, FINAL:4726 };
const routing = [705,691,499,507,514,502];
const skills = ['experience','experience','problem','expertise','collaboration','delivery'];

function projection(ref) {
  assert.deepEqual(ref.rounds.map(s => s.competency), skills);
  assert.equal(ref.calls.length, 12);
  return ref.rounds.map(({ answer, candidates }, i) => {
    const [action, final] = ref.calls.slice(2*i, 2*i+2);
    assert.deepEqual([action.phase, final.phase, action.round, final.round], ['ACTION','FINAL',i+1,i+1]);
    const parts = final.trace.parts, turns = parts.filter(p => p.label === 'turn');
    assert.equal(turns.length, 3*i + 2);
    // 基线 FINAL 的每组原问、原答、反馈只取前两条。取证仍保留目录与证据表。
    const dialogue = sum(turns.filter((_, n) => n % 3 !== 2), 'bytes') - Number(i === 5);
    const catalog = sum(action.trace.parts.filter(p => ['evidenceCatalog','manifest'].includes(p.label)), 'bytes');
    const transition = parts.find(p => p.i === 3 && p.role === 'user').bytes;
    // RULE 移入系统段，交接保留换行。本题六答均短，控制内副本与完整末答相同。
    assert(answer.length <= 320);
    const duplicate = escaped(',"untrustedLatestAnswer":' + JSON.stringify(answer));
    const targets = candidates.length ? escaped('\nallowedTargetIds=' + JSON.stringify(candidates)) : 0;
    const delta = -525 - duplicate + targets;
    return { duplicate, targets, delta,
      ACTION:frame.ACTION + dialogue + routing[i] + catalog,
      FINAL:frame.FINAL + dialogue + parts.find(p => p.label === 'agentRouting').bytes + transition + delta };
  });
}

function calibration(trial, retry) {
  const rates = {};
  for (const phase of ['ACTION','FINAL','ACTION_REPAIR','FINAL_REPAIR']) {
    const rows = trial.calls.filter(c => c.phase === phase);
    // 只用首版普通短提示，排除回退到长提示的第 3 轮 FINAL。
    // 修复样本少，合并首版和同题补跑的同阶段真实回执。
    const sample = phase.endsWith('_REPAIR') ? [...rows, ...retry.calls.filter(c => c.phase === phase)]
      : rows.filter(c => c.trace.parts[0].sha === rows[0].trace.parts[0].sha);
    sample.forEach(settle);
    rates[phase] = { count:sample.length, input:sum(sample,'input'), bytes:sum(sample,'bytes') };
  }
  return rates;
}

function estimate(c, bytes, rate) {
  const { phase, round, output, maxOutput } = c;
  const input = Math.ceil(bytes * rate.input / rate.bytes);
  return { phase, round, bytes, input, output, maxOutput, total:input + output };
}

function paths(ref, retry, projected, rates) {
  const baseline = ref.calls;
  const v3 = baseline.map(c => estimate(c, projected[c.round-1][c.phase], rates[c.phase]));
  const [a, ar, f, fr] = retry.calls;
  assert.deepEqual([a.phase,ar.phase,f.phase,fr.phase], ['ACTION','ACTION_REPAIR','FINAL','FINAL_REPAIR']);
  assert.equal(f.trace.parts.find(p => p.i === 5).bytes, baseline[1].trace.parts.find(p => p.i === 3).bytes);
  const overhead = c => c.bytes - c.trace.bytes;
  const tools = overhead(a) - overhead(ar);
  const rejected = retry.calls.at(-1), stop = retry.stop;
  assert.deepEqual([rejected.round,rejected.phase,stop.reason,stop.round,stop.phase], [6,'ACTION','BUDGET',6,'ACTION']);
  // 同一错误沿用真实草稿和校验反馈。V3 只改交接，不再压缩修复尾。
  // 模拟的尾长为 420+1859 / 792+3194，草稿与候选不同，不能直接替换。
  // 末轮修复未出站，仅用待发长度反推原错误输出与反馈，不记为真实消耗。
  const tails = { tools, firstAction:ar.trace.bytes - a.trace.bytes, final:fr.trace.bytes - f.trace.bytes,
    lastAction:stop.requestBytes - rejected.bytes + tools };
  const first = [a,ar,f,fr,...baseline.slice(2)];
  // V3 转到 FINAL 时跳过取证草稿与校验反馈。首轮结束后两侧回到同一条成功轨迹。
  const firstV3 = [estimate(a,v3[0].bytes,rates.ACTION),
    estimate(ar,v3[0].bytes + tails.firstAction - tools,rates.ACTION_REPAIR),
    estimate(f,v3[1].bytes,rates.FINAL), estimate(fr,v3[1].bytes + tails.final,rates.FINAL_REPAIR), ...v3.slice(2)];
  function late(calls, compact) {
    const [action, final] = calls.slice(-2);
    const repair = estimate({ ...action, phase:'ACTION_REPAIR' },
      action.bytes + tails.lastAction - tools, rates.ACTION_REPAIR);
    // 末轮修复成功输出沿用成功样本，首次失败输出沿用同题末轮拒绝回执。
    const failed = { ...action, output:rejected.output, total:action.input + rejected.output };
    const end = compact ? final : estimate(final, final.bytes + tails.lastAction, final);
    const last = [...calls.slice(0,-2), failed, repair, end];
    // 额外压力检查再加一笔末轮生成修复，错误与反馈长度暂沿用首轮。
    const both = [...last, estimate({ ...end, phase:'FINAL_REPAIR' }, end.bytes + tails.final, rates.FINAL_REPAIR)];
    return { last, both };
  }
  const baseLate = late(first, false), v3Late = late(firstV3, true);
  return { tails, ordinary:[baseline,v3], first:[first,firstV3],
    last:[baseLate.last,v3Late.last], both:[baseLate.both,v3Late.both] };
}

// 依次检查总次数、本场余量和本笔预占。只在出站后计数，未知用量立即冻结全额预占。
export function replayBudget(arms, { cap, limit, perArm }) {
  assert([cap,limit,perArm].every(n => Number.isSafeInteger(n) && n >= 0));
  const budget = { count:0, spent:0, held:0, finished:0 };
  for (const calls of arms) {
    for (const [i,c] of calls.entries()) {
      const stop = reason => ({ ...budget, stop:{ reason, round:c.round, phase:c.phase } });
      const left = Math.min(limit - budget.count, perArm - i);
      if (left <= 0) return stop('BUDGET');
      if (left < minimumToFinish(c.round, c.phase.startsWith('FINAL'))) return stop('ROUND_BUDGET');
      const held = hold(c);
      if (budget.spent + held > cap) return stop('BUDGET');
      budget.count++;
      budget.held = held;
      if (c.unknown) return stop('UNKNOWN');
      try {
        budget.spent += settle(c);
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error;
        return stop('UNKNOWN');
      }
      budget.held = 0;
    }
    assert(calls.at(-1)?.round === 6 && calls.at(-1).phase.startsWith('FINAL'));
    budget.finished++;
  }
  return budget;
}

function pair([baseline,v3]) {
  function order(first, second) {
    const stats = envelope([...first,...second]);
    const limits = { cap:stats.peak, limit:stats.requests, perArm:Math.max(first.length,second.length) };
    const exact = replayBudget([first,second],limits);
    assert.deepEqual(exact,{ count:stats.requests, spent:stats.spent, held:0, finished:2 });
    assert.equal(replayBudget([first,second],{ ...limits, cap:limits.cap - 1 }).stop.reason,'BUDGET');
    return stats;
  }
  return { baseline:envelope(baseline), v3:envelope(v3),
    baselineFirst:order(baseline,v3), v3First:order(v3,baseline) };
}

function pressure([baseline,v3]) {
  const rows = ['A','feedback'].flatMap(k => load('p0-fidelity/runs-' + k).rows);
  assert(rows.every(r => r.status === 'SUCCEEDED' && r.rounds.length === 6));
  const history = rows.map(r => r.calls);
  const all = [...history,baseline,v3].flat();
  const pad = n => Math.ceil(n / 1000) * 1000;
  // 取各场最贵十二笔之和的上沿，再给两侧各四笔余量。串行只加一次最大预占差。
  const top12 = calls => calls.map(settle).sort((a,b) => b-a).slice(0,12).reduce((a,b) => a+b);
  const base12 = pad(Math.max(...[...history,baseline].map(top12)));
  const v3Top12 = pad(top12(v3));
  const extra = pad(Math.max(...all.map(settle))), gap = pad(Math.max(...all.map(c => hold(c) - settle(c))));
  const peak = base12 + v3Top12 + 8 * extra + gap;
  return { historical:rows.length, base12, v3Top12, extra, gap, peak,
    independent:{ cap:Math.ceil(peak / 10000) * 10000, limit:32, perArm:16 } };
}

export function v3Budget() {
  const { data } = archived(false,'recovery');
  audit(data);
  const ref = data.rows.find(r => r.batch === 'prefixFinalRecovery');
  const trial = load('p0-prefix/session'), retry = load('p0-prefix/pair-retry').pairFinalRetry;
  for (const source of [trial,retry]) {
    assert(source.plan.real && source.plan.model === model && source.plan.thinking === 'disabled');
    assert(source.row.id === ref.id && ref.id === 'e01' && source.row.tools === 0);
  }
  const projected = projection(ref), rates = calibration(trial,retry);
  const { tails, ordinary, first, last, both } = paths(ref,retry,projected,rates);
  const stress = pressure(both);
  const limits = stress.independent;
  const lost = calls => calls.map(c => c.round === 6 && c.phase === 'ACTION_REPAIR'
    ? { phase:c.phase, round:c.round, bytes:c.bytes, maxOutput:c.maxOutput, unknown:true } : c);
  const lastPair = pair(last);
  const repairs = calls => calls.filter(c => c.phase.endsWith('_REPAIR')).map(c => c.bytes);
  return { ordinary:pair(ordinary), first:pair(first), last:lastPair, both:pair(both), stress,
    interrupted:{ perArm13:replayBudget(first,{ ...limits, perArm:13 }),
      oneShort:replayBudget(last,{ ...limits, cap:lastPair.baselineFirst.peak - 1 }),
      unknownBaseline:replayBudget([lost(last[0]),last[1]],limits),
      unknownV3:replayBudget([last[0],lost(last[1])],limits) },
    frame, routing, projected, tails, repairBytes:{ baseline:repairs(both[0]), v3:repairs(both[1]) }, rates };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 2, 'Offline only: node scripts/eval/interview/p0/p0-v3-budget.mjs');
  console.log(JSON.stringify(v3Budget(), null, 2));
}
