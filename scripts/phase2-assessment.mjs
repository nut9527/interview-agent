// 复核已持久化的六维观察。来源与位置正确不代表规则适用或语义成立。
// 仅返回计数和固定错误码，不在诊断里复制候选人的回答或资料。
import { createHash } from 'node:crypto';

const dimensions = ['EVIDENCE_SUFFICIENCY', 'TECHNICAL_CORRECTNESS', 'CAUSAL_EXPLANATION',
  'TRADEOFFS', 'RESPONSIBILITY', 'EXPRESSION'];
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && !!value.trim();
const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
const isBoundary = (value, i) => !(value.charCodeAt(i - 1) >= 0xd800 && value.charCodeAt(i - 1) <= 0xdbff
  && value.charCodeAt(i) >= 0xdc00 && value.charCodeAt(i) <= 0xdfff);

// 初始快照与本轮工具回执分开处理。另一轮检索到的片段不能为本轮评价背书。
function sourceCatalog(session, evaluation, round, answer, issues) {
  const training = session.agent?.training;
  const sources = new Map();
  if (text(answer) && text(session.sessionId)) {
    sources.set(session.sessionId + ':answer:' + round, { type: 'ANSWER_SELF_REPORT', content: answer, version: sha(answer) });
  } else issues.add('ANSWER_MISSING');
  const q = training?.question;
  if (text(q?.id) && text(q.referenceAnswer) && Number.isInteger(q.version)) {
    sources.set(q.id, { type: 'QUESTION_REFERENCE', content: q.referenceAnswer, version: String(q.version) });
  }
  const docs = new Map();
  function add(doc, excerpts, retrieved) {
    for (const chunk of list(excerpts)) {
      if (!text(chunk?.chunkId) || !text(chunk.content) || !doc.content.includes(chunk.content)) {
        issues.add('EXCERPT_MISMATCH');
        continue;
      }
      const id = 'knowledge/' + doc.id + '/' + chunk.chunkId;
      const previous = sources.get(id);
      if (previous && previous.content !== chunk.content) issues.add('EXCERPT_CONFLICT');
      if (!previous) sources.set(id, { type: 'KNOWLEDGE_EXCERPT', content: chunk.content,
        version: doc.version + '@' + doc.sha256, retrieved });
    }
  }
  for (const doc of list(training?.knowledge)) {
    if (!text(doc?.id) || docs.has(doc.id) || !Number.isInteger(doc.version) || !text(doc.content)
      || sha(doc.content) !== doc.sha256 || !Array.isArray(doc.excerpts)) {
      issues.add('SNAPSHOT_INVALID');
      continue;
    }
    docs.set(doc.id, doc);
    add(doc, doc.excerpts, false);
  }
  for (const ref of list(evaluation.knowledgeSources)) {
    const doc = docs.get(ref?.id);
    if (!doc || doc.version !== ref.version || doc.sha256 !== ref.sha256 || doc.title !== ref.title
      || !Array.isArray(ref.excerpts)) issues.add('RECEIPT_MISMATCH');
    else add(doc, ref.excerpts, true);
  }
  return sources;
}

function verifyEvidence(entry, source, issues) {
  if (!source || source.type !== entry.sourceType) {
    issues.add('SOURCE_OUT_OF_SCOPE');
    return false;
  }
  if (entry.normalizationVersion !== 'RAW_UTF16' || entry.validity !== 'VALID'
      || source.version !== entry.sourceVersion || sha(source.content) !== entry.sourceHash) {
    issues.add('SOURCE_VERSION_INVALID');
    return false;
  }
  const { offsetStart: start, offsetEnd: end, quote } = entry;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > source.content.length
      || !isBoundary(source.content, start) || !isBoundary(source.content, end)
      || !text(quote) || quote.length > 500 || source.content.slice(start, end) !== quote) {
    issues.add('QUOTE_MISMATCH');
    return false;
  }
  // 和 EvaluationEngine.cite 相同的来源身份。片段偏移被改到另一处相同原文时，仅匹配 quote 无法发现。
  if (entry.evidenceId !== sha([entry.ownerId, entry.sourceType, entry.sourceId, entry.sourceVersion,
    entry.normalizationVersion, entry.sourceHash, start + ':' + end].join('\n'))) {
    issues.add('EVIDENCE_ID_MISMATCH');
    return false;
  }
  return true;
}

