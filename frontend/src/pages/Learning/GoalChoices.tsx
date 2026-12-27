import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Form, Select, Space, Spin } from 'antd';
import { Link } from 'react-router-dom';
import { captureAccountScope } from '@/api/accountScope';
import { isRequestCanceled } from '@/api/ApiError';
import { learningMemory, type GoalOptions } from '@/api/modules/learningMemory';
import { questionBankService } from '@/api/modules/questionBank';
import type { Goal } from '@/api/modules/learningGoals';
import type { QuestionSummary } from '@/types/questionBank';

function useChoices<T>(load: (signal: AbortSignal) => Promise<T>, enabled = true) {
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const account = captureAccountScope();
    const current = () => !controller.signal.aborted && account.isCurrent();
    setFailed(false);
    setData(undefined);
    void load(controller.signal)
      .then((result) => {
        if (current()) setData(result);
      })
      .catch((error) => {
        if (current() && !isRequestCanceled(error)) setFailed(true);
      });
    return () => controller.abort();
  }, [load, enabled, attempt]);
  return { data, failed, loading: enabled && !data && !failed, retry: () => setAttempt((n) => n + 1) };
}

function ChoicesNavigation({
  title,
  page,
  more,
  onPage,
  failed,
  retry,
  loading,
}: {
  title: string;
  page: number;
  more: boolean;
  onPage: (page: number) => void;
  failed: boolean;
  retry: () => void;
  loading: boolean;
}) {
  if (failed)
    return (
      <Alert
        type="warning"
        message={title + '加载失败，已保留选择。'}
        action={<Button onClick={retry}>重试加载{title}</Button>}
      />
    );
  if (page === 1 && !more) return null;
  return (
    <Space wrap>
      <Button size="small" disabled={page === 1 || loading} onClick={() => onPage(page - 1)}>
        上一页{title}
      </Button>
      <span>第 {page} 页</span>
      <Button size="small" disabled={!more || loading} onClick={() => onPage(page + 1)}>
        下一页{title}
      </Button>
    </Space>
  );
}

// 选中项保留完整标签，翻页后不依赖当前页的 options，也不把上页未选项混进本页。
function resolveChoices<T extends { id: string }>(ids: string[], selected: T[], items: T[]) {
  const indexed = new Map([...selected, ...items].map((item) => [item.id, item]));
  return ids.flatMap((id) => indexed.get(id) ?? []);
}

export function GoalQuestionChoices({
  selected,
  onChange,
}: {
  selected: QuestionSummary[];
  onChange: (questions: QuestionSummary[]) => void;
}) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [keyword, setKeyword] = useState('');
  const competency = selected[0]?.competencyId;
  useEffect(() => {
    if (search.trim() === keyword) return;
    const timer = setTimeout(() => {
      setKeyword(search.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search, keyword]);
  const load = useCallback(
    (signal: AbortSignal) => {
      const params = { page, size: 100, keyword: keyword || undefined };
      return competency
        ? questionBankService.byCompetency(competency, params, signal)
        : questionBankService.page(params, signal);
    },
    [page, keyword, competency],
  );
  const state = useChoices(load);
  const items = (state.data?.items ?? []).filter((q) => !competency || q.competencyId === competency);
  return (
    <Form.Item label="允许练习的题目 · 同一能力" required>
      <Select
        aria-label="允许练习的题目"
        mode="multiple"
        maxCount={3}
        showSearch
        filterOption={false}
        placeholder="按标题或题干搜索，选择首题后只看同能力题目"
        loading={state.loading}
        searchValue={search}
        onSearch={(value) => setSearch(value.slice(0, 100))}
        value={selected.map((q) => q.id)}
        options={items.map((q) => ({ value: q.id, label: q.title }))}
        labelRender={({ value }) => selected.find((q) => q.id === value)?.title}
        notFoundContent={state.loading ? <Spin size="small" /> : '没有匹配的题目'}
        onChange={(ids: string[]) => {
          const next = resolveChoices(ids, selected, items);
          if (next[0]?.competencyId !== competency || search) setPage(1);
          setSearch('');
          setKeyword('');
          onChange(next);
        }}
      />
      <ChoicesNavigation
        title="题目"
        page={page}
        more={page * 100 < (state.data?.total ?? 0)}
        onPage={setPage}
        {...state}
      />
    </Form.Item>
  );
}

type Observation = GoalOptions['items'][number];
export type Selection = { revision: number; items: Observation[] };
export function GoalObservationChoices({
  goal,
  dimensions,
  selected,
  onChange,
  busy,
}: {
  goal: Goal;
  dimensions: Record<string, string>;
  selected?: Selection;
  onChange: (id: string, selection?: Selection) => void;
  busy: boolean;
}) {
  const [active, setActive] = useState(!!selected);
  const [page, setPage] = useState(1);
  const [expired, setExpired] = useState(false);
  const load = useCallback(
    (signal: AbortSignal) => learningMemory.goalOptions(goal.competencyId, page, signal),
    [goal.competencyId, page],
  );
  const state = useChoices(load, active);
  const prefs = state.data?.preferences;
  const disabled = prefs?.personalizationEnabled === false;
  const rows = selected?.items ?? [];
  const items = state.data?.items ?? [];
  const format = (row: Observation) =>
    (dimensions[row.dimension] || row.dimension) +
    ' · 第 ' +
    row.sourceRound +
    ' 轮 · ' +
    (row.observation === 'OBSERVED' ? '待复核观察' : '尚未充分观察') +
    (row.createdAt ? ' · ' + new Date(row.createdAt).toLocaleString('zh-CN') : '');
  useEffect(() => {
    if (selected && prefs && (disabled || prefs.revision !== selected.revision)) {
      onChange(goal.id);
      setExpired(true);
    }
  }, [selected, prefs, disabled, onChange, goal.id]);
  return (
    <Form layout="vertical">
      <Form.Item label="本次规划使用的学习观察 · 可选">
        <Select
          aria-label={`为${goal.title}选择学习观察`}
          mode="multiple"
          maxCount={20}
          showSearch={false}
          disabled={busy || disabled}
          loading={state.loading}
          onOpenChange={(open) => {
            if (!open) return;
            if (!active) setActive(true);
            else if (!state.loading) state.retry();
          }}
          placeholder={disabled ? '在学习观察中开启个性化后可选择来源' : '选择同能力的有效观察，留空则仅按题目规划'}
          notFoundContent={state.loading ? <Spin size="small" /> : '本页没有可用观察'}
          value={rows.map((row) => row.id)}
          options={items.map((row) => ({ value: row.id, label: format(row) }))}
          labelRender={({ value }) => {
            const row = rows.find((o) => o.id === value);
            return row && format(row);
          }}
          onChange={(ids: string[]) => {
            const revision = prefs?.revision ?? selected?.revision;
            if (revision === undefined) return;
            setExpired(false);
            onChange(goal.id, ids.length ? { revision, items: resolveChoices(ids, rows, items) } : undefined);
          }}
        />
        <ChoicesNavigation title="观察" page={page} more={!!state.data?.hasMore} onPage={setPage} {...state} />
        {expired && <p role="status">学习观察或使用许可已更新，旧选择已清除，请重新核对。</p>}
        {rows.map((row) => (
          <div key={row.id}>
            <Link
              to={'/interview?sessionId=' + encodeURIComponent(row.sourceSessionId)}
              target="_blank"
              rel="noopener noreferrer"
            >
              查看来源会话 · {format(row)}
            </Link>
          </div>
        ))}
      </Form.Item>
    </Form>
  );
}
