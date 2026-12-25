import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Select, Spin } from 'antd';
import { Link } from 'react-router-dom';
import exampleArchive from './branchReplayExample.json';
import paraphraseArchive from './branchReplayParaphrase.json';
import recordedArchive from './branchReplayMock.json';
import recordedParaphraseArchive from './branchReplayParaphraseMock.json';
import {
  MAX_REPLAY_BYTES,
  parseBranchReplayArchive,
  type BranchReplayArchive,
  type ReplayBranch,
  type ReplayShared,
  type ReplayTurn,
} from './branchReplayArchive';
import styles from './BranchReplay.module.css';
import ReplayAnswerDraft from './ReplayAnswerDraft';

const cloudArchives = import.meta.glob<{ origin: string }>(
  ['./branchReplayDeepSeek.json', './branchReplayParaphraseDeepSeek.json', './branchReplayRetestDeepSeek.json'],
  { eager: true, import: 'default' },
);
const cloudCases = [
  { value: 'deepseek', label: 'DeepSeek · 不同回答', data: cloudArchives['./branchReplayDeepSeek.json'] },
  {
    value: 'deepseek-control',
    label: 'DeepSeek · 同义表达',
    data: cloudArchives['./branchReplayParaphraseDeepSeek.json'],
  },
  {
    value: 'deepseek-retest',
    label: 'DeepSeek · 不同回答（修正提示后）',
    data: cloudArchives['./branchReplayRetestDeepSeek.json'],
  },
].filter((item) => item.data?.origin === 'MODEL_RUN');

const cases = [
  { value: 'evidence', label: '运行归档 · 不同回答', data: recordedArchive },
  { value: 'control', label: '运行归档 · 同义表达', data: recordedParaphraseArchive },
  ...cloudCases,
  { value: 'example', label: '编写示例 · 不同回答', data: exampleArchive },
  { value: 'paraphrase', label: '编写示例 · 同义表达', data: paraphraseArchive },
];
type Source = string | File;
type View = 'both' | 'A' | 'B';
type Loaded = { source: Source; archive: BranchReplayArchive } | { source: Source; error: string };

const origins = {
  EXAMPLE: '编写示例',
  MOCK_RUN: '本地 Mock 运行',
  MODEL_RUN: '模型运行',
};

function planDescription(plan: string) {
  try {
    const entries: unknown = JSON.parse(plan);
    if (
      Array.isArray(entries) &&
      entries.length &&
      entries.every((item) => typeof item?.name === 'string' && typeof item.objective === 'string')
    ) {
      return entries.map((item) => `${item.name} · ${item.objective}`).join('\n');
    }
  } catch {
    // Authored examples store the plan as plain text.
  }
  return plan;
}

function SourceDetails({ archive }: { archive: BranchReplayArchive }) {
  const { shared } = archive;
  return (
    <details className={styles.context}>
      <summary>查看共同上下文</summary>
      <dl>
        <dt>目标岗位</dt>
        <dd>{shared.role}</dd>
        <dt>面试计划</dt>
        <dd>{planDescription(shared.plan)}</dd>
        <dt>模型</dt>
        <dd>{shared.model}</dd>
        {shared.modelConfig && (
          <>
            <dt>模型配置</dt>
            <dd>{shared.modelConfig}</dd>
          </>
        )}
        <dt>提示词版本</dt>
        <dd>{shared.promptVersion}</dd>
        <dt>上下文指纹</dt>
        <dd>
          <code>{archive.contextSha256}</code>
        </dd>
        {archive.parentSessionId && (
          <>
            <dt>原会话 ID</dt>
            <dd>
              <code>{archive.parentSessionId}</code>
            </dd>
          </>
        )}
      </dl>
      <h3>此前对话</h3>
      {shared.history.length ? (
        <ol>
          {shared.history.map((item, index) => (
            <li key={index}>
              <strong>{item.speaker === 'candidate' ? '候选人' : '面试官'}</strong>
              <p>{item.content}</p>
            </li>
          ))}
        </ol>
      ) : (
        <p>从首题开始。</p>
      )}
      <h3>材料快照</h3>
      {shared.materials.length ? (
        shared.materials.map((material) => (
          <details className={styles.material} key={material.id}>
            <summary>
              {material.id} · 版本 {material.version}
            </summary>
            <p>{material.text}</p>
          </details>
        ))
      ) : (
        <p>本次未附材料。</p>
      )}
      {!!shared.historyReferences?.length && (
        <>
          <h3>历史观察</h3>
          {shared.historyReferences.map((item) => (
            <details className={styles.material} key={item.id}>
              <summary>
                {item.id} · 版本 {item.version}
              </summary>
              <p>{item.text}</p>
            </details>
          ))}
        </>
      )}
    </details>
  );
}

