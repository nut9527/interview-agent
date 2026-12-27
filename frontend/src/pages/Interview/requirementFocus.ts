import type { InterviewSession } from '../../types/api.d';
import type { TargetJob, TargetRequirement } from '../../types/targetJob';

export type RequirementChoice = { jobId: string; revision: number; requirementId: string };

// 链接只传定位信息。要求文本和原始 JD 均由当前账号按岗位修订读取。
export function requirementHref(
  job: TargetJob,
  requirement: TargetRequirement,
  resumeId?: number,
  resumeRevision?: number,
) {
  const params = new URLSearchParams({
    targetJobId: job.id,
    targetJobRevision: String(job.revision),
    targetRequirementId: requirement.id,
  });
  if (resumeId != null) params.set('resumeId', String(resumeId));
  if (resumeId != null && resumeRevision != null) params.set('resumeRevision', String(resumeRevision));
  return '/interview?' + params;
}

export function linkedRequirement(params: URLSearchParams): RequirementChoice | undefined {
  const requirementId = params.get('targetRequirementId');
  if (!requirementId) return;
  const revision = params.get('targetJobRevision');
  return {
    jobId: params.get('targetJobId') ?? '',
    revision: revision && /^\d+$/.test(revision) ? Number(revision) : -1,
    requirementId,
  };
}

export function focusedRequirement(job: TargetJob | null, choice?: RequirementChoice) {
  if (!job || !choice || job.id !== choice.jobId || job.revision !== choice.revision) return;
  return job.requirements.find((item) => item.id === choice.requirementId);
}

export function requirementReview(session: InterviewSession) {
  const job = session.preparation?.targetJobSnapshot;
  const id = session.preparation?.targetRequirementId;
  if (!job || !id) return;
  const focus = job.requirements.find((item) => item.id === id);
  if (!focus) return;
  const opening = session.turns.find((turn) => turn.speaker === 'interviewer');
  // 只确认服务端固定的首问。其他轮次不按关键词推断覆盖或胜任程度。
  return {
    job,
    focus,
    question: opening?.content.includes(focus.text) ? opening.content : null,
    other: job.requirements.filter((item) => item.id !== id),
    possiblyTruncated: session.resumeSnapshot.length >= 12_000,
  };
}
