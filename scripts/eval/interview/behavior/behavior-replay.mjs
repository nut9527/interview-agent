// 离线回放正式批次。只读固化的合成样本、盲评和用量账本，不生成新的模型结果。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cases } from '../../../behavior-cases.mjs';
import { candidate } from '../../../behavior-dialogues.mjs';
import { reconcile } from './behavior-ledger.mjs';
import { collect } from './behavior-report.mjs';
import { home, lines, qualityHome } from './behavior-review.mjs';
import { sha } from '../../../phase2-runtime.mjs';
import { cases as holdout } from '../../../quality-holdout.mjs';
import { summarizeQuality } from '../../../quality-report.mjs';
import { readStudyFile } from '../../../study-fixtures.mjs';

const read = (batch, file) => JSON.parse(readStudyFile(join(home, batch, file)));
const submitted = row => row.status === 'SUCCEEDED';
const labels = rows => rows.map(row => row.label).sort();
const executed = tool => tool.actor === 'model' && tool.execution === 'EXECUTED';
const search = tool => executed(tool) && tool.tool === 'search_knowledge';
const retrieved = tool => search(tool) && tool.status === 'FOUND' && tool.delivered && tool.hiddenVisible;

// 同一题可以既没取回又误用了另一节。审计无告警也不保证模型推断与技术预标一致。
function quality(rows, independent = false) {
  const { summary, results } = summarizeQuality(rows, independent ? holdout : cases, { independent });
  const { first, byKind, repeat, second } = summary.all.versions.tuned;
  const tuned = rows.filter(r => r.version === 'tuned');
  const pairs = tuned.filter(r => r.mode === 'pairs' && r.group === 'first');
  const required = pairs.filter(r => r.need === 'required');
  const missing = required.filter(r => !r.tools.some(retrieved));
  const extra = pairs.filter(r => r.need === 'sufficient' && r.tools.some(executed));
  assert.equal(required.length - missing.length, first.fetched);
  assert.equal(extra.length, first.unnecessary);
  const scores = results.trim().split('\n').map(JSON.parse).filter(r => r.mode === 'pairs' && r.expected);
  const passedBefore = new Set(labels(scores.filter(r => r.version === 'base' && r.allPass)));
  const failed = scores.filter(r => r.version === 'tuned' && r.allPass === false);
  return {
    first: { n: first.n, committed: first.committed, allPass: first.allPass,
      byKind: Object.fromEntries(Object.entries(byKind).map(([kind, { n, allPass }]) => [kind, { n, allPass }])),
      failed: labels(failed), regressed: labels(failed.filter(r => passedBefore.has(r.label))) },
    required: { n: required.length, retrieved: first.fetched,
      noExecutedSearch: labels(missing.filter(r => !r.tools.some(search))),
      searchedWithoutTarget: labels(missing.filter(r => r.tools.some(search))),
      missedWrong: labels(missing.filter(r => r.kind === 'wrong')) },
    sufficient: { n: first.sufficient, extraCalls: labels(extra) },
    wrongSection: labels(pairs.filter(r => r.evaluation?.issues.includes('RULE_OUT_OF_SCOPE'))),
    matchedScopeButWrongRelation: pairs.filter(r => r.evaluation?.scope === 'MATCH'
      && !r.evaluation.issues.length && !r.relationMatch)
      .map(r => ({ label: r.label, expected: r.expected, saved: r.evaluation.technical })),
    secondUnknown: { n: second.n, advanced: second.actions.ADVANCE ?? 0, questionPass: second.questionPass,
      repeated: labels(tuned.filter(r => r.group === 'second' && r.review?.repeat)) },
    ...(!independent && { threeAttempts: { n: repeat.completeTriples, allPassed: repeat.allPassHistogram[3],
      failures: Object.fromEntries(Object.entries(repeat.byLabel).filter(([, outcomes]) =>
        outcomes.some(result => result !== 'passed'))) } }),
  };
}

// 拒绝对应某一次输出，不能只按题号把第一次的原因套到修复后。旧批次缺少 ACTION 的字段诊断。
export function rejectionTrace(run, events) {
  return run.attempts.map(({ id, phase }, index) => {
    const event = events.get(id);
    if (event) assert(event.label === run.label && event.ordinal === run.ordinal && event.attempt === index + 1,
      'Rejection belongs to a different attempt');
    // phase 来自输出 JSON，未能解析时不从相邻输出补值。
    return { outputPhase: phase ?? null, rejection: event ? { phase: event.phase, reason: event.reason,
      field: event.fieldPath, repaired: event.repaired, action: event.action ?? null,
      ...(event.detail ? { detail: event.detail } : {}) } : null };
  });
}

