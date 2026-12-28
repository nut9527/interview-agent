// 只复核两臂的脱敏结果和回执，不依赖在线代理。--check 只读已登记的证据。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './dev.mjs';
import { readArchived } from './evidence-archive.mjs';
import { encode } from './evidence-codec.mjs';
import { sha } from './eval/interview/p0/p0-design.mjs';
import { auditSession, collectSession, sessionInputs, sessionStats, succeededRounds } from './p0-session-study.mjs';

const home = join(PROJECT_ROOT, 'docs/evidence/p0-prefix');
const limits = { cap:180000, limit:32, perArm:16 };
const layouts = { pairFinal:'FINAL_PREFIX', pairSession:'SESSION_PREFIX' };

function armReport(data, matchedRounds) {
  const { row, calls, stop } = data;
  const stats = sessionStats(data, matchedRounds);
  const { tokens, uncached } = stats.observed;
  // 分母是至少一笔已出站的轮次。拒绝后若未获预占，不把未发出的修复计入分子。
  const roundCount = list => row ? new Set(list.map(c => c.round)).size : null;
  const sentRounds = roundCount(calls);
  const repairRounds = roundCount(calls.filter(c => c.phase?.endsWith('_REPAIR')));
  return { ...stats, started:true, variant:data.plan.variant, status:row?.status ?? 'INTERRUPTED',
    error:row?.error, stop:stop && { reason:stop.reason, round:stop.round, phase:stop.phase,
      required:stop.requestBytes + 512 + stop.maxOutputTokens },
    sentRounds, repairRounds, repairRoundPct:sentRounds ? Number((100 * repairRounds / sentRounds).toFixed(4)) : null,
    rejectedByKind:row && Object.fromEntries(['action','validation'].map(kind =>
      [kind, row.rejections.filter(r => r.kind === kind).length])),
    perFinished:{ tokens:stats.complete ? tokens : null, uncached:stats.complete ? uncached : null } };
}

export function pairReport(data, protocol) {
  return auditArms(data, protocol, { layouts, limits });
}

export function auditArms(data, protocol, { layouts, limits, opening, attempts = new Set() }) {
  const order = Object.keys(layouts);
  const names = Object.keys(data);
  assert(names.length > 0);
  assert.deepEqual(names, order.slice(0, names.length));
  // 旧归档只提供固定题目、答案脚本起点和能力计划，既有实耗和预占不参与本账。
  const expected = sessionInputs(JSON.parse(readArchived('p0-prefix/session.json.gz')).row);
  const matchedRounds = order.every(k => data[k]?.row)
    ? Math.min(...order.map(k => succeededRounds(data[k].row))) : null;
  const arms = {};
  let budget = opening ?? { count:0, spent:0, held:0, unknown:0 };
  for (const name of order) {
    if (!Object.hasOwn(data, name)) {
      arms[name] = { started:false, status:'NOT_STARTED', complete:false };
      continue;
    }
    const arm = data[name];
    if (name === order[1]) {
      assert(arms[order[0]].complete, 'Second arm after incomplete first arm');
      const first = data[order[0]].plan;
      assert(Date.parse(arm.plan.started) > Date.parse(first.started));
      for (const key of ['fixture','config','driver','source']) assert.equal(arm.plan[key], first[key]);
    }
    const prior = budget;
    budget = auditSession(arm, protocol, { layout:layouts[name], limits, prior, attempts });
    if (arm.row) assert.deepEqual(sessionInputs(arm.row), expected);
    const report = armReport(arm, matchedRounds);
    report.budget = { count:budget.count - prior.count, spent:budget.spent - prior.spent,
      held:budget.held - prior.held, unknown:budget.unknown - prior.unknown };
    assert.equal(report.observed.tokens, report.budget.spent);
    arms[name] = report;
  }
  return { budget, complete:order.every(k => arms[k].complete), matchedRounds, arms };
}

export function collectArms(folder, layouts, limits) {
  const data = {};
  for (const [i, batch] of Object.keys(layouts).entries()) {
    const dir = join(PROJECT_ROOT, '.runtime', i === 0 ? folder : folder + '-candidate');
    if (!existsSync(dir)) continue;
    assert.equal(realpathSync(dir), dir);
    if (readdirSync(dir).length) data[batch] = collectSession(dir, { batch, layout:layouts[batch], limits });
  }
  return data;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, ...extra] = process.argv.slice(2);
  assert(!extra.length && ['--write','--check'].includes(flag));
  const data = flag === '--write' ? collectArms('p0-live-pair', layouts, limits)
    : JSON.parse(readArchived('p0-prefix/pair.json.gz'));
  const protocol = sha(readFileSync(join(home, 'pair.md'), 'utf8').replaceAll('\r\n', '\n'));
  const report = pairReport(data, protocol);
  if (flag === '--write') {
    assert.equal(realpathSync(home), home);
    const { gzip } = encode(Buffer.from(JSON.stringify(data) + '\n'));
    writeFileSync(join(home, 'pair.json.gz'), gzip, { flag:'wx' });
  }
  console.log(JSON.stringify(report));
}