function Evidence({ turn, shared }: { turn: Extract<ReplayTurn, { status: 'SUCCEEDED' }>; shared: ReplayShared }) {
  const { citations } = turn.result;
  if (!citations.length) return <p className={styles.muted}>本轮未记录引文。</p>;
  return (
    <ul className={styles.citations}>
      {citations.map((citation, index) => {
        const answerSource = citation.sourceId === 'answer';
        const source = answerSource
          ? turn.answer
          : (shared.materials.find((item) => item.id === citation.sourceId)?.text ??
            shared.historyReferences?.find((item) => item.id === citation.sourceId)?.text);
        return (
          <li key={index}>
            <blockquote>{citation.quote}</blockquote>
            <details>
              <summary>{answerSource ? '定位到本轮回答' : '定位到来源 · ' + citation.sourceId}</summary>
              {source !== undefined && (
                <p className={styles.sourceText}>
                  {source.slice(0, citation.start)}
                  <mark>{source.slice(citation.start, citation.end)}</mark>
                  {source.slice(citation.end)}
                </p>
              )}
            </details>
          </li>
        );
      })}
    </ul>
  );
}

function BranchCard({ branch, shared, index }: { branch: ReplayBranch; shared: ReplayShared; index: number }) {
  const turn = branch.turns[index];
  return (
    <article className={styles.branch} data-path={branch.id}>
      <h3>
        <span className={styles.letter}>{branch.id}</span>答法 {branch.id}
      </h3>
      {!turn ? (
        <p className={styles.muted}>该路径归档至第 {shared.forkTurn + branch.turns.length - 1} 轮。</p>
      ) : (
        <>
          {index > 0 && (
            <>
              <h4>本轮提问</h4>
              <p>{turn.question}</p>
            </>
          )}
          <h4>候选人回答</h4>
          <p>{turn.answer}</p>
          {turn.status === 'FAILED' ? (
            <Alert type="warning" showIcon message="本轮运行失败" description={turn.error} />
          ) : (
            <>
              {turn.result.feedback && (
                <>
                  <h4>即时反馈</h4>
                  <p>{turn.result.feedback}</p>
                </>
              )}
              <h4>引用依据</h4>
              <Evidence turn={turn} shared={shared} />
              <h4>证据缺口</h4>
              <p>{turn.result.gap || '本轮未记录缺口。'}</p>
              <div className={styles.follow}>
                <h4>{turn.result.followUp ? '下一问' : '本轮结束'}</h4>
                <p>{turn.result.followUp || '本轮没有后续问题。'}</p>
                {turn.result.reason && (
                  <p className={styles.reason}>
                    <strong>决策依据</strong> {turn.result.reason}
                  </p>
                )}
                {turn.result.stopReason && (
                  <p className={styles.reason}>
                    <strong>停止原因</strong> {turn.result.stopReason}
                  </p>
                )}
              </div>
            </>
          )}
          {(turn.runId || turn.trace.length > 0) && (
            <details className={styles.run}>
              <summary>查看本轮运行记录</summary>
              {branch.sessionId && (
                <p>
                  分支会话 ID <code>{branch.sessionId}</code>
                </p>
              )}
              {turn.runId && (
                <p>
                  运行 ID <code>{turn.runId}</code>
                </p>
              )}
              {turn.trace.length > 0 && (
                <ol>
                  {turn.trace.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ol>
              )}
            </details>
          )}
        </>
      )}
    </article>
  );
}

function Replay({ archive, allowEdit }: { archive: BranchReplayArchive; allowEdit: boolean }) {
  const [index, setIndex] = useState(0);
  const [view, setView] = useState<View>('both');
  const { shared } = archive;
  const count = Math.max(...archive.branches.map((branch) => branch.turns.length));
  const [left, right] = archive.branches.map((branch) => branch.turns[index]);
  const sameFollowUp =
    left?.status === 'SUCCEEDED' &&
    right?.status === 'SUCCEEDED' &&
    left.result.followUp.length > 0 &&
    left.result.followUp === right.result.followUp;
  return (
    <>
      <section className={styles.shared} aria-label="分叉问题与共同上下文">
        <div className={styles.meta}>
          <span>{archive.title}</span>
          <span>
            归档标注 · {origins[archive.origin]}
            {archive.origin === 'MODEL_RUN' && ' · ' + shared.model}
          </span>
        </div>
        <p className={styles.label}>第 {shared.forkTurn} 轮 · 共同问题</p>
        <h2>{shared.question}</h2>
        <SourceDetails archive={archive} />
      </section>
      <section aria-label="回答与追问对照">
        <div className={styles.controls}>
          <div role="group" aria-label="选择轮次" className={styles.rounds}>
            {Array.from({ length: count }, (_, i) => (
              <button type="button" key={i} aria-pressed={index === i} onClick={() => setIndex(i)}>
                第 {shared.forkTurn + i} 轮
              </button>
            ))}
          </div>
          <div role="group" aria-label="选择答法" className={styles.views}>
            {(['both', 'A', 'B'] as const).map((item) => (
              <button type="button" key={item} aria-pressed={view === item} onClick={() => setView(item)}>
                {item === 'both' ? '并排对照' : '答法 ' + item}
              </button>
            ))}
          </div>
        </div>
        {view === 'both' && sameFollowUp && (
          <p className={styles.sharedFollowUp}>两种答法在这一轮收到了相同的下一问。</p>
        )}
        <div className={styles.grid} data-single={view !== 'both'}>
          {archive.branches
            .filter((item) => view === 'both' || item.id === view)
            .map((branch) => (
              <BranchCard key={branch.id} branch={branch} shared={shared} index={index} />
            ))}
        </div>
      </section>
      {allowEdit && <ReplayAnswerDraft archive={archive} />}
    </>
  );
}

export default function BranchReplay() {
  const [source, setSource] = useState<Source>(cases[0].value);
  const [loaded, setLoaded] = useState<Loaded>();
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const previousTitle = document.title;
    document.title = '分支回放 · 职智达';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        let value: unknown;
        if (typeof source === 'string') {
          value = cases.find((item) => item.value === source)?.data;
        } else {
          if (source.size > MAX_REPLAY_BYTES) throw new Error('归档文件超过大小上限（1 MiB）。');
          value = JSON.parse(await source.text());
        }
        const archive = await parseBranchReplayArchive(value);
        if (active) setLoaded({ source, archive });
      } catch (error) {
        const message =
          error instanceof SyntaxError
            ? '文件内容不是有效的 JSON。'
            : error instanceof Error
              ? error.message
              : '请检查归档格式。';
        if (active) setLoaded({ source, error: message });
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [source]);

  const selected = typeof source === 'string' ? source : 'local';
  const options = cases.map(({ value, label }) => ({ value, label }));
  if (typeof source !== 'string') options.push({ value: 'local', label: source.name });
  return (
    <main className={styles.page}>
      <Link className={styles.back} to="/interview">
        <span aria-hidden="true">←</span> 返回模拟面试
      </Link>
      <header className={styles.header}>
        <div>
          <h1>分支回放</h1>
          <p>从同一道面试题出发，比较两种回答得到的引文和后续追问。</p>
        </div>
        <div className={styles.files}>
          <Select
            aria-label="选择回放案例"
            className={styles.select}
            value={selected}
            options={options}
            onChange={(value) => {
              if (value !== 'local') setSource(value);
            }}
          />
          <input
            type="file"
            accept=".json,application/json"
            ref={fileInput}
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) setSource(file);
            }}
          />
          <Button onClick={() => fileInput.current?.click()}>打开本地归档</Button>
        </div>
      </header>
      {loaded?.source !== source ? (
        <div role="status" className={styles.loading}>
          <Spin size="small" /> 正在读取回放…
        </div>
      ) : 'error' in loaded ? (
        <Alert type="error" showIcon message="归档无法载入" description={loaded.error} />
      ) : (
        <Replay
          key={loaded.archive.contextSha256 + loaded.archive.caseId + selected}
          archive={loaded.archive}
          allowEdit={source === 'evidence'}
        />
      )}
    </main>
  );
}
