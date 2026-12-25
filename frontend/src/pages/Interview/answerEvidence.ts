import type { InterviewAgentState, InterviewTraining, KnowledgeSnapshot } from '@/types/api.d';

/** 引用须匹配来源、规范化方式和精确偏移；不能搜索同文片段来修复失效引用。 */
type Evidence = {
  sourceId?: string;
  sourceType?: string;
  validity?: string;
  normalizationVersion?: string;
  sourceVersion?: string;
  sourceHash?: string;
  offsetStart?: number;
  offsetEnd?: number;
  quote?: string;
};
function sourceEvidence(evidence: Evidence, sourceId: string, sourceType: string, answer: string | undefined) {
  if (
    answer === undefined ||
    evidence.sourceId !== sourceId ||
    evidence.sourceType !== sourceType ||
    evidence.validity !== 'VALID' ||
    !['RAW_UTF16', 'LF_V1'].includes(evidence.normalizationVersion ?? '')
  )
    return null;
  const text = evidence.normalizationVersion === 'LF_V1' ? answer.replace(/\r\n?/g, '\n') : answer;
  const start = evidence.offsetStart,
    end = evidence.offsetEnd;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start === undefined ||
    end === undefined ||
    start < 0 ||
    end <= start ||
    end > text.length ||
    text.slice(start, end) !== evidence.quote
  )
    return null;
  const boundary = (i: number) =>
    i === 0 ||
    i === text.length ||
    !(
      text.charCodeAt(i - 1) >= 0xd800 &&
      text.charCodeAt(i - 1) <= 0xdbff &&
      text.charCodeAt(i) >= 0xdc00 &&
      text.charCodeAt(i) <= 0xdfff
    );
  return boundary(start) && boundary(end)
    ? { before: text.slice(0, start), quote: text.slice(start, end), after: text.slice(end) }
    : null;
}

export function answerEvidence(evidence: Evidence, sourceId: string, answer: string | undefined) {
  return sourceEvidence(evidence, sourceId, 'ANSWER_SELF_REPORT', answer);
}

/** 参考答案和知识片段还须匹配训练快照版本；缺失、过期或定位不符时返回 null。 */
export function referenceEvidence(evidence: Evidence, training?: InterviewTraining | null) {
  if (evidence.normalizationVersion !== 'RAW_UTF16') return null;
  if (evidence.sourceType === 'QUESTION_REFERENCE') {
    const q = training?.question;
    return q && evidence.sourceVersion === String(q.version)
      ? sourceEvidence(evidence, q.id, 'QUESTION_REFERENCE', q.referenceAnswer)
      : null;
  }
  if (evidence.sourceType !== 'KNOWLEDGE_EXCERPT') return null;
  for (const doc of training?.knowledge ?? [])
    for (const excerpt of doc.excerpts) {
      const id = `knowledge/${doc.id}/${excerpt.chunkId}`;
      if (
        evidence.sourceId === id &&
        evidence.sourceVersion === `${doc.version}@${doc.sha256}` &&
        doc.content.includes(excerpt.content)
      )
        return sourceEvidence(evidence, id, 'KNOWLEDGE_EXCERPT', excerpt.content);
    }
  return null;
}

export type Evaluation = InterviewAgentState['evaluations'][number];

async function matchesHash(text: string, hash: string | undefined) {
  if (!globalThis.crypto?.subtle || !hash) return false;
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('') === hash;
}

function inArchivedLines(text: string, excerpt: KnowledgeSnapshot['excerpts'][number]) {
  const { startLine, endLine, content } = excerpt;
  const lines = text.split('\n');
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length ||
    !content
  )
    return false;
  // 后端行号从 1 开始，片段可能从超长行中间开始，段尾换行也属于原文。
  const region = lines.slice(startLine - 1, endLine).join('\n') + (endLine < lines.length ? '\n' : '');
  const start = region.indexOf(content);
  return (
    start >= 0 &&
    start <= lines[startLine - 1].length &&
    start + content.length >= region.length - lines[endLine - 1].length - (endLine < lines.length ? 1 : 0)
  );
}

/** 仅补本轮检索回执。sourceVersion 绑定全文，sourceHash 绑定片段，两者均按归档原文核验。 */
export async function roundReferenceEvidence(
  evidence: Evidence,
  training: InterviewTraining | null | undefined,
  round: number,
  evaluation: Pick<Evaluation, 'round' | 'knowledgeSources'>,
) {
  if (
    evaluation.round !== round ||
    evidence.sourceType !== 'KNOWLEDGE_EXCERPT' ||
    evidence.normalizationVersion !== 'RAW_UTF16' ||
    evidence.validity !== 'VALID'
  )
    return null;
  for (const receipt of evaluation.knowledgeSources ?? []) {
    const doc = training?.knowledge?.find((d) => d.id === receipt.id);
    if (
      !doc?.content ||
      doc.version !== receipt.version ||
      doc.sha256 !== receipt.sha256 ||
      doc.title !== receipt.title ||
      evidence.sourceVersion !== `${doc.version}@${doc.sha256}`
    )
      continue;
    for (const excerpt of receipt.excerpts) {
      const id = `knowledge/${doc.id}/${excerpt.chunkId}`;
      if (evidence.sourceId !== id || doc.excerpts.some((e) => e.chunkId === excerpt.chunkId)) continue;
      const source = sourceEvidence(evidence, id, 'KNOWLEDGE_EXCERPT', excerpt.content);
      if (
        source &&
        inArchivedLines(doc.content, excerpt) &&
        (await matchesHash(excerpt.content, evidence.sourceHash)) &&
        (await matchesHash(doc.content, doc.sha256))
      )
        return source;
    }
  }
  return null;
}
