import type { InterviewSession } from '@/types/api.d';
import { requirementReview } from './requirementFocus';

export function RequirementReview({ session }: { session: InterviewSession }) {
  const review = requirementReview(session);
  if (!review) return null;
  const { job, focus, question, other, possiblyTruncated } = review;
  return (
    <section aria-label="岗位要求核对">
      <h3>首问重点 · 岗位修订 {job.revision}</h3>
      <p>{focus.text}</p>
      <p>{focus.sourceText ? `JD 原文「${focus.sourceText}」` : '手动确认的要求，未关联 JD 原文。'}</p>
      {question ? (
        <details>
          <summary>第 1 轮已提问，查看原题</summary>
          <p>{question}</p>
        </details>
      ) : (
        <p>暂无可核对的首问记录。</p>
      )}
      {other.length > 0 && (
        <details>
          <summary>其余 {other.length} 项未逐项核对</summary>
          <ul>
            {other.map((item) => (
              <li key={item.id}>{item.text}</li>
            ))}
          </ul>
        </details>
      )}
      <p>
        {possiblyTruncated && '简历快照达到长度上限，末尾内容可能被截断。'}
        提问和关键词只用于定位。未提及的经验保留为未知。
      </p>
    </section>
  );
}
