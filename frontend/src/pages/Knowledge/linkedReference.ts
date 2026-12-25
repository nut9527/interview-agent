import { captureAccountScope } from '../../api/accountScope.ts';
import type { KnowledgeImport } from '@/types/knowledge';

export function linkedReferenceId(params: URLSearchParams): string | null {
  const values = params.getAll('reference');
  if (!values.length) return null;
  return values.length === 1 && /^global-[0-9a-f]{64}$/.test(values[0]) ? values[0] : '';
}

export type LinkedPreview = { draft: KnowledgeImport } | { error: string };

export function loadLinkedReference(
  id: string,
  read: (id: string, signal: AbortSignal) => Promise<KnowledgeImport>,
  update: (preview: LinkedPreview) => void,
) {
  const request = new AbortController();
  const scope = captureAccountScope();
  const current = () => scope.isCurrent() && !request.signal.aborted;
  void read(id, request.signal).then(
    (draft) => {
      if (current()) update({ draft });
    },
    (reason: unknown) => {
      if (current()) update({ error: reason instanceof Error ? reason.message : '共享资料加载失败，请重试' });
    },
  );
  return () => request.abort();
}
