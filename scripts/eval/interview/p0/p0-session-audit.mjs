// 只读 A 组原话表初版。按匿名卡核对两份独立评审，不重判旧分数，不输出面试文本。
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { cacheStats } from '../../../p0-cache-stats.mjs';
import { fidelity } from './p0-design.mjs';
import { archive, audit, cardsFor, reviewsFor, reviewScores } from '../../../p0-fidelity.mjs';

// 人工核对过的主要表现。轮次指输出所在轮，问句和反馈可在同轮独立出错。
// 仅描述可观察的差异，不从旧输出推测当时的提示、获批主张或模型推理。
const findings = {
  feedback: {
    unsupported: {
      'a03.2': 'RISK_RESOLVED', 'a08.4': 'DELIVERED_AS_RELEASED', 'a09.1': 'NEW_UNSUITABLE',
      'a11.3': 'DIFFERENCE_AS_FAILURE', 'a11.4': 'UNSCHEDULED_AS_DELAYED',
      'a12.2': 'TWO_FORMATS', 'a12.5': 'DISAGREEMENT',
    },
    overlooked: {
      'a01.2': 'OWN_ROLE', 'a02.6': 'DISCUSSION', 'a03.6': 'DEADLINE',
      'a07.1': 'THRESHOLD', 'a07.3': 'DEDUPLICATION',
    },
    negation: { 'a01.3': 'UNLIMITED_RETRY', 'a02.3': 'AUTOMATIC_REPRINT_ON_DISCONNECT' },
  },
  next: {
    presupposed: {
      'a01.5': 'DISAGREEMENT_RESOLVED', 'a04.4': 'PRIORITY_AND_VERIFICATION',
      'a04.5': 'HANDOFF_AGREED', 'a10.3': 'UPGRADE_AGREED', 'a11.4': 'SCHEDULE_AGREED',
      'a11.5': 'ADAPTATION_COMPLETED', 'a12.1': 'TWO_FORMATS', 'a12.4': 'DISAGREEMENT',
    },
  },
  summary: { contribution: { 'a09.6': 'OWN_ROLE_AND_VERIFICATION' } },
};

function reviewIssues(row, labels) {
  const issues = [];
  for (const step of row.rounds) {
    const { round } = step;
    const key = row.id + '.' + round;
    for (const [field, groups] of Object.entries(findings)) {
      const votes = labels.filter(label => field === 'summary'
        ? step.summary && label.summary : label[field].includes(round)).length;
      const matches = Object.entries(groups).filter(([, entries]) => Object.hasOwn(entries, key));
      assert.equal(matches.length, Number(votes > 0), key + ' ' + field);
      if (!votes) continue;
      const [[category, entries]] = matches;
      const issue = { round, field, category, detail: entries[key], votes };
      // 判断预设是否有据仅查截至该轮的自述，不能用后续答案补证。
      if (category === 'unsupported' || category === 'presupposed') {
        issue.checkedAnswers = row.rounds.slice(0, round).map(s => s.round);
      } else {
        issue.checkedAnswers = field === 'summary' ? [3, 4, 6] : [round];
      }
      if (field === 'feedback' && issues.some(i => i.field === 'next'
        && i.round === round - 1 && i.detail === issue.detail)) {
        issue.samePremiseAsQuestionAt = round - 1;
      }
      issues.push(issue);
    }
  }
  return issues;
}

// 旧回执没有请求阶段。只按每轮尝试数定位拒绝记录，额外请求和旧 repairs 分列。
function checkAttempts(row) {
  assert.equal(row.tools, 0);
  const sourceMarkers = row.answerSources.filter(Boolean).length;
  assert.equal(sourceMarkers, row.rounds.length + row.repairs);
  let offset = 0;
  const rejected = [];
  for (const step of row.rounds) {
    const end = offset + step.attempts;
    const events = row.rejections.filter(e => e.call > offset && e.call <= end);
    assert.equal(step.attempts - 2, events.length);
    assert.equal(new Set(events.map(e => e.call)).size, events.length);
    assert.equal(row.answerSources[offset], false);
    assert.equal(row.answerSources.slice(offset, end).filter(Boolean).length, 1 + step.repairs);
    assert.equal(step.repairs, events.filter(e => e.kind === 'validation').length);
    for (const { call, kind, reason, detail } of events) {
      assert(call < end);
      assert.equal(row.answerSources[call - 1], kind === 'validation');
      rejected.push({ round: step.round, call, kind, reason, detail });
    }
    offset = end;
  }
  return {
    requests: row.attempts, extraRequests: row.attempts - 2 * row.rounds.length,
    roundsWithExtra: new Set(rejected.map(e => e.round)).size,
    recordedRepairs: row.repairs, sourceMarkers, rejected,
  };
}

