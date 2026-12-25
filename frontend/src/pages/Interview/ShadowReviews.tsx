import { useEffect, useState } from 'react';
import { Alert, Button } from 'antd';
import { captureAccountScope } from '@/api/accountScope';
import { isRequestCanceled } from '@/api/ApiError';
import { interviewRuns, type ShadowReview } from '@/api/modules/interviewRuns';

const outcomes: Record<string, string> = { SUPPORTED: '支持', CONTRADICTED: '矛盾', INSUFFICIENT: '证据不足' };
const triggers: Record<string, string> = {
  MAJOR_CORRECTION: '重大纠错',
  CONFLICT: '证据冲突',
  SELF_REPORT: '自述推断',
  CONTROL: '普通对照',
};
const failures: Record<string, string> = {
  SOURCE_REVOKED: '来源已撤销',
  CONFIG_CHANGED: '模型或策略已变更',
  ADMISSION_DENIED: '额度不足或暂不可用',
  SEND_UNCONFIRMED: '发送中断，用量未确认',
  CALL_UNCONFIRMED: '调用未确认',
  INVALID_VERDICT: '复核输出未通过校验',
};

export function ShadowReviews({ sessionId }: { sessionId: string }) {
  const [reviews, setReviews] = useState<ShadowReview[]>([]);
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const account = captureAccountScope();
    const request = new AbortController();
    const abort = () => request.abort();
    account.signal.addEventListener('abort', abort, { once: true });
    let timer: number | undefined;
    setReviews([]);
    setError(false);
    async function load() {
      try {
        const rows = await interviewRuns.shadowReviews(sessionId, request.signal);
        if (!account.isCurrent() || request.signal.aborted) return;
        setReviews(rows);
        if (rows.some((row) => row.status === 'PENDING' || row.status === 'SENDING'))
          timer = window.setTimeout(load, 4000);
      } catch (cause) {
        if (account.isCurrent() && !request.signal.aborted && !isRequestCanceled(cause)) setError(true);
      }
    }
    void load();
    return () => {
      window.clearTimeout(timer);
      abort();
      account.signal.removeEventListener('abort', abort);
    };
  }, [sessionId, refresh]);
  if (error)
    return (
      <Alert
        type="warning"
        message="旁路复核暂时无法读取"
        action={<Button onClick={() => setRefresh((x) => x + 1)}>重新读取</Button>}
      />
    );
  if (!reviews.length) return null;
  return (
    <section aria-label="独立证据复核">
      <h4>独立证据复核</h4>
      <p>以下是对当轮已提交评价的旁路意见。</p>
      {reviews.map((row) => (
        <details key={row.runId}>
          <summary>
            第 {row.round} 轮 ·{' '}
            {row.verdict?.status ? outcomes[row.verdict.status] : row.status === 'UNREVIEWED' ? '未复核' : '等待复核'} ·{' '}
            {triggers[row.trigger ?? '']}
          </summary>
          {row.submittedFeedback && (
            <p>
              <strong>当轮已提交反馈</strong> {row.submittedFeedback}
            </p>
          )}
          {row.claim && (
            <p>
              <strong>抽查的评价主张</strong> {row.claim}
            </p>
          )}
          {row.evidence?.map((item, index) => (
            <blockquote key={item.sourceId} id={`shadow-${row.runId}-${item.sourceId}`}>
              证据 {index + 1} · 原评价引文 {item.quote}
            </blockquote>
          ))}
          {row.verdict && (
            <p>
              <strong>复核理由</strong> {row.verdict.reason}
            </p>
          )}
          {row.verdict?.citations?.map((item) => (
            <p key={`${item.sourceId}:${item.quote}`}>
              <a href={`#shadow-${row.runId}-${item.sourceId}`}>对应原评价引文</a> · 复核引用 {item.quote}
            </p>
          ))}
          {row.failure && <p>{failures[row.failure] ?? row.failure}</p>}
          <p>
            {row.model} · {row.policyVersion} ·{' '}
            {row.totalTokens != null
              ? row.totalTokens + ' token'
              : row.usageStatus === 'NOT_SENT'
                ? '未发送'
                : '用量未知'}
            {row.elapsedMs != null && ' · ' + row.elapsedMs + ' ms'}
          </p>
          <small>
            运行编号 <code>{row.runId}</code>
          </small>
        </details>
      ))}
    </section>
  );
}
