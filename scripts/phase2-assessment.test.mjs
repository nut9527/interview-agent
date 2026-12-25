import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { auditAssessment } from './phase2-assessment.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const rule = 'knowledge/doc/night';
function bindEvidence(e) {
  e.evidenceId = sha([e.ownerId, e.sourceType, e.sourceId, e.sourceVersion,
    e.normalizationVersion, e.sourceHash, e.offsetStart + ':' + e.offsetEnd].join('\n'));
  return e.evidenceId;
}

function bindClaim(item, answerHash) {
  const claim = item.claim;
  claim.semanticCheck = 'MODEL_PROPOSED';
  claim.claimId = sha(['s:answer:2', answerHash, item.dimension, claim.claimText,
    '[' + claim.evidenceIds.join(', ') + ']'].join('\n'));
}

function fixture() {
  const answer = '我💡使用联合唯一键来去重。';
  const day = { chunkId: 'day', content: '日间使用流水号。' };
  const night = { chunkId: 'night', content: '夜间使用联合唯一键。' };
  const content = [day.content, night.content].join('\n');
  const doc = { id: 'doc', title: '交易手册', content, version: 2, sha256: sha(content), excerpts: [day] };
  const receipt = { id: doc.id, title: doc.title, version: doc.version, sha256: doc.sha256, excerpts: [night] };
  const meta = { ownerId: 7, normalizationVersion: 'RAW_UTF16', validity: 'VALID' };
  const self = { ...meta, sourceId: 's:answer:2', sourceType: 'ANSWER_SELF_REPORT',
    sourceVersion: sha(answer), sourceHash: sha(answer), offsetStart: 1, offsetEnd: 5, quote: '💡使用' };
  const ref = { ...meta, sourceId: rule, sourceType: 'KNOWLEDGE_EXCERPT',
    sourceVersion: '2@' + doc.sha256, sourceHash: sha(night.content), offsetStart: 4, offsetEnd: 9, quote: '联合唯一键' };
  const tech = { dimension: 'TECHNICAL_CORRECTNESS', status: 'OBSERVED', technicalReview: 'REVIEW_REQUIRED',
    claim: { status: 'SUPPORTED', claimText: '自述与资料一致', evidenceIds: [bindEvidence(self), bindEvidence(ref)] },
    citations: [{ evidenceId: self.evidenceId, relation: 'SELF_REPORT' }, { evidenceId: ref.evidenceId, relation: 'SUPPORT' }] };
  const rest = ['EVIDENCE_SUFFICIENCY', 'CAUSAL_EXPLANATION', 'TRADEOFFS', 'RESPONSIBILITY', 'EXPRESSION'];
  const items = [tech, ...rest.map(dimension => ({ dimension, status: 'NOT_OBSERVED', citations: [],
    claim: { status: 'INSUFFICIENT', claimText: '尚无依据', evidenceIds: [] } }))];
  for (const item of items) bindClaim(item, self.sourceHash);
  const detail = { protocolVersion: 'six-dimensions-v1', rubric: { version: 'behavioral-six-v1' }, items, evidence: [self, ref] };
  const evaluation = { round: 2, decision: { evidence: '使用联合唯一键', level: 'STRONG' },
    knowledgeSources: [receipt], assessment: { detail } };
  const session = { sessionId: 's', agent: { training: { knowledge: [doc] }, evaluations: [evaluation] },
    turns: [{ speaker: 'user', content: '上一轮' }, { speaker: 'interviewer', content: '本轮问题' },
      { speaker: 'user', content: answer }] };
  return { session, round: 2, self, ref, doc, night, tech, receipt, evaluation, detail, items };
}

test('same-round tool evidence and UTF-16 answer offsets are independently verified', () => {
  const sample = fixture();
  const result = auditAssessment({ ...sample, allowedRuleSources: [rule] });
  assert.deepEqual(result, { issues: [], observed: 1, unknown: 5, technical: 'SUPPORTED', evidence: 2,
    references: 1, retrievedReferences: 1, scope: 'MATCH' });
  sample.doc.excerpts.push(sample.night);
  sample.evaluation.knowledgeSources = [];
  assert.equal(auditAssessment(sample).retrievedReferences, 0);
  assert.deepEqual(auditAssessment(sample).issues, []);
});

test('a similar rule outside the registered scope never validates a technical claim', () => {
  const result = auditAssessment({ ...fixture(), allowedRuleSources: [] });
  assert.equal(result.scope, 'MISMATCH');
  assert.deepEqual(result.issues, ['RULE_OUT_OF_SCOPE']);
});

