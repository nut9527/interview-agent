import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { answerEvidence, referenceEvidence, roundReferenceEvidence } from './answerEvidence.ts';

const evidence = { sourceId: 's:answer:1', sourceType: 'ANSWER_SELF_REPORT', validity: 'VALID',
  normalizationVersion: 'RAW_UTF16', offsetStart: 1, offsetEnd: 3, quote: '😀' };
test('UTF-16 highlighting preserves Chinese, CRLF, emoji and whitespace', () => {
  assert.deepEqual(answerEvidence(evidence, 's:answer:1', '甲😀\r\n乙 '), { before: '甲', quote: '😀', after: '\r\n乙 ' });
});
test('archived question and knowledge excerpts resolve only against their frozen version and identity', () => {
  const base = { validity: 'VALID', normalizationVersion: 'RAW_UTF16', offsetStart: 0, offsetEnd: 3, quote: '唯一键' };
  const training = { question: { id: 'q', version: 2, referenceAnswer: '唯一键约束重复请求' },
    knowledge: [{ id: 'd', version: 3, sha256: 'doc-hash', content: '唯一键也要核对返回结果', excerpts: [{ chunkId: 'c', content: '唯一键也要核对返回结果' }] }] };
  const q = { ...base, sourceType: 'QUESTION_REFERENCE', sourceId: 'q', sourceVersion: '2' };
  const k = { ...base, sourceType: 'KNOWLEDGE_EXCERPT', sourceId: 'knowledge/d/c', sourceVersion: '3@doc-hash' };
  assert.equal(referenceEvidence(q, training).quote, '唯一键');
  assert.equal(referenceEvidence(k, training).quote, '唯一键');
  for (const invalid of [{ ...q, sourceVersion: '3' }, { ...q, sourceId: 'other' }, { ...k, sourceVersion: '3@changed' },
    { ...k, sourceId: 'knowledge/d/other' }, { ...k, validity: 'REVOKED' }, { ...k, normalizationVersion: 'LF_V1' }, { ...k, sourceType: 'RESUME' }])
    assert.equal(referenceEvidence(invalid, training), null);
  assert.equal(referenceEvidence(q), null);
  training.knowledge[0].content = 'different original';
  assert.equal(referenceEvidence(k, training), null);
});
test('cannot search another occurrence, another session, revoked or missing answer', () => {
  for (const changed of [{ offsetStart: 0, offsetEnd: 2 }, { validity: 'REVOKED' }, { sourceId: 'other:answer:1' },
    { sourceType: 'KNOWLEDGE' }, { normalizationVersion: 'unknown' }, { offsetStart: -1 }, { offsetEnd: 10 }])
    assert.equal(answerEvidence({ ...evidence, ...changed }, 's:answer:1', '甲😀'), null);
  assert.equal(answerEvidence(evidence, 's:answer:1', undefined), null);
  assert.equal(answerEvidence({ ...evidence, offsetEnd: 2, quote: '\uD83D' }, 's:answer:1', '甲😀'), null);
});
test('LF contract is explicit and preserves offset semantics', () => {
  assert.deepEqual(answerEvidence({ ...evidence, normalizationVersion: 'LF_V1', offsetStart: 2, offsetEnd: 3, quote: '乙' },
    's:answer:1', '甲\r\n乙'), { before: '甲\n', quote: '乙', after: '' });
});

const sha256 = text => createHash('sha256').update(text).digest('hex');
function retrieved() {
  const excerpt = { chunkId: 'd:v2:b2:2', heading: '补偿规则', startLine: 4, endLine: 5,
    content: '# 补偿规则\n🌙夜间重放不得超过 47 分钟。' };
  const content = '# 普通交易\n冲突后只读结果。\n\n' + excerpt.content;
  const doc = { id: 'd', title: '项目手册', version: 2, sha256: sha256(content) };
  const training = { knowledge: [{ ...doc, sourceName: '手册', content, excerpts: [] }] };
  const evaluation = { round: 2, knowledgeSources: [{ ...doc, excerpts: [excerpt] }] };
  const start = excerpt.content.indexOf('47');
  const citation = { sourceType: 'KNOWLEDGE_EXCERPT', sourceId: 'knowledge/d/' + excerpt.chunkId,
    sourceVersion: '2@' + doc.sha256, sourceHash: sha256(excerpt.content), validity: 'VALID',
    normalizationVersion: 'RAW_UTF16', offsetStart: start, offsetEnd: start + 5, quote: '47 分钟' };
  return { training, evaluation, citation, excerpt };
}

test('a receipt outside the initial catalog is usable only in its own evaluation', async () => {
  const { training, evaluation, citation, excerpt } = retrieved();
  assert.equal(referenceEvidence(citation, training), null);
  assert.deepEqual(await roundReferenceEvidence(citation, training, 2, evaluation),
    { before: '# 补偿规则\n🌙夜间重放不得超过 ', quote: '47 分钟', after: '。' });
  assert.equal(await roundReferenceEvidence(citation, training, 1, evaluation), null);
  assert.equal(await roundReferenceEvidence(citation, training, 2, { round: 2, knowledgeSources: null }), null);
  assert.equal(await roundReferenceEvidence(citation, null, 2, evaluation), null);
  // 同一片段多次命中，第一条回执被截短，后续有完整且可核对的回执。
  evaluation.knowledgeSources.unshift({ ...evaluation.knowledgeSources[0], excerpts: [{ ...excerpt, content: excerpt.content.slice(0, -1) }] });
  assert.equal((await roundReferenceEvidence(citation, training, 2, evaluation)).quote, '47 分钟');
});

test('a retrieved citation cannot borrow another version, document, chunk, hash, line range or offset', async () => {
  for (const change of [
    ({ receipt }) => { receipt.id = 'other'; },
    ({ receipt }) => { receipt.version++; },
    ({ receipt }) => { receipt.sha256 = sha256('other'); },
    ({ doc }) => { doc.content += '额外正文'; },
    ({ doc }) => { doc.content = ''; },
    ({ excerpt }) => { excerpt.chunkId = 'd:v2:b2:1'; },
    ({ excerpt }) => { excerpt.startLine = 1; },
    ({ excerpt }) => { excerpt.content = excerpt.content.slice(0, -1); },
    ({ citation }) => { citation.sourceHash = sha256('47 分钟'); },
    ({ citation }) => { citation.sourceVersion = '1@old'; },
    ({ citation }) => { citation.offsetStart--; },
    ({ citation }) => { citation.quote = '48 分钟'; },
    ({ citation }) => { citation.validity = 'REVOKED'; },
  ]) {
    const { training, evaluation, citation, excerpt } = retrieved();
    change({ receipt: evaluation.knowledgeSources[0], doc: training.knowledge[0], citation, excerpt });
    assert.equal(await roundReferenceEvidence(citation, training, 2, evaluation), null, String(change));
  }
});
