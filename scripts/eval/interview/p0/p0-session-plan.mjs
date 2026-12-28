// 只读脱敏归档。模拟上游仅提供请求结构，Token 换算只使用已结算的同阶段真实回执。
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { readArchived } from '../../../evidence-archive.mjs';
import { reserve, settle } from './p0-design.mjs';
import { archived, audit } from '../../../p0-prefix-study.mjs';
import { cacheStats } from '../../../p0-cache-stats.mjs';

const sum = (xs, key) => xs.reduce((n, x) => n + x[key], 0);
const hold = c => reserve({ spent:0, count:0 }, c.bytes, c.maxOutput);
const load = file => JSON.parse(readArchived(file + '.json.gz'));

// 串行、逐笔释放预占。peak 是这条轨迹能通过检查的最小初始额度。
export function envelope(calls) {
  let spent = 0, peak = 0;
  for (const c of calls) {
    peak = Math.max(peak, spent + hold(c));
    spent += settle(c);
  }
  return { requests:calls.length, spent, peak };
}

// 2026-12-27 的 sessionTrial --probe（plain-dialogue-v2），按同题 FINAL_PREFIX 的能力顺序。
// 请求体中扣除问答、路由、目录、证据表、交接消息后的字节。末轮 true 比 false 短一字节。
const frame = { ACTION:5680, FINAL:4191 };
const routing = [825, 811, 556, 564, 571, 559];
const skills = ['experience','experience','problem','expertise','collaboration','delivery'];

// FINAL_PREFIX 已按轮整理历史。每组三条只保留原问和原答，去掉旧反馈及附带的规划摘要。
function bodyBytes(ref, c) {
  const parts = ref.calls.find(x => x.round === c.round && x.phase === 'FINAL').trace.parts;
  const turns = parts.filter(p => p.label === 'turn');
  assert.equal(turns.length, 3 * c.round - 1);
  const shared = frame[c.phase] - Number(c.round === 6)
    + sum(turns.filter((_, i) => i % 3 !== 2), 'bytes');
  if (c.phase === 'ACTION') return shared + routing[c.round - 1]
    + sum(c.trace.parts.filter(p => ['evidenceCatalog','manifest'].includes(p.label)), 'bytes');
  return shared + parts.find(p => p.label === 'agentRouting').bytes
    + parts.find(p => p.i === 3 && p.role === 'user').bytes;
}

function estimate(ref, trial) {
  assert.deepEqual(ref.rounds.map(s => s.competency), skills);
  assert.equal(ref.calls.length, 12);
  const ratios = {};
  for (const phase of ['ACTION','FINAL','ACTION_REPAIR','FINAL_REPAIR']) {
    const rows = trial.calls.filter(c => c.phase === phase);
    // 首版第三轮生成回退到长提示。只用系统段与首轮相同的普通请求拟合普通路径。
    const same = rows.filter(c => c.trace.parts[0].sha === rows[0].trace.parts[0].sha);
    ratios[phase] = sum(same, 'input') / sum(same, 'bytes');
  }
  function request(phase, bytes, output) {
    const input = Math.ceil(bytes * ratios[phase]);
    return { bytes, input, output, total:input + output, maxOutput:3000 };
  }
  const ordinary = ref.calls.map(c => request(c.phase, bodyBytes(ref, c), c.output));
  // 重现首版拒绝位置，第 5 轮假设与第 3 轮修复同样大小。保留原请求，追加错误输出和校验反馈。
  const repaired = ordinary.flatMap((initial, i) => {
    const { round, phase } = ref.calls[i];
    if (!(phase === 'FINAL' && round === 1 || phase === 'ACTION' && [3,5].includes(round))) return [initial];
    const extra = trial.calls.find(c => c.phase === phase + '_REPAIR');
    const tail = extra.trace.parts.slice(-3,-1);
    assert.deepEqual(tail.map(p => p.role), ['assistant','user']);
    // 取证修复不再开放工具。用实际出站消息外的字节差计入该变化。
    const first = trial.calls.find(c => c.phase === phase);
    const delta = (extra.bytes - extra.trace.bytes) - (first.bytes - first.trace.bytes);
    return [initial, request(extra.phase, initial.bytes + sum(tail,'bytes') + delta, extra.output)];
  });
  return { ordinary, repaired };
}