// allowedRuleSources 由题目在评分前指定，仅限制技术结论所依据的来源。未登记时不判断业务适用性。
export function auditAssessment(input) {
  const { session, round, allowedRuleSources } = input ?? {};
  const issues = new Set();
  const result = { observed: 0, unknown: 0, technical: 'UNAVAILABLE', evidence: 0, references: 0,
    retrievedReferences: 0, scope: 'NOT_CHECKED' };
  const report = () => ({ ...result, issues: [...issues] });
  const matches = list(session?.agent?.evaluations).filter(e => e?.round === round);
  if (session?.sourceRevoked) issues.add('SOURCE_REVOKED');
  if (!Number.isInteger(round) || round < 1 || matches.length !== 1) {
    issues.add(matches.length > 1 ? 'DUPLICATE_EVALUATION' : 'EVALUATION_MISSING');
    return report();
  }
  const evaluation = matches[0];
  const answer = list(session.turns).filter(t => t?.speaker === 'user')[round - 1]?.content;
  const excerpt = evaluation.decision?.evidence;
  if (typeof excerpt !== 'string' || !text(answer) || !answer.includes(excerpt)
    || excerpt.length > 500 || (excerpt.length && !text(excerpt))
    || (excerpt.length < 4 && evaluation.decision?.level !== 'INSUFFICIENT')) issues.add('DECISION_QUOTE_INVALID');
  const detail = evaluation.assessment?.detail;
  if (!Array.isArray(detail?.items) || !Array.isArray(detail?.evidence)) {
    issues.add('DETAIL_MISSING');
    return report();
  }
  if (detail.protocolVersion !== 'six-dimensions-v1' || detail.rubric?.version !== 'behavioral-six-v1')
    issues.add('UNSUPPORTED_PROTOCOL');
  const sources = sourceCatalog(session, evaluation, round, answer, issues);
  const entries = new Map(), owners = new Set(), seen = new Set(), cited = new Set();
  for (const e of detail.evidence) {
    if (!text(e?.evidenceId) || entries.has(e.evidenceId)) {
      issues.add('INVALID_EVIDENCE_ID');
      continue;
    }
    entries.set(e.evidenceId, e);
    if (e.ownerId == null) issues.add('OWNER_MISSING');
    else owners.add(e.ownerId);
    const source = sources.get(e.sourceId);
    if (!verifyEvidence(e, source, issues)) continue;
    result.evidence++;
    if (source.type !== 'ANSWER_SELF_REPORT') result.references++;
    if (source.retrieved) result.retrievedReferences++;
  }
  if (owners.size > 1) issues.add('MIXED_OWNERS');
  for (const item of detail.items) {
    const dimension = item?.dimension;
    if (!dimensions.includes(dimension) || seen.has(dimension)) {
      issues.add('INVALID_DIMENSIONS');
      continue;
    }
    seen.add(dimension);
    const technical = dimension === 'TECHNICAL_CORRECTNESS';
    const status = item.claim?.status;
    const observed = item.status === 'OBSERVED';
    const ids = item.claim?.evidenceIds, links = item.citations;
    if (technical && ['SUPPORTED', 'INSUFFICIENT', 'DISPUTED', 'CONTRADICTED'].includes(status)) result.technical = status;
    if (!text(item.claim?.claimText) || !Array.isArray(ids) || !Array.isArray(links)
      || !ids.every(text) || item.claim.semanticCheck !== 'MODEL_PROPOSED') {
      issues.add('INVALID_CLAIM');
      continue;
    }
    // DetailedEvaluationEngine 的主张 ID 绑定本轮回答版本和有序的证据列表。
    if (text(session.sessionId) && text(answer) && item.claim.claimId !== sha([session.sessionId + ':answer:' + round,
      sha(answer), dimension, item.claim.claimText, '[' + ids.join(', ') + ']'].join('\n'))) issues.add('CLAIM_ID_MISMATCH');
    if (!observed) {
      if (!['NOT_OBSERVED', 'NOT_APPLICABLE'].includes(item.status)
        || status !== 'INSUFFICIENT' || links.length || ids.length || item.majorCorrection
        || (technical && item.technicalReview !== 'INSUFFICIENT')) issues.add('UNKNOWN_PROMOTED');
      else result.unknown++;
      continue;
    }
    result.observed++;
    if (!['SUPPORTED', 'DISPUTED'].includes(status) || links.length < 1 || links.length > 3
      || (item.majorCorrection && !technical)) issues.add('INVALID_OBSERVATION');
    const expectedIds = new Set(links.map(link => link?.evidenceId));
    if (ids.length !== expectedIds.size || new Set(ids).size !== ids.length
      || ids.some(id => !expectedIds.has(id))) issues.add('CLAIM_LINK_MISMATCH');
    let self = false, independent = false;
    for (const link of links) {
      const entry = entries.get(link?.evidenceId);
      if (!entry) {
        issues.add('CITATION_MISSING');
        continue;
      }
      cited.add(entry.evidenceId);
      if (entry.sourceType === 'ANSWER_SELF_REPORT') {
        if (link.relation === 'SELF_REPORT') self = true;
        else issues.add('INVALID_RELATION');
      } else {
        if (['SUPPORT', 'COUNTEREVIDENCE'].includes(link.relation)) independent = true;
        else issues.add('INVALID_RELATION');
        if (technical && Array.isArray(allowedRuleSources)) {
          if (!allowedRuleSources.includes(entry.sourceId)) {
            issues.add('RULE_OUT_OF_SCOPE');
            result.scope = 'MISMATCH';
          } else if (result.scope !== 'MISMATCH') result.scope = 'MATCH';
        }
      }
      if ((item.majorCorrection || link.relation === 'COUNTEREVIDENCE') && status !== 'DISPUTED')
        issues.add('UNRESOLVED_CONFLICT');
    }
    if (!self) issues.add('MISSING_SELF_REPORT');
    if (technical && (!independent || item.technicalReview !== 'REVIEW_REQUIRED')) issues.add('UNVERIFIED_TECHNICAL');
  }
  if (seen.size !== dimensions.length) issues.add('INVALID_DIMENSIONS');
  if (cited.size !== entries.size) issues.add('UNLINKED_EVIDENCE');
  return report();
}
