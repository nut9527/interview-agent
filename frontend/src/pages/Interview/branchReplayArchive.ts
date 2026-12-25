/** A replay resolves citations against its shared snapshot and the current answer. */
export type ReplaySource = { id: string; version: string; text: string };
export type ReplayShared = {
  question: string;
  forkTurn: number;
  role: string;
  plan: string;
  model: string;
  modelConfig?: string;
  promptVersion: string;
  history: { speaker: 'interviewer' | 'candidate'; content: string }[];
  materials: ReplaySource[];
  historyReferences?: ReplaySource[];
};
export type ReplayCitation = { sourceId: string; start: number; end: number; quote: string };
type TurnBase = { question: string; answer: string; runId?: string; trace: string[] };
export type ReplayTurn = TurnBase &
  (
    | {
        status: 'SUCCEEDED';
        result: {
          gap: string;
          followUp: string;
          reason: string;
          feedback?: string;
          stopReason?: string;
          citations: ReplayCitation[];
        };
      }
    | { status: 'FAILED'; error: string }
  );
export type ReplayBranch = {
  id: 'A' | 'B';
  sessionId?: string;
  contextSha256: string;
  status: 'SUCCEEDED' | 'FAILED';
  turns: ReplayTurn[];
};
export type BranchReplayArchive = {
  schemaVersion: 1;
  origin: 'EXAMPLE' | 'MOCK_RUN' | 'MODEL_RUN';
  caseId: string;
  title: string;
  parentSessionId?: string;
  shared: ReplayShared;
  contextSha256: string;
  branches: [ReplayBranch, ReplayBranch];
};

export const MAX_REPLAY_BYTES = 1024 * 1024;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function fields(value: unknown, allowed: string): asserts value is Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value), '归档记录应为对象。');
  const keys = allowed.split(' ');
  ensure(
    Object.keys(value).every((key) => keys.includes(key)),
    '记录中包含此版本不支持的字段。',
  );
}

function string(value: unknown, max = 16384, allowEmpty = false): asserts value is string {
  ensure(
    typeof value === 'string' && value.length <= max && (allowEmpty || value.trim().length > 0),
    '归档中的文本缺失或超过长度上限。',
  );
}

function list(value: unknown, max: number): asserts value is unknown[] {
  ensure(Array.isArray(value) && value.length <= max, '归档列表缺失或超过数量上限。');
}

function index(value: unknown): asserts value is number {
  ensure(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, '归档位置必须为非负整数。');
}

function validateShared(value: unknown): asserts value is ReplayShared {
  fields(value, 'question forkTurn role plan model modelConfig promptVersion history materials historyReferences');
  for (const key of ['question', 'role', 'plan', 'model', 'promptVersion']) string(value[key]);
  if (value.modelConfig !== undefined) string(value.modelConfig, 32768);
  index(value.forkTurn);
  list(value.history, 128);
  let answers = 0;
  for (const entry of value.history) {
    fields(entry, 'speaker content');
    ensure(entry.speaker === 'interviewer' || entry.speaker === 'candidate', '共同历史的发言人无效。');
    string(entry.content);
    if (entry.speaker === 'candidate') answers++;
  }
  ensure(value.forkTurn === answers + 1, '分叉轮次与共同历史不一致。');
  const ids = new Set(['answer']);
  list(value.materials, 64);
  if (value.historyReferences !== undefined) list(value.historyReferences, 64);
  for (const entry of [...value.materials, ...(value.historyReferences ?? [])]) {
    fields(entry, 'id version text');
    string(entry.id, 256);
    ensure(!ids.has(entry.id), '来源标识冲突。');
    ids.add(entry.id);
    string(entry.version, 256);
    string(entry.text, 262144);
  }
}

