// 只读复核独立的 FINAL_PREFIX / SESSION_PREFIX_V3 对照。没有调用模型、写账或续跑入口。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from '../../../dev.mjs';
import { readArchived } from '../../../evidence-archive.mjs';
import { sha } from './p0-design.mjs';
import { cardsFor, reviewScores } from '../../../p0-fidelity.mjs';
import { auditArms, collectArms } from '../../../p0-pair-study.mjs';
import { minimumToFinish } from './p0-prefix.mjs';
import { sessionStats } from '../../../p0-session-study.mjs';

// 独立固定协议，避免运行入口改动后历史对照的限额或顺序也随之改变。
const limits = { cap:190000, limit:32, perArm:16 };
const layouts = { v3Final:'FINAL_PREFIX', v3Session:'SESSION_PREFIX_V3' };
const folder = 'p0-live-v3';
const protocol = () => sha(readFileSync(join(PROJECT_ROOT, 'docs/evidence/p0-prefix/v3-protocol.md'),
  'utf8').replaceAll('\r\n', '\n'));
export const summarize = calls => sessionStats({ calls }, null).observed;
const pct = (n, total) => total ? Number((100 * n / total).toFixed(4)) : null;

// 自动核对提交、能力覆盖和原话表。两次 ORDER 的参照对象可能交换，不能由枚举给更正或忠实度打分。
function evidence(row, includeFacts) {
  if (!row) return null;
  const submitted = row.rounds.filter(r => r.status === 'SUCCEEDED');
  const result = { competencies:new Set(submitted.map(r => r.competency)).size,
    feedback:submitted.filter(r => r.feedback).length, questions:submitted.filter(r => r.next).length,
    summary:Boolean(submitted.at(-1)?.summary), sourceMarkers:row.answerSources.filter(Boolean).length,
    firstTargetMatches:submitted.length ? submitted[0].target === row.expected : null };
  if (includeFacts) result.facts = submitted.filter(r => r.facts.value).map(r => ({
    round:r.round, relation:r.facts.relation, value:r.facts.value, status:r.facts.status }));
  return result;
}

// 预检按本场剩余次数核算。首轮取证与修复消耗包含失败场，整场命中率只计完整场。
export function armMetrics(arm, { calls, row }, perArm, { includeFacts = false } = {}) {
  if (row) for (const [i, c] of calls.entries()) {
    assert(perArm - i >= minimumToFinish(c.round, c.phase.startsWith('FINAL')),
      'Insufficient requests to finish the session');
  }
  return {
    wholeHitRatePct:arm.complete ? arm.observed.hitRatePct : null,
    firstAction:row ? summarize(calls.filter(c => c.round === 1 && c.phase.startsWith('ACTION'))) : null,
    repairCost:row ? summarize(calls.filter(c => c.phase.endsWith('_REPAIR'))) : null,
    rejectionsByCall:row?.rejections.map(r => ({ ...r, round:calls[r.call-1].round })),
    evidence:evidence(row, includeFacts),
  };
}

export function v3Report(data, digest = protocol()) {
  const result = auditArms(data, digest, { layouts, limits });
  const { budget, arms } = result;
  const started = Object.keys(data);
  const finished = started.filter(k => arms[k].complete).length;
  if (!arms.v3Session.started) arms.v3Session.notStartedReason = arms.v3Final.complete
    ? 'NOT_RECORDED' : 'BASELINE_INCOMPLETE';
  for (const k of started) {
    const { evidence, rejectionsByCall, firstAction, repairCost, wholeHitRatePct } =
      armMetrics(arms[k], data[k], limits.perArm, { includeFacts:true });
    Object.assign(arms[k], { evidence, rejectionsByCall, firstAction, repairCost, wholeHitRatePct });
  }
  const observed = summarize(started.flatMap(k => data[k].calls));
  // 单版的分母是一场。整批分摊另计，保留中断和修复的消耗。有未决用量时不估缺失值。
  const perFinished = {
    tokens:finished && observed.reported === observed.requests ? Math.round(observed.tokens / finished) : null,
    uncached:finished && observed.cacheReported === observed.requests ? Math.round(observed.uncached / finished) : null,
  };
  const sum = key => started.every(k => arms[k][key] != null)
    ? started.reduce((n,k) => n + arms[k][key], 0) : null;
  const sentRounds = sum('sentRounds'), repairRounds = sum('repairRounds');
  return { ...result, remaining:{ requests:limits.limit - budget.count, tokens:limits.cap - budget.spent - budget.held },
    sessions:{ planned:2, started:started.length, finished, completionPct:pct(finished,2) },
    observed, perFinished, sentRounds, repairRounds, repairRoundPct:pct(repairRounds,sentRounds) };
}

export function collectV3() {
  for (const suffix of ['', '-candidate'])
    assert(!existsSync(join(PROJECT_ROOT, '.runtime', folder + suffix, 'active')), 'Study still active');
  const data = collectArms(folder, layouts, limits);
  v3Report(data);
  return data;
}

const submissions = data => Object.values(data).map(a => a.row).filter(Boolean);

// 复用旧协议的按轮并集和正向交集。答案脚本的第二轮枚举不单独作为纠错成功的证据。
export function reviewV3(data, reviews) {
  const rows = submissions(data);
  const { agreement, calculate, reviewers } = reviewScores({ study:'A', rows }, reviews);
  const results = {};
  for (const [name, { row }] of Object.entries(data)) {
    if (!row) continue;
    const [item] = cardsFor({ rows:[row] });
    if (!item) continue;
    const scores = calculate([row]);
    if (scores.finished) assert(scores.covered === 1 && scores.submitted === 6 && row.rounds.at(-1).summary);
    results[name] = { card:item.card, scores, reviewers:reviewers([row]) };
  }
  return { agreement, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, ...extra] = process.argv.slice(2);
  assert(!extra.length && ['--check','--runtime','--cards'].includes(flag));
  const data = flag === '--check' ? JSON.parse(readArchived('p0-prefix/v3.json.gz')) : collectV3();
  const report = v3Report(data);
  const cards = cardsFor({ rows:submissions(data) });
  if (flag === '--check' && cards.length)
    report.quality = reviewV3(data, JSON.parse(readFileSync(
      join(PROJECT_ROOT, 'docs/evidence/p0-prefix/reviews-v3.json'), 'utf8')));
  console.log(JSON.stringify(flag === '--cards' ? cards : report));
}