// 同一轮可能同时修复两个阶段。只计已出站的修复，按场次和轮次去重，另报拒绝。
export function sessionMetrics(rows) {
  const stats = cacheStats(rows);
  let started = 0, repaired = 0, rejected = 0;
  for (const row of rows) {
    if (row.status === 'SUCCEEDED') assert.equal(row.rounds.length, 6);
    assert(row.calls.every(c => c.phase && c.round));
    started += new Set(row.calls.map(c => c.round)).size;
    repaired += new Set(row.calls.filter(c => c.phase.endsWith('_REPAIR')).map(c => c.round)).size;
    rejected += new Set(row.rejections.map(r => row.calls[r.call - 1].round)).size;
  }
  return { sessions:stats.sessions, finished:stats.finished, hitRatePct:stats.total.hitRatePct,
    started, repaired, rejected, repairRatePct:started ? Number((100 * repaired / started).toFixed(2)) : null,
    perFinished:stats.perFinished };
}

function history() {
  const { rows } = load('p0-fidelity/runs-A');
  const cases = rows.filter(r => r.batch.startsWith('faithnewA'));
  const all = [...rows, ...load('p0-fidelity/runs-feedback').rows];
  assert(all.every(r => r.status === 'SUCCEEDED' && r.rounds.length === 6));
  const sessions = cases.map(r => envelope(r.calls));
  const calls = all.flatMap(r => r.calls);
  return {
    cases:cases.length, withRepairs:cases.filter(r => r.rejections.length).length,
    repairedRounds:cases.flatMap(r => r.rounds).filter(s => s.attempts > 2).length,
    extraRequests:sum(cases,'attempts') - cases.length * 12, tools:sum(cases,'tools'),
    perFinished:cacheStats(cases).perFinished,
    maxSpent:Math.max(...sessions.map(s => s.spent)), maxPeak:Math.max(...sessions.map(s => s.peak)),
    stressSessions:all.length, maxRequests:Math.max(...all.map(r => r.calls.length)),
    maxCall:Math.max(...calls.map(settle)), maxHold:Math.max(...calls.map(hold)),
    maxGap:Math.max(...calls.map(c => hold(c) - c.total)),
  };
}

export function sessionPlan() {
  const { data } = archived(false,'recovery');
  audit(data);
  const ref = data.rows.find(r => r.batch === 'prefixFinalRecovery');
  const trial = load('p0-prefix/session');
  assert.equal(ref.id, trial.row.id);
  const { ordinary, repaired } = estimate(ref, trial);
  const pair = candidate => ({
    candidate:envelope(candidate),
    baselineFirst:envelope([...ref.calls, ...candidate]),
    candidateFirst:envelope([...candidate, ...ref.calls]),
  });
  const past = history();
  assert.equal(past.tools, 0, 'Historical extra requests need separate tool attribution');
  const replay = envelope(repaired);
  // 压力情景按千位上取整。两臂各允许四笔额外请求，最后一笔只需补足预占与其结算的差。
  const pad = n => Math.ceil(n / 1000) * 1000;
  const extra = 4 * pad(past.maxCall), gap = pad(past.maxGap);
  const candidate = 12 * pad(Math.max(...ordinary.map(c => c.total))) + extra;
  const baseline = Math.ceil(envelope(ref.calls).spent / 10000) * 10000 + extra;
  return { baseline:envelope(ref.calls), ordinary:pair(ordinary), repaired:pair(repaired), past,
    historicalHigh:{ spent:past.maxSpent + replay.spent,
      baselineFirstPeak:Math.max(past.maxPeak, past.maxSpent + replay.peak),
      candidateFirstPeak:Math.max(replay.peak, replay.spent + past.maxPeak) },
    measured:{ baseline:sessionMetrics([ref]), v1:sessionMetrics([{ ...trial.row, calls:trial.calls }]) },
    stress:{ candidate, baseline, combined:candidate + baseline, candidatePeak:candidate + gap,
      pairPeak:candidate + baseline + gap, requestsPerArm:16 } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 2, 'Offline only: node scripts/eval/interview/p0/p0-session-plan.mjs');
  console.log(JSON.stringify(sessionPlan(), null, 2));
}