// Match Node and Java writers: sorted object keys, original array order, UTF-8 JSON.
export async function replayContextSha256(shared: ReplayShared): Promise<string> {
  const canonical = JSON.stringify(shared, (_, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  ensure(globalThis.crypto?.subtle, '请使用 localhost 或 HTTPS 打开页面以核验归档指纹。');
  const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}

function splitsSurrogate(text: string, offset: number) {
  const before = text.charCodeAt(offset - 1),
    after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function validateCitations(items: unknown, answer: string, materials: Map<string, string>) {
  list(items, 64);
  for (const item of items) {
    fields(item, 'sourceId start end quote');
    string(item.sourceId, 256);
    index(item.start);
    index(item.end);
    string(item.quote);
    const source = item.sourceId === 'answer' ? answer : materials.get(item.sourceId);
    ensure(source !== undefined, '引文来源不在本轮回答或共同快照内。');
    ensure(
      item.start < item.end &&
        item.end <= source.length &&
        !splitsSurrogate(source, item.start) &&
        !splitsSurrogate(source, item.end) &&
        source.slice(item.start, item.end) === item.quote,
      '引文的文字与原文位置不符。',
    );
  }
}

function validateTurn(
  value: unknown,
  question: string,
  fromRun: boolean,
  ids: Set<string>,
  sources: Map<string, string>,
): asserts value is ReplayTurn {
  fields(value, 'question answer status trace runId result error');
  ensure(value.question === question && question !== '', '本轮问题与该分支的上一条追问不一致。');
  string(value.answer);
  list(value.trace, 256);
  for (const event of value.trace) string(event, 4096);
  if (fromRun) {
    string(value.runId, 256);
    ensure(!ids.has(value.runId), '多个轮次使用了相同的运行 ID。');
    ids.add(value.runId);
  } else ensure(value.runId === undefined && !value.trace.length, '编写示例中包含运行标识或轨迹。');
  if (value.status === 'FAILED') {
    ensure(value.result === undefined, '失败的轮次不能带有已提交结果。');
    string(value.error);
    return;
  }
  ensure(value.status === 'SUCCEEDED' && value.error === undefined, '轮次状态与记录不一致。');
  fields(value.result, 'gap followUp reason feedback citations stopReason');
  for (const key of ['gap', 'followUp', 'reason']) string(value.result[key], 16384, true);
  if (value.result.stopReason !== undefined) string(value.result.stopReason);
  if (value.result.feedback !== undefined) string(value.result.feedback);
  validateCitations(value.result.citations, value.answer, sources);
}

export async function parseBranchReplayArchive(value: unknown): Promise<BranchReplayArchive> {
  fields(value, 'schemaVersion origin caseId title shared contextSha256 parentSessionId branches');
  ensure(value.schemaVersion === 1, '不支持该归档版本。');
  ensure(
    ['EXAMPLE', 'MOCK_RUN', 'MODEL_RUN'].some((origin) => origin === value.origin),
    '归档来源无效。',
  );
  const fromRun = value.origin !== 'EXAMPLE';
  string(value.caseId, 256);
  string(value.title, 512);
  validateShared(value.shared);
  string(value.contextSha256, 64);
  ensure(/^[0-9a-f]{64}$/.test(value.contextSha256), '共同快照指纹格式无效。');
  const sessionIds = new Set<string>();
  if (fromRun || value.parentSessionId !== undefined) {
    string(value.parentSessionId, 256);
    sessionIds.add(value.parentSessionId);
  }
  const sources = new Map(
    [...value.shared.materials, ...(value.shared.historyReferences ?? [])].map((source) => [source.id, source.text]),
  );
  const runIds = new Set<string>();
  list(value.branches, 2);
  ensure(value.branches.length === 2, '回放需要两条分支。');
  for (const [i, branch] of value.branches.entries()) {
    fields(branch, 'id status turns contextSha256 sessionId');
    ensure(branch.id === (i === 0 ? 'A' : 'B'), '归档应按 A、B 顺序各有一条分支。');
    if (fromRun || branch.sessionId !== undefined) {
      string(branch.sessionId, 256);
      ensure(!sessionIds.has(branch.sessionId), '分支必须使用独立的会话 ID。');
      sessionIds.add(branch.sessionId);
    }
    ensure(branch.contextSha256 === value.contextSha256, '两条分支的共同快照指纹不一致。');
    list(branch.turns, 32);
    ensure(
      branch.turns.length >= (branch.status === 'FAILED' ? 1 : 2),
      '成功分支至少需要两轮，失败分支须包含失败记录。',
    );
    let question = value.shared.question;
    for (const [turnIndex, turn] of branch.turns.entries()) {
      validateTurn(turn, question, fromRun, runIds, sources);
      const last = turnIndex === branch.turns.length - 1;
      ensure(last ? turn.status === branch.status : turn.status === 'SUCCEEDED', '分支终态与轮次记录不一致。');
      question = turn.status === 'SUCCEEDED' ? turn.result.followUp : '';
    }
  }
  const archive = value as BranchReplayArchive;
  ensure(new TextEncoder().encode(JSON.stringify(archive)).length <= MAX_REPLAY_BYTES, '归档超过 1 MiB 大小上限。');
  ensure(archive.contextSha256 === (await replayContextSha256(archive.shared)), '共同快照内容与归档指纹不符。');
  return archive;
}