test('a question reference must match its own frozen version', () => {
  const sample = fixture();
  sample.session.agent.training.question = { id: 'q', version: 3, referenceAnswer: sample.night.content };
  Object.assign(sample.ref, { sourceType: 'QUESTION_REFERENCE', sourceId: 'q', sourceVersion: '3' });
  sample.tech.citations[1].evidenceId = bindEvidence(sample.ref);
  sample.tech.claim.evidenceIds[1] = sample.ref.evidenceId;
  bindClaim(sample.tech, sample.self.sourceHash);
  assert.deepEqual(auditAssessment(sample).issues, []);
  sample.ref.sourceVersion = '2';
  assert(auditAssessment(sample).issues.includes('SOURCE_VERSION_INVALID'));
});

test('counterevidence must be preserved as a disputed observation', () => {
  const sample = fixture();
  sample.tech.majorCorrection = true;
  sample.tech.citations[1].relation = 'COUNTEREVIDENCE';
  assert(auditAssessment(sample).issues.includes('UNRESOLVED_CONFLICT'));
  sample.tech.claim.status = 'DISPUTED';
  assert.deepEqual(auditAssessment(sample).issues, []);
});

test('zero observations stay unknown and do not manufacture technical correctness', () => {
  const sample = fixture();
  sample.detail.evidence = [];
  Object.assign(sample.tech, { status: 'NOT_OBSERVED', citations: [], technicalReview: 'INSUFFICIENT',
    claim: { claimText: '尚无证据', status: 'INSUFFICIENT', evidenceIds: [] } });
  bindClaim(sample.tech, sample.self.sourceHash);
  const result = auditAssessment(sample);
  assert.deepEqual(result.issues, []);
  assert.equal(result.observed, 0);
  assert.equal(result.unknown, 6);
  assert.equal(result.technical, 'INSUFFICIENT');
});

test('malformed, hidden or missing evaluations are not successful empty results', () => {
  for (const value of [null, undefined, { session: { agent: null }, round: 1 }])
    assert.deepEqual(auditAssessment(value).issues, ['EVALUATION_MISSING']);
  const sample = fixture();
  sample.evaluation.assessment = null;
  assert.deepEqual(auditAssessment(sample).issues, ['DETAIL_MISSING']);
  sample.session.agent.evaluations.push(sample.evaluation);
  assert.deepEqual(auditAssessment(sample).issues, ['DUPLICATE_EVALUATION']);
});

test('invalid versions, missing references, altered quotes and unknown dimensions fail closed', () => {
  for (const [failure, corrupt] of [
    ['SOURCE_REVOKED', s => { s.session.sourceRevoked = true; }],
    ['SOURCE_OUT_OF_SCOPE', s => { s.evaluation.knowledgeSources = []; s.session.agent.evaluations.push({ round: 1, knowledgeSources: [s.receipt] }); }],
    ['SOURCE_OUT_OF_SCOPE', s => { s.self.sourceId = 's:answer:1'; }],
    ['SOURCE_VERSION_INVALID', s => { s.ref.sourceHash = s.doc.sha256; }],
    ['SOURCE_VERSION_INVALID', s => { s.self.validity = 'REVOKED'; }],
    ['MIXED_OWNERS', s => { s.self.ownerId = 42; }],
    ['SNAPSHOT_INVALID', s => { s.doc.content += '已篡改'; }],
    ['RECEIPT_MISMATCH', s => { s.receipt.version++; }],
    ['QUOTE_MISMATCH', s => { s.self.offsetStart++; s.self.quote = s.self.quote.slice(1); }],
    ['DECISION_QUOTE_INVALID', s => { s.evaluation.decision.evidence = '不属于本轮'; }],
    ['INVALID_DIMENSIONS', s => { s.items[1] = s.items[2]; }],
    ['INVALID_DIMENSIONS', s => { s.items[1].dimension = 'OWNERSHIP'; }],
    ['UNKNOWN_PROMOTED', s => { s.items[1].claim.status = 'SUPPORTED'; }],
    ['CLAIM_LINK_MISMATCH', s => { s.tech.claim.evidenceIds = [s.self.evidenceId]; }],
    ['EVIDENCE_ID_MISMATCH', s => { s.self.evidenceId = 'replaced'; }],
    ['CLAIM_ID_MISMATCH', s => { s.tech.claim.claimText = '与原观察不一致'; }],
    ['UNVERIFIED_TECHNICAL', s => { s.tech.citations.pop(); }],
    ['INVALID_RELATION', s => { s.tech.citations[1].relation = 'SELF_REPORT'; }],
    ['CITATION_MISSING', s => { s.tech.citations[1] = null; }],
  ]) {
    const sample = fixture();
    corrupt(sample);
    assert(auditAssessment(sample).issues.includes(failure), failure);
  }
});
