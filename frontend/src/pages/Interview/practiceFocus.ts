import type { InterviewAgentState } from '@/types/api.d';

type Evaluation = InterviewAgentState['evaluations'][number];
const rank = { INSUFFICIENT: 0, PARTIAL: 1, STRONG: 2 };

// 每项只看最后一次评估。同等级保留本场提问顺序，不能把已经补足的早期回答排在前面。
export function practicePriorities<T extends { evaluation?: Evaluation }>(rows: T[]) {
  return rows
    .filter((row): row is T & { evaluation: Evaluation } => !!row.evaluation)
    .sort((a, b) => rank[a.evaluation.decision.level] - rank[b.evaluation.decision.level]);
}

export function hasGroundedGap(evaluation: Evaluation, answers: string[]) {
  const { evidence, level, gap } = evaluation.decision;
  return (
    level !== 'STRONG' && !!gap?.trim() && !!evidence?.trim() && !!answers[evaluation.round - 1]?.includes(evidence)
  );
}

// 只检查文本能否回到本轮和是否重复。新措辞不等于语义上解决了旧问题。
export function compareEvidence(original: string, answer: string | undefined, quote: string) {
  if (!quote?.trim()) return 'absent';
  if (!answer?.includes(quote)) return 'unlocated';
  const compact = (text: string) => text.replace(/\s+/gu, '');
  return compact(original).includes(compact(quote)) ? 'repeated' : 'review';
}