function dialogueBatch(name) {
  const plan = read(name, 'plan.json');
  const runs = lines(join(home, name, 'runs.jsonl'));
  const usage = lines(join(home, name, 'usage.jsonl'));
  const config = lines(join(home, name, 'config.jsonl'));
  const end = read(name, 'end.json');
  reconcile([{ name, plan, runs, usage, config, end }]);
  assert.equal(plan.dialogues, sha(readFileSync(new URL('../../../behavior-dialogues.mjs', import.meta.url),
    'utf8').replaceAll('\r\n', '\n')), 'Synthetic candidate changed');
  const diagnostics = read(name, 'diagnostics.json');
  assert.equal(diagnostics.batch, name);
  const events = new Map();
  for (const event of [...diagnostics.events, ...(diagnostics.actionEvents ?? [])]) {
    assert(!events.has(event.attemptId), 'Duplicate rejection');
    events.set(event.attemptId, event);
  }
  // 代理按整个并发批次预留请求。回执时的批次余量不能当作 Worker 当时的单任务余量。
  let remaining = plan.limit;
  const balance = new Map();
  for (const row of usage) {
    if (row.kind === 'RESERVED') remaining--;
    else balance.set(row.attemptId, remaining);
  }
  const stops = [];
  for (const family of plan.selected) {
    const session = runs.filter(r => r.family === family);
    const seeds = session.filter(r => r.group === 'seed');
    assert.equal(seeds.filter(submitted).length, 1);
    const turns = session.filter(r => r.group === 'multi');
    assert(turns.length > 0 && turns.length <= 6, 'Incomplete session archive');
    const respond = candidate(family);
    let question = seeds.find(submitted).opening;
    for (const [i, turn] of turns.entries()) {
      assert.equal(turn.round, i + 1, 'Missing or duplicate turn');
      const answer = respond(question, turn.round);
      if (submitted(turn)) {
        assert(turn.question === question && turn.answer === answer, 'Synthetic dialogue diverged');
        question = turn.next;
        continue;
      }
      assert.equal(i, turns.length - 1, 'Unexpected turn after interruption');
      const trace = rejectionTrace(turn, events);
      const last = trace.at(-1);
      const stage = last.rejection?.phase ?? (turn.error === 'MODEL_ACTION_INVALID' ? 'ACTION' : null);
      stops.push({ batch: name, label: turn.label, family, round: turn.round, allowed: turn.allowed,
        error: turn.error, stage, trace, finalRepairs: turn.repairs, actionRepairs: null,
        tokens: turn.tokens, runBudgetLeft: null, batchRequestLimit: plan.limit,
        batchRequestsLeftAtReceipt: balance.get(turn.attempts.at(-1).id) ?? null,
        syntheticInput: { previousQuestion: question, reconstructedAnswer: answer } });
    }
    if (submitted(turns.at(-1))) {
      assert.equal(turns.length, 6);
      assert.equal(turns.at(-1).action, 'FINISH');
    }
  }
  return { stops, recoveredOpenings: labels(runs.filter(r => r.group === 'seed' && !submitted(r))) };
}

export function replay(caseLabel) {
  const rows = ['dev', 'heldout'].flatMap(stage => collect(stage));
  const dialogues = rows.filter(r => r.version === 'tuned' && r.mode === 'dialogues');
  const batches = [...new Set(dialogues.map(r => r.batch))].map(dialogueBatch);
  const stops = batches.flatMap(b => b.stops);
  if (caseLabel !== undefined) {
    const selected = stops.find(r => r.label === caseLabel);
    assert(selected, 'Expected a stopped synthetic dialogue label');
    return selected;
  }
  const planned = new Set(dialogues.map(r => r.family)).size;
  return {
    behaviorStudy: {
      dialogues: { planned, completed: planned - stops.length,
        recoveredOpenings: batches.flatMap(b => b.recoveredOpenings),
        reviewed: dialogues.filter(r => r.review).length,
        repeated: labels(dialogues.filter(r => r.review?.repeat)),
        stops: stops.map(({ syntheticInput, ...metadata }) => metadata) },
      ...quality(rows),
    },
    qualityStudyIndependent: quality(collect('heldout', qualityHome, 'blind-new', holdout), true),
  };
}

function printSummary({ behaviorStudy, qualityStudyIndependent }) {
  const d = behaviorStudy.dialogues;
  console.log(`行为实验新版完成六轮 ${d.completed}/${d.planned}，开场重试恢复 ${d.recoveredOpenings.length} 次，重复追问 ${d.repeated.length}/${d.reviewed}`);
  console.table(d.stops.map(r => ({
    样本: r.label, 轮次: r.round, 中断: r.error, 阶段: r.stage,
    输出: r.trace.map(t => t.outputPhase ?? '?').join(' → '),
    拒绝字段: r.trace.flatMap(t => t.rejection ? [t.rejection.field] : []).join(' → ') || '未记录',
    最终输出修复: r.finalRepairs, 批次剩余请求: r.batchRequestsLeftAtReceipt,
  })));
  console.log('旧归档缺少行动修复次数与单任务剩余预算。批次剩余请求按最后一次回执时的预留账本计算。');
  for (const [name, data] of [['行为实验新版', behaviorStudy], ['QUALITY 独立集', qualityStudyIndependent]]) {
    const { first, required, sufficient, wrongSection, matchedScopeButWrongRelation } = data;
    console.log(`${name}首答综合通过 ${first.allPass}/${first.n}，相对同批对照退步 ${first.regressed.length} 条，` +
      `应查取回 ${required.retrieved}/${required.n}，材料充分仍调用工具 ${sufficient.extraCalls.length}/${sufficient.n}，` +
      `错节 ${wrongSection.length} 条，范围匹配且审计无告警但技术关系与预标不符 ${matchedScopeButWrongRelation.length} 条。`);
  }
  console.log('用 --json 查看分类及样本编号，用 --case m3-main-3 查看重建的合成输入。未归档被拒绝的问句原文。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  assert(!args.length || (args.length === 1 && args[0] === '--json') || (args.length === 2 && args[0] === '--case'),
    'Usage: node scripts/eval/interview/behavior/behavior-replay.mjs [--json | --case m3-main-3]');
  const report = replay(args[1]);
  if (args.length) console.log(JSON.stringify(report, null, 2));
  else printSummary(report);
}
