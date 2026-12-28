// 只读复核 V3 修复后的独立单场。旧试验只提供 e01 输入，消耗和预占均留在原账本。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from '../../../dev.mjs';
import { readArchived } from '../../../evidence-archive.mjs';
import { sha } from './p0-design.mjs';
import { cardsFor } from '../../../p0-fidelity.mjs';
import { auditArms } from '../../../p0-pair-study.mjs';
import { collectSession } from '../../../p0-session-study.mjs';
import { armMetrics, reviewV3, summarize } from './p0-v3-study.mjs';

const home = join(PROJECT_ROOT, 'docs/evidence/p0-prefix');
const layout = 'SESSION_PREFIX_V3';
function spec(batch) {
  assert(batch === 'v3Fix' || batch === 'v3Grounded');
  const name = batch === 'v3Fix' ? 'v3-fix' : 'v3-grounded';
  return { name, limits:{ cap:batch === 'v3Fix' ? 110000 : 90000, limit:16, perArm:16 } };
}
const protocol = batch => sha(readFileSync(join(home, spec(batch).name + '.md'), 'utf8').replaceAll('\r\n', '\n'));

export function fixReport(data, batch = 'v3Fix', digest = protocol(batch)) {
  const { limits } = spec(batch);
  const { arms, budget } = auditArms({ [batch]:data }, digest, { layouts:{ [batch]:layout }, limits });
  const arm = arms[batch];
  return { ...arm,
    remaining:{ requests:limits.limit - budget.count, tokens:limits.cap - budget.spent - budget.held },
    ...armMetrics(arm, data, limits.perArm) };
}

function readFix(batch, archivedSource) {
  const { name, limits } = spec(batch);
  const dir = join(PROJECT_ROOT, '.runtime/p0-live-' + name);
  assert.equal(realpathSync(dir), dir);
  assert(!existsSync(join(dir, 'active')), 'Study still active');
  return collectSession(dir, { batch, layout, limits }, archivedSource);
}

export function collectFix(batch = 'v3Fix') {
  const data = readFix(batch);
  fixReport(data, batch);
  return data;
}

// 第二场不继承余额。实跑前必须确认首场已结束，原机逐笔回执与已登记的完整归档一致。
export function verifyFixOpening(local) {
  const prior = JSON.parse(readArchived('p0-prefix/v3-fix.json.gz'));
  const report = fixReport(prior);
  assert(report.complete && report.rounds === 6);
  assert.deepEqual(report.budget, { count:14, spent:31851, held:0, unknown:0 });
  assert.deepEqual(local ?? readFix('v3Fix', prior.plan.source), prior, 'v3Fix receipts do not match the archive');
}

function checked(batch) {
  const { name } = spec(batch);
  const data = JSON.parse(readArchived('p0-prefix/' + name + '.json.gz'));
  const report = fixReport(data, batch);
  if (data.row && cardsFor({ rows:[data.row] }).length)
    report.quality = reviewV3({ [batch]:data }, JSON.parse(readFileSync(join(home, 'reviews-' + name + '.json'), 'utf8')));
  return { data, report, scores:report.quality?.results[batch]?.scores };
}

// 各自先按独立协议验账。母额度和产出按两场合计，避免只报告最后一次的消耗。
export function combinedReport() {
  const runs = ['v3Fix','v3Grounded'].map(checked);
  const [first, second] = runs.map(r => r.data);
  for (const key of ['fixture','driver','config','study','arm','run','model','thinking','variant'])
    assert.deepEqual(first.plan[key], second.plan[key]);
  const sum = fn => runs.reduce((n, r) => n + fn(r), 0);
  const cap = sum(r => r.data.plan.limits.cap);
  const spent = sum(r => r.report.budget.spent), held = sum(r => r.report.budget.held);
  assert.equal(cap, 200000);
  assert(spent + held <= cap);
  const calls = runs.flatMap(r => r.data.calls);
  assert.equal(new Set(calls.map(c => c.attempt)).size, calls.length);
  const observed = summarize(calls);
  const known = observed.cacheReported === calls.length && !observed.unknown;
  const outcome = count => ({ count, tokens:known && count ? spent/count : null,
    uncached:known && count ? observed.uncached/count : null });
  const actions = calls.filter(c => c.phase?.startsWith('ACTION'));
  return { cap, spent, held, remaining:cap-spent-held, observed,
    sameOpening:first.calls[0] && second.calls[0] ? first.calls[0].request === second.calls[0].request : null,
    sameActionSystem:runs.every(r => r.data.row) && actions.length
      ? new Set(actions.map(c => c.trace.parts[0].sha)).size === 1 : null,
    planned:runs.length, finished:outcome(sum(r => Number(r.report.complete))),
    faithful:outcome(sum(r => r.report.complete ? r.scores.faithful : 0)),
    allClean:outcome(sum(r => r.report.complete ? r.scores.allClean : 0)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, label, ...extra] = process.argv.slice(2);
  assert(!extra.length && ['--runtime','--cards','--check','--summary'].includes(flag));
  const batch = label ?? 'v3Fix';
  if (flag === '--summary') {
    assert.equal(label, undefined);
    console.log(JSON.stringify(combinedReport()));
  } else if (flag === '--check') console.log(JSON.stringify(checked(batch).report));
  else {
    const data = collectFix(batch);
    console.log(JSON.stringify(flag === '--cards' ? cardsFor({ rows:data.row ? [data.row] : [] }) : fixReport(data, batch)));
  }
}
