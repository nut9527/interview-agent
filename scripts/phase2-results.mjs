// 只导出合成题与汇总指标，不导出用户号、会话号、访问凭据、完整请求或原始回执。
import assert from 'node:assert/strict';
import { cases } from './phase2-cases.mjs';
import { auditAssessment } from './phase2-assessment.mjs';

export function usage(attempts) {
  const sum = key => attempts.reduce((n,a) => n + (a[key] ?? 0), 0);
  return {calls:attempts.length, input:sum('input'), output:sum('output'), tokens:sum('tokens'),
    unknown:attempts.filter(a => !Number.isInteger(a.tokens)).length};
}

export function tools(row) {
  const tools = row.receipts.map(receipt => {
    const actor = row.fixedReserved && receipt.id === 'fixed-search-1' ? 'prefetch'
      : row.attempts.some(a => a.toolsRequested?.some(t => t.id === receipt.id && t.name === receipt.name)) ? 'model' : 'unmatched';
    const result = JSON.parse(receipt.result);
    return {actor, tool:receipt.name, execution:receipt.execution, status:result.status,
      delivered:row.attempts.some(a => a.received?.includes(receipt.id)),
      hiddenVisible:row.attempts.some(a => a.revealed?.length && (actor === 'prefetch' || a.received?.includes(receipt.id)))};
  });
  return tools;
}

function allowedRules(row, c) {
  if (!c) return;
  if (['offtopic','unanswered'].includes(c.kind)) return [];
  const doc = row.session.agent.training.knowledge[0];
  const evaluation = row.session.agent.evaluations.find(e => e.round === row.round);
  const chunks = [...doc.excerpts, ...(evaluation?.knowledgeSources ?? []).flatMap(r => r.excerpts)];
  // 按事先规定的材料分区约束引文，不用模型自己的分类决定适用范围。
  const second = c.rulePart === undefined ? c.toolNeed === 'required' ||
    (c.kind === 'shallow' && ['rag-key','job-watch'].includes(c.family)) : c.rulePart === 2;
  return chunks.filter(k => second ? c.withheldMarkers.some(m => k.content.includes(m)) : k.content.includes(c.initialMarker))
    .map(k => 'knowledge/' + doc.id + '/' + k.chunkId);
}

export function inspect(row, review, samples = cases) {
  const {label, status, error, repairs, route, elapsed:ms, round, attempts, session} = row;
  const c = samples.find(s => s.id === label.replace(/-(prefetch|second)$/, ''));
  const group = /^m\d+-/.test(label) ? 'multi' : !round ? 'seed'
    : label.endsWith('-prefetch') ? 'prefetch' : label.endsWith('-second') ? 'second' : 'first';
  const main = group === 'first';
  if (main) {
    // SCOPED 可能有意过滤初始错节。确认真实快照仍是首段，且出站目录没有替换成应查的正文。
    const scope=attempts[0]?.answerScope;
    const filtered=['SCOPED','SCOPED_PREFIX'].includes(row.config?.claimBinding?.layout) && c?.toolNeed==='required' &&
      scope?.section && c.answer.includes(scope.section) && scope.matchingExcerptIds?.length===0 &&
      session?.agent.training.knowledge[0].excerpts[0]?.content.includes(c.initialMarker);
    assert(c && (attempts[0]?.initial || filtered) && !attempts[0].revealed.length, 'Initial context mismatch ' + label);
  }
  const out = {label, group, status, error, repairs, route, ms, ...usage(attempts), tools:tools(row)};
  if (main) Object.assign(out, {expected:c.expectedRelation, need:c.toolNeed});
  if (review) {
    const {aligned, single, grounded, verdict, note} = review;
    assert([aligned,single,grounded].every(b => typeof b === 'boolean') && typeof note === 'string');
    out.review = {aligned, single, grounded, verdict, note};
  }
  if (!round || status !== 'SUCCEEDED') return out;
  const e = session.agent.evaluations.find(i => i.round === round);
  const turns = session.turns.filter(t => t.speaker === 'interviewer');
  const next = round < session.totalRounds ? turns[round].content : undefined;
  const evaluation = auditAssessment({session, round, allowedRuleSources:allowedRules(row,c)});
  const answer = session.turns.filter(t => t.speaker === 'user')[round-1].content;
  if (c) assert.equal(answer, round === 1 ? c.answer : c.followupAnswer);
  Object.assign(out, {action:e.decision.action, gap:e.decision.gap, next, evaluation,
    dimensions:e.assessment.detail.items.filter(i => i.status === 'OBSERVED').map(i => i.dimension)});
  if (group === 'multi') Object.assign(out, {question:turns[round-1].content, answer});
  if (main) out.relationMatch = (evaluation.technical === 'DISPUTED' ? 'CONTRADICTED' : evaluation.technical) === c.expectedRelation;
  return out;
}

export function summarize(rows) {
  const committed = rows.filter(r => r.status === 'SUCCEEDED');
  const count = (rs, predicate) => rs.filter(predicate).length;
  const reviewed = committed.filter(r => r.review);
  const good = reviewed.filter(r => r.review.aligned && r.review.single && r.review.grounded);
  const total = key => rows.reduce((n,r) => n + r[key],0);
  const times = rows.map(r => r.ms).sort((a,b) => a-b);
  return {n:rows.length, committed:committed.length, failed:rows.length-committed.length,
    reviewed:reviewed.length, aligned:count(reviewed,r=>r.review.aligned), single:count(reviewed,r=>r.review.single),
    grounded:count(reviewed,r=>r.review.grounded), questionPass:good.length,
    technicalMatch:count(committed,r=>r.relationMatch),
    allPass:count(good,r=>r.relationMatch && !r.evaluation.issues.length),
    observed:committed.reduce((n,r) => n + (r.evaluation?.observed??0),0),
    unknownDimensions:committed.reduce((n,r) => n + (r.evaluation?.unknown??0),0),
    required:count(rows,r=>r.need==='required'),
    fetched:count(rows,r=>r.need==='required' && r.tools.some(t=>t.actor==='model' && t.tool==='search_knowledge' && t.execution==='EXECUTED'
      && t.status==='FOUND' && t.delivered && t.hiddenVisible)),
    zero:count(rows,r => !r.tools.length), calls:total('calls'), tokens:total('tokens'), unknownUsage:total('unknown'),
    p50Ms:times[Math.ceil(times.length*.5)-1], p95Ms:times[Math.ceil(times.length*.95)-1]};
}