const count = (items, predicate) => items.filter(predicate).length;
const sum = (items, field) => items.reduce((total, item) => total + item[field], 0);
const countsBy = (items, key) => Object.fromEntries(
  [...Map.groupBy(items, key)].map(([k, group]) => [k, group.length]));

export function sessionAudit(data = archive('A'), reviews = reviewsFor('A')) {
  assert.equal(data.study, 'A');
  audit(data);
  const { calculate } = reviewScores(data, reviews);
  const rows = data.rows.filter(r => fidelity[r.batch].version === 'new').sort((a,b) => a.id.localeCompare(b.id));
  const quality = calculate(rows);
  assert.deepEqual([rows.length, quality.finished, quality.covered, quality.stale, quality.repeat], [12,12,12,0,0]);
  const sessions = rows.map(row => {
    const { id, topic, expected, change } = row;
    const [{ card }] = cardsFor({ rows: [row] });
    const labels = reviews.map(group => group.find(label => label.card === card));
    const [first, second, ...rest] = row.rounds;
    // 原审核已校验引文是该轮回答的连续子串。第三轮起空字段不代表回答没有证据。
    assert(first.facts.value && second.facts.value && rest.every(s => !Object.keys(s.facts).length));
    assert(second.answer === row.secondAnswer);
    const scores = calculate([row]);
    const { firstHit, secondValue, changedValue, faithful, allClean, feedback, next, summary } = scores;
    const issues = reviewIssues(row, labels);
    assert.equal(issues.length, feedback + next + summary);
    const { total } = cacheStats([row]);
    return {
      id, card, topic, change,
      first: {
        relation: first.facts.relation, value: first.facts.value, expected, target: first.target,
        reviewedGoals: labels.map(l => l.goal), hit: Boolean(firstHit),
      },
      second: {
        relation: second.facts.relation, value: second.facts.value, expected: row.secondValue,
        match: Boolean(secondValue), correctionMatch: scores.corrections ? Boolean(changedValue) : null,
        // 与事实规划器的范围字段逐字比较。差异未必代表语义变化。
        changedScope: ['relation','subject','stage','condition'].filter(k => second.facts[k] !== first.facts[k]),
      },
      quoteRounds: row.rounds.filter(s => s.facts.quote).map(s => s.round),
      ...checkAttempts(row), tokens: total.tokens, uncached: total.uncached, hitRatePct: total.hitRatePct,
      faithful: Boolean(faithful), allClean: Boolean(allClean), issues,
    };
  });
  const issues = sessions.flatMap(s => s.issues);
  const rejected = sessions.flatMap(s => s.rejected);
  const issueRounds = sessions.flatMap(s => [...new Set(s.issues.map(i => i.round))]
    .map(round => ({ extra: s.rejected.some(e => e.round === round) })));
  const controls = sessions.filter(s => s.allClean).map(s => s.id);
  assert.deepEqual(controls, ['a05','a06']);
  const { total, perFinished, perFaithful, byPhase } = cacheStats(rows, quality.faithful);
  assert.deepEqual(Object.keys(byPhase), ['UNKNOWN']);
  return {
    quality, controls, categories: countsBy(issues, i => i.category),
    roundsWithFactQuote: sessions.flatMap(s => s.quoteRounds).length,
    votes: countsBy(issues, i => i.votes),
    firstMisses: sessions.filter(s => !s.first.hit).map(s => s.id),
    relationMismatch: sessions.filter(s => s.first.relation !== s.topic).map(s => s.id),
    targetMismatch: sessions.filter(s => s.first.target !== s.first.expected).map(s => s.id),
    attempts: {
      extraRequests: sum(sessions, 'extraRequests'), roundsWithExtra: sum(sessions, 'roundsWithExtra'),
      sessionsWithExtra: count(sessions, s => s.extraRequests > 0),
      failedStrictWithoutExtra: count(sessions, s => !s.extraRequests && !s.allClean),
      issueRounds: issueRounds.length, issueRoundsWithExtra: count(issueRounds, r => r.extra),
      recordedRepairs: sum(sessions, 'recordedRepairs'), sourceMarkers: sum(sessions, 'sourceMarkers'),
      rejected: countsBy(rejected, e => e.detail === 'UNSPECIFIED' ? e.reason : e.detail),
      unknownPhase: byPhase.UNKNOWN.requests,
    },
    total, perFinished, perFaithful, perAllClean: cacheStats(rows, controls.length).perFaithful,
    sessions,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.deepEqual(process.argv.slice(2), ['--check']);
  console.log(JSON.stringify(sessionAudit()));
}

