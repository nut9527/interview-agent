// 离线复核单场合成面试。仅 --write 读取独立的评测目录，旧对照始终从已登记的归档读取。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './dev.mjs';
import { readArchived } from './evidence-archive.mjs';
import { encode } from './evidence-codec.mjs';
import { model, reserve, settle, sha } from './eval/interview/p0/p0-design.mjs';
import { validateDialogue } from './p0-multi.mjs';
import { minimumToFinish, traceCalls } from './eval/interview/p0/p0-prefix.mjs';
import { archived, audit } from './p0-prefix-study.mjs';

const batch = 'sessionTrial', layout = 'SESSION_PREFIX';
const limits = { cap:50000, limit:14 };
const trial = { batch, layout, limits };
const home = join(PROJECT_ROOT, 'docs/evidence/p0-prefix');
const hash = /^[a-f0-9]{64}$/;
const natural = n => Number.isSafeInteger(n) && n >= 0;
const digest = file => sha(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
const blocked = stop => ['BUDGET','ROUND_BUDGET','TLS_PREFLIGHT'].includes(stop?.reason);
const cacheOK = c => natural(c.cached) && natural(c.uncached) && c.cached + c.uncached === c.input;
const inputs = 'id topic change question answer expected secondAnswer secondValue';

// 白名单投影，原始请求、响应、诊断详情和工具参数一律不透传。
function pick(obj, names) {
  const result = {};
  for (const key of names.split(' ')) {
    if (!Object.hasOwn(obj, key)) continue;
    const value = obj[key];
    for (const v of Array.isArray(value) ? value : [value]) {
      assert(typeof v === 'string' || typeof v === 'boolean' || natural(v));
      if (typeof v === 'string') assert(!/Bearer\s|sk-[\w-]{16}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i.test(v));
    }
    result[key] = value;
  }
  return result;
}

const counts = 'status error attempts repairs tools elapsedMs';
function dialogue(row) {
  return { ...pick(row, inputs + ' plan ' + counts), rounds:row.rounds.map(s => ({
    ...pick(s, 'round competency allowed question answer action feedback next summary target candidates routing ' + counts),
    facts:pick(s.facts, 'value condition relation status quote stage subject'),
    ledger:s.ledger.map(e => pick(e, 'attempt ordinal phase roundNumber template layout')),
  })) };
}

function segment(trace) {
  return { bytes:trace.bytes, tools:pick(trace.tools, 'bytes sha'),
    parts:trace.parts.map(p => pick(p, 'i role label bytes sha')) };
}

// 末尾仅有 RESERVED 时同样保留预占。UNKNOWN 可能只有 HTTP 状态，没有 reason。
export function assembleSession({ plan, usage, traces, progress, rows, stop }, { batch, layout } = trial) {
  const data = { plan:{ ...pick(plan, 'study arm model run real started fixture config variant thinking protocol driver source'),
    limits:pick(plan.limits, 'cap limit perArm') }, calls:[] };
  if (stop) data.stop = pick(stop, 'attempt caseId requestBytes maxOutputTokens reason round phase');
  assert.equal(progress[0]?.kind, 'BEGIN');
  assert(progress.length <= 2 && progress.every(e => e.id === 'e01'));
  for (let i = 0; i < usage.length; i += 2) {
    const a = usage[i], b = usage[i + 1], t = traces[i / 2];
    assert(a.kind === 'RESERVED' && a.name === batch && a.caseId === 'e01');
    const c = { attempt:a.attempt, request:a.requestSha256, bytes:a.requestBytes, maxOutput:a.maxOutputTokens };
    if (b) {
      assert(b.attempt === a.attempt && b.name === batch && b.caseId === 'e01');
      if (b.kind === 'UNKNOWN') c.unknown = 'UNKNOWN';
      else {
        assert(b.kind === 'REPORTED' && b.httpStatus === 200);
        Object.assign(c, { input:b.prompt_tokens, output:b.completion_tokens, total:b.total_tokens });
        if (b.prompt_cache_hit_tokens != null) c.cached = b.prompt_cache_hit_tokens;
        if (b.prompt_cache_miss_tokens != null) c.uncached = b.prompt_cache_miss_tokens;
      }
    } else c.unknown = 'RESERVED';
    if (t) {
      assert.equal(t.attempt, a.attempt);
      c.trace = segment(t.trace);
    } else assert(!b);
    data.calls.push(c);
  }
  assert(traces.length <= data.calls.length);
  // 进程退出前若未生成 RESULT 和汇总文件，只复算已知实耗和预占，不推断轮次或阶段。
  if (!rows?.length) return data;
  assert(rows.length === 1 && progress[1]?.kind === 'RESULT');
  const [raw] = rows;
  const row = dialogue(raw);
  const original = dialogue({ ...progress[1].row, id:'e01' });
  if (stop) {
    const last = original.rounds.at(-1);
    const remove = original.attempts - data.calls.length;
    assert(remove >= Number(blocked(stop)) && remove <= last.ledger.length);
    // 拦截在出站前时核对首个未发请求，其余情况核对最后已发请求。
    const sent = last.ledger.length - remove;
    const entry = last.ledger[blocked(stop) ? sent : sent - 1];
    assert(entry.attempt === stop.attempt && entry.phase === stop.phase && entry.roundNumber === stop.round);
    last.attempts -= remove;
    last.ledger.splice(last.attempts);
    original.attempts -= remove;
  }
  assert.deepEqual(row, original);
  // V3 对照增加已脱敏的拒绝分类，保留旧试验的归档格式。不记录错误草稿或动态错误文本。
  const rejectionFields = ['v3Final','v3Session','v3Fix','v3Grounded'].includes(batch)
    ? 'call kind phase code reason fieldPath repaired detail' : 'call kind';
  row.rejections = raw.rejections.map(r => pick(r, rejectionFields));
  assert(raw.answerSources.every(v => typeof v === 'boolean'));
  row.answerSources = raw.answerSources;
  data.row = row;
  data.calls = traceCalls(row, data.calls, layout);
  assert.deepEqual(raw.prefix, data.calls.map(({ attempt, trace, round, phase, change }) =>
    ({ attempt, trace, round, phase, change })));
  return data;
}

function checkTrace(trace, bytes) {
  assert.deepEqual(trace, segment(trace));
  assert.match(trace.tools.sha, hash);
  assert(natural(trace.tools.bytes) && trace.bytes <= bytes);
  assert.equal(trace.parts.reduce((n, p) => {
    assert(natural(p.i) && natural(p.bytes) && p.bytes > 0);
    assert(['system','user','assistant','tool','end'].includes(p.role));
    assert.match(p.label, /^[a-zA-Z]{1,32}$/);
    assert.match(p.sha, hash);
    return n + p.bytes;
  }, 0), trace.bytes);
  assert.equal(trace.parts.at(-1).role, 'end');
}

export function auditSession({ plan, row, calls, stop }, protocol,
  { layout, limits, prior, attempts = new Set() } = trial) {
  assert(plan.real === true && plan.model === model && plan.thinking === 'disabled');
  assert(plan.study === 'A' && plan.arm === 'tuned' && plan.variant === layout);
  assert.deepEqual(plan.run, ['e01']);
  assert.deepEqual(plan.limits, limits);
  assert.equal(plan.protocol, protocol);
  assert.equal(new Date(plan.started).toISOString(), plan.started);
  for (const key of ['fixture','config','driver','source','protocol']) assert.match(plan[key], hash);
  const budget = prior ? { ...prior } : { count:0, spent:0, held:0, unknown:0 };
  assert(!budget.held && !budget.unknown);
  // 先前完成场的实耗留在同一本账，单场笔数从本场起点再计。出站前拦截沿用相同上限。
  const gate = limits.perArm ? { ...limits, limit:Math.min(limits.limit, budget.count + limits.perArm) } : limits;
  for (const c of calls) {
    assert.match(c.attempt, hash);
    assert.match(c.request, hash);
    assert(!attempts.has(c.attempt));
    attempts.add(c.attempt);
    assert.equal(c.maxOutput, 3000);
    const held = reserve(budget, c.bytes, c.maxOutput, gate);
    budget.count++;
    if (c.trace) checkTrace(c.trace, c.bytes);
    else assert(!row && c.unknown === 'RESERVED');
    if (c.unknown) {
      assert(['UNKNOWN','RESERVED'].includes(c.unknown) && c === calls.at(-1));
      assert([c.input,c.output,c.total,c.cached,c.uncached].every(v => v === undefined));
      budget.held = held;
      budget.unknown++;
    } else {
      budget.spent += settle(c);
      for (const v of [c.cached,c.uncached]) assert(v === undefined || natural(v));
      if (!cacheOK(c)) assert(c === calls.at(-1) && (!row || stop?.reason === 'CACHE_INVALID'));
    }
  }
  if (row) {
    assert(['SUCCEEDED','FAILED'].includes(row.status));
    assert(natural(row.elapsedMs));
    const rounds = row.rounds.map(s => s.status === 'ACCEPTED' && s.error === 'UNFINISHED'
      ? { ...s, status:'FAILED' } : s);
    validateDialogue({ ...row, rounds }, plan.arm);
    assert.deepEqual(traceCalls(row, calls, layout), calls);
    assert.deepEqual(row.answerSources, calls.map(c => c.phase.startsWith('FINAL')));
    assert.equal(new Set(row.rejections.map(r => r.call)).size, row.rejections.length);
    for (const r of row.rejections) {
      assert(natural(r.call));
      assert(['action','validation'].includes(r.kind));
      assert(calls[r.call - 1]?.phase.startsWith(r.kind === 'action' ? 'ACTION' : 'FINAL'));
    }
    for (const s of rounds) {
      if (s.attempts) assert.equal(s.ledger[0].phase, 'ACTION');
      if (s.status === 'SUCCEEDED') assert(s.ledger.at(-1)?.phase.startsWith('FINAL'));
    }
    if (budget.unknown || blocked(stop)) assert.equal(row.status, 'FAILED');
  }
  if (stop) {
    assert.match(stop.attempt, hash);
    assert(stop.caseId === 'e01' && stop.maxOutputTokens === 3000);
    assert(['ACTION','FINAL','FINAL_REPAIR'].includes(stop.phase));
    assert(natural(stop.round) && stop.round >= 1 && stop.round <= 6);
    if (row) assert.equal(stop.round, row.rounds.at(-1).round);
    if (blocked(stop)) {
      assert(!attempts.has(stop.attempt) && !budget.unknown);
      const check = () => reserve(budget, stop.requestBytes, stop.maxOutputTokens, gate);
      if (stop.reason === 'BUDGET') assert.throws(check, /budget exhausted/);
      else if (stop.reason === 'ROUND_BUDGET') {
        const left = gate.limit - budget.count;
        assert(limits.perArm && left > 0 && left < minimumToFinish(stop.round, stop.phase.startsWith('FINAL')));
      }
      else check();
    } else {
      const last = calls.at(-1);
      assert(stop.attempt === last.attempt && stop.requestBytes === last.bytes);
      if (row) assert.equal(stop.phase, row.rounds.at(-1).ledger.at(-1).phase);
      assert(stop.reason === 'UNKNOWN' ? last.unknown === 'UNKNOWN'
        : stop.reason === 'CACHE_INVALID' && !last.unknown && !cacheOK(last));
    }
  }
  return budget;
}

function totals(calls) {
  const known = calls.filter(c => !c.unknown), valid = known.filter(cacheOK);
  const missing = known.filter(c => c.cached == null || c.uncached == null).length;
  const sum = (list, key) => list.reduce((n, c) => n + c[key], 0);
  const cached = sum(valid, 'cached'), uncached = sum(valid, 'uncached');
  return { requests:calls.length, reported:known.length, cacheReported:valid.length,
    unknown:calls.length - known.length, cacheMissing:missing, cacheInvalid:known.length - valid.length - missing,
    repairs:calls.filter(c => c.phase?.endsWith('_REPAIR')).length,
    input:sum(known, 'input'), output:sum(known, 'output'), tokens:sum(known, 'total'), cached, uncached,
    hitRatePct:cached + uncached ? Number((100 * cached / (cached + uncached)).toFixed(4)) : null };
}

function summarize(calls) {
  return { ...totals(calls), byPhase:Object.fromEntries(
    [...Map.groupBy(calls, c => c.phase ?? 'UNKNOWN')].map(([phase, group]) => [phase, totals(group)])) };
}

// 以本场各阶段首轮的系统段为参照。修复后只追踪同轮的正常 FINAL，避免把下一轮归给上次修复。
// 偏离请求的实际用量是 observed 的子集，不代表改变系统段造成的增量。
function systemSegments(calls) {
  const system = c => c?.trace.parts.find(p => p.i === 0 && p.role === 'system' && p.label === 'message');
  const result = { repairPath:[] }, first = {};
  const changed = [], repairedRounds = new Set();
  for (const phase of ['ACTION','FINAL']) {
    first[phase] = system(calls.find(c => c.phase === phase && c.round === 1));
    result[phase] = { firstBytes:first[phase]?.bytes ?? null, initial:[] };
  }
  for (const c of calls) {
    const phase = c.phase.split('_')[0];
    const part = system(c);
    const sameAsFirst = first[phase] && part ? first[phase].sha === part.sha : null;
    if (c.phase === phase) result[phase].initial.push({ round:c.round, sameAsFirst });
    if (c.phase === 'ACTION_REPAIR') repairedRounds.add(c.round);
    if (c.phase.endsWith('_REPAIR') || (c.phase === 'FINAL' && repairedRounds.has(c.round))) {
      result.repairPath.push({ round:c.round, phase:c.phase, sameAsFirst, bytes:part?.bytes ?? null,
        tokens:c.total ?? null, uncached:cacheOK(c) ? c.uncached : null });
      if (sameAsFirst === false) changed.push(c);
    }
  }
  result.changedRepairPath = totals(changed);
  return result;
}

export const sessionInputs = row => pick(row, inputs + ' plan');
export const succeededRounds = row => row?.rounds.filter(r => r.status === 'SUCCEEDED').length ?? null;

export function sessionStats({ row, calls, stop }, matchedRounds) {
  const complete = row?.status === 'SUCCEEDED' && calls.every(cacheOK) && !stop;
  return { complete, status:row?.status, elapsedMs:row?.elapsedMs,
    rejections:row?.rejections.length, tools:row?.tools, rounds:succeededRounds(row),
    matched:matchedRounds === null ? null : summarize(calls.filter(c => c.round <= matchedRounds)),
    unfinished:row?.rounds.filter(r => r.status !== 'SUCCEEDED')
      .map(({ round }) => ({ round, ...summarize(calls.filter(c => c.round === round)) })) ?? null,
    systemSegments:row ? systemSegments(calls) : null,
    observed:summarize(calls), bands:row && { '1':summarize(calls.filter(c => c.round === 1)),
      '2-6':summarize(calls.filter(c => c.round >= 2)), '4-6':summarize(calls.filter(c => c.round >= 4)) } };
}

export function sessionReport(data, protocol) {
  const budget = auditSession(data, protocol);
  const { data:prior } = archived(false, 'recovery');
  audit(prior);
  const result = { budget, stop:data.stop?.reason, comparisons:{} };
  const ref = prior.rows.find(r => r.batch === 'prefixFinalRecovery');
  const legacy = prior.rows.find(r => r.batch === 'prefixLegacy');
  const groups = [['LEGACY',legacy,legacy.calls], ['FINAL_PREFIX',ref,ref.calls], [layout,data.row,data.calls]];
  // validateDialogue 已保证只有最后一轮可能失败。没有可核对的轮次时不按出站次数猜测。
  result.matchedRounds = data.row ? Math.min(...groups.map(([, row]) => succeededRounds(row))) : null;
  for (const [name, row, calls] of groups) {
    if (row) assert.deepEqual(sessionInputs(row), sessionInputs(ref));
    result.comparisons[name] = sessionStats(name === layout ? data : { row, calls }, result.matchedRounds);
  }
  return result;
}

export function collectSession(dir = join(PROJECT_ROOT, '.runtime/p0-live-session'), spec = trial, archivedSource) {
  const { batch } = spec;
  const file = name => join(dir, name);
  const read = name => {
    assert.equal(realpathSync(file(name)), file(name));
    return readFileSync(file(name), 'utf8');
  };
  const lines = name => read(name + '.jsonl').split('\n').filter(Boolean).map(JSON.parse);
  const optional = name => existsSync(file(name)) ? JSON.parse(read(name)) : undefined;
  const plan = JSON.parse(read(batch + '.json'));
  const java = join(PROJECT_ROOT, 'backend/src/test/java/cn/edu/whu/zhizhida');
  assert.equal(plan.fixture, digest(join(java, 'interview/FidelityDialogueLiveIT.java')));
  assert.equal(plan.driver, digest(join(java, 'interview/FactDialogueLiveIT.java')));
  assert.equal(plan.config, digest(join(java, 'P0Study.java')));
  if (archivedSource !== undefined) {
    // 新生成规则已生效时，前一场按其已登记的 Java 源码指纹复核。
    assert.equal(batch, 'v3Fix');
    assert.equal(plan.source, archivedSource);
  } else {
    const main = join(PROJECT_ROOT, 'backend/src/main/java');
    const files = readdirSync(main, { recursive:true }).filter(f => f.endsWith('.java')).map(f => f.replaceAll('\\','/')).sort();
    assert.equal(plan.source, sha(JSON.stringify(files.map(f => [f, digest(join(main, f))]))));
  }
  return assembleSession({ plan, usage:lines('usage'), traces:lines(batch + '-prefix'), progress:lines('progress'),
    rows:optional(batch + '-rows.json'), stop:optional(batch + '-stop.json') }, spec);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, ...extra] = process.argv.slice(2);
  assert(!extra.length && ['--write','--check'].includes(flag));
  const data = flag === '--write' ? collectSession() : JSON.parse(readArchived('p0-prefix/session.json.gz'));
  const report = sessionReport(data, digest(join(home, 'session.md')));
  if (flag === '--write') {
    assert.equal(realpathSync(home), home);
    const { gzip } = encode(Buffer.from(JSON.stringify(data) + '\n'));
    writeFileSync(join(home, 'session.json.gz'), gzip, { flag:'wx' });
  }
  console.log(JSON.stringify(report));
}
