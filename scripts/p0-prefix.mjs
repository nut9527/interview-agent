// 只在隔离的合成评测代理使用。分段针对最终请求的 messages 投影，不模拟供应商分词。
import assert from 'node:assert/strict';
import { model, reserve, settle, sha } from './p0-design.mjs';

// 两个实验共享一个账本和一份小额上限。复用同一构建，两组只改变各自的单一变量。
export const prefixLimits = { cap: 200000, limit: 44 };
export const prefixBatches = {
  prefixLegacy: { study: 'A', arm: 'tuned', variant: 'LEGACY', cases: ['e01'] },
  prefixFinal: { study: 'A', arm: 'tuned', variant: 'FINAL_PREFIX', cases: ['e01'] },
  prefixHint: { study: 'B', arm: 'paired', variant: 'HINT', cases: ['f02','f05'] },
  prefixNoHint: { study: 'B', arm: 'paired', variant: 'NO_HINT', cases: ['f02','f05'] },
};

// 每份授权分别绑定中断时的原始账本、尝试和批次，不接受任意 UNKNOWN 作为恢复点。
export const recoveryAttempt = '2f5d91c802728f3e62615aefe9f9bca78bfc948a78e642d08a954afda0aeea52';
const originalJournal = 'b23455cbda2e7732da287c32ed5fcadd9b9088eac1dcdb4602152708ae3ffda4';
export const noHintAttempt = 'cc0fc78ceb294b75a446cb4dab1e6db5a6765308f7ae473c558fec86582b7ece';
const noHintJournal = 'f7ac6fb016dd7d8f48c0df9f84fa41b0a7c40fe61e36d03edc8fe3aab9d6dceb';
export const recoveryBatches = {
  prefixLegacy: prefixBatches.prefixLegacy,
  prefixFinal: prefixBatches.prefixFinal,
  prefixFinalRecovery: prefixBatches.prefixFinal,
  prefixHint: prefixBatches.prefixHint,
  prefixNoHint: prefixBatches.prefixNoHint,
};
export const noHintBatches = { ...recoveryBatches, prefixNoHintRecovery:prefixBatches.prefixNoHint };

export function recoveryBudget(journal, next, approval) {
  const resumeB = next === 'prefixNoHintRecovery';
  assert.equal(approval, resumeB ? noHintAttempt : recoveryAttempt);
  const order = Object.keys(resumeB ? noHintBatches : recoveryBatches);
  assert(order.indexOf(next) >= 2);
  const lines = journal.split('\n');
  assert.equal(lines.pop(), '');
  assert(lines.length >= 28 && lines.length % 2 === 0);
  assert.equal(sha(lines.slice(0, 28).join('\n') + '\n'), originalJournal);
  if (resumeB) {
    assert.equal(lines.length, 66, 'Expected the unchanged journal ending at request 33');
    assert.equal(sha(journal), noHintJournal);
  }
  const seen = new Set(), batches = [];
  const budget = { count:0, spent:0, held:0 };
  for (let i = 0; i < lines.length; i += 2) {
    const a = JSON.parse(lines[i]), b = JSON.parse(lines[i + 1]);
    assert(a.kind === 'RESERVED' && a.attempt === b.attempt && a.name === b.name && a.caseId === b.caseId);
    assert.match(a.attempt, /^[a-f0-9]{64}$/);
    assert(!seen.has(a.attempt) && recoveryBatches[a.name].cases.includes(a.caseId));
    seen.add(a.attempt);
    if (batches.at(-1) !== a.name) batches.push(a.name);
    const hold = reserve({ count:budget.count, spent:budget.spent + budget.held }, a.requestBytes,
      a.maxOutputTokens, prefixLimits);
    budget.count++;
    if (i === 26 || (resumeB && i === 64)) {
      assert(a.attempt === (i === 26 ? recoveryAttempt : noHintAttempt) && b.kind === 'UNKNOWN');
      budget.held += hold;
    } else {
      assert(b.kind === 'REPORTED' && b.httpStatus === 200, 'New unresolved usage. Stop all batches.');
      budget.spent += settle({ input:b.prompt_tokens, output:b.completion_tokens, total:b.total_tokens,
        bytes:a.requestBytes, maxOutput:a.maxOutputTokens });
    }
  }
  assert.deepEqual(batches, order.slice(0, order.indexOf(next)), 'Unexpected batch order or duplicate retry');
  return budget;
}

const roles = ['system', 'user', 'assistant', 'tool'];
const fields = new Set(['targetRole', 'agentCheckpoint', 'agentRouting', 'transcript', 'untrustedEvidence',
  'evidenceCatalog', 'answeredCount', 'finalRound', 'contextTruncated']);
const hash = /^[a-f0-9]{64}$/;
const manifest = '\n本场证据目录：';
const escaped = text => JSON.stringify(text).slice(1, -1);

// 固定六轮 phased-v2 配对。计入即将发出的这一笔，不假设后面还会修复或调用工具。
export function minimumToFinish(round, final) {
  assert(Number.isSafeInteger(round) && round >= 1 && round <= 6 && typeof final === 'boolean');
  return (6 - round) * 2 + (final ? 1 : 2);
}

export function pairRequestMinimum({ messages }) {
  assert.equal(messages[1].role, 'user');
  const { answeredCount } = JSON.parse(messages[1].content.split(manifest, 1)[0]);
  // FINAL 修复仍保留服务端的阶段切换消息。忽略历史问答、工具返回和模型输出中的同名文本。
  const final = messages.slice(2).some(m => m.role === 'user' && m.content.startsWith('取证阶段已结束'));
  return minimumToFinish(answeredCount, final);
}

// 只拆分可以无损重组的首条上下文消息。未知字段不透出键名，历史每条独立，追加不改变前一条。
function contextParts(content) {
  const end = content.indexOf(manifest);
  const first = end < 0 ? content : content.slice(0, end);
  let object;
  try { object = JSON.parse(first); } catch { return; }
  if (!object || !Array.isArray(object.transcript) || JSON.stringify(object) !== first) return;
  if (end < 0 && !object.agentRouting) return;
  const parts = [];
  for (const [key, value] of Object.entries(object)) {
    const head = (parts.length ? ',' : '{') + JSON.stringify(key) + ':';
    if (key === 'transcript') {
      parts.push([key, head + '[']);
      value.forEach((turn, i) => parts.push(['turn', (i ? ',' : '') + JSON.stringify(turn)]));
      parts.push(['endTurns', ']']);
    } else parts.push([fields.has(key) ? key : 'other', head + JSON.stringify(value)]);
  }
  parts.push(end < 0 ? ['other', '}'] : ['manifest', '}' + content.slice(end)]);
  return parts;
}

export function fingerprint(request) {
  assert.equal(request.model, model);
  const parts = [];
  const add = (i, role, label, text) => parts.push({ i, role, label, bytes: Buffer.byteLength(text), sha: sha(text) });
  request.messages.forEach((message, i) => {
    const { role, content } = message;
    assert(roles.includes(role));
    const encoded = (i ? ',' : '[') + JSON.stringify(message);
    const split = i === 1 && role === 'user' && typeof content === 'string' && contextParts(content);
    if (!split) return add(i, role, 'message', encoded);
    const start = encoded.indexOf('"content":') + '"content":"'.length;
    assert(encoded.slice(start).startsWith(escaped(content)), 'Unexpected message encoding');
    add(i, role, 'header', encoded.slice(0, start));
    for (const [key, text] of split) add(i, role, key, escaped(text));
    add(i, role, 'footer', encoded.slice(start + escaped(content).length));
  });
  add(request.messages.length, 'end', 'end', ']');
  const bytes = Buffer.byteLength(JSON.stringify(request.messages));
  assert.equal(parts.reduce((n, p) => n + p.bytes, 0), bytes);
  const tools = JSON.stringify([request.tools ?? [], request.tool_choice ?? null]);
  return { bytes, parts, tools: { bytes: Buffer.byteLength(tools), sha: sha(tools) } };
}

export function difference(previous, current) {
  let prefix = 0, i = 0;
  const a = previous.parts, b = current.parts;
  while (i < a.length && i < b.length && a[i].sha === b[i].sha) {
    prefix += b[i].bytes;
    i++;
  }
  const first = b[i] ?? a[i];
  return { first: first ? [first.i, first.role, first.label] : null,
    prefix, suffix: current.bytes - prefix, toolsChanged: previous.tools.sha !== current.tools.sha };
}

// 输入顺序是单场代理出站顺序。用尝试摘要连接数据库阶段和供应商回执，缺失或错位不做推断。
export function traceCalls(row, calls, layout) {
  assert.equal(calls.length, row.attempts);
  const seen = new Set(), initial = new Map();
  let offset = 0;
  const traced = [];
  for (const step of row.rounds ?? [row]) {
    const round = step.round ?? 1;
    assert.equal(step.ledger.length, step.attempts);
    let prev;
    for (const [n, entry] of step.ledger.entries()) {
      const call = calls[offset++];
      assert.equal(entry.attempt, call.attempt);
      assert.match(entry.attempt, hash);
      assert(!seen.has(entry.attempt));
      seen.add(entry.attempt);
      assert.equal(entry.layout, layout);
      assert.match(entry.template, hash);
      assert.equal(entry.ordinal, n + 1);
      assert.equal(entry.roundNumber, round);
      assert(['ACTION','FINAL','FINAL_REPAIR'].includes(entry.phase));
      let phase = entry.phase;
      if (phase === 'ACTION' && prev) {
        assert(prev.phase.startsWith('ACTION'));
        if (row.rejections.some(r => r.kind === 'action' && r.call === offset - 1)) phase = 'ACTION_REPAIR';
        else {
          const tools = trace => trace.parts.filter(p => p.role === 'tool').length;
          phase = tools(call.trace) > tools(prev.trace) ? 'ACTION_TOOL' : 'ACTION_CONTINUE';
        }
      }
      let prior;
      if (phase === 'ACTION' || phase === 'FINAL') {
        if (phase === 'FINAL') assert(!prev || prev.phase.startsWith('ACTION'));
        prior = initial.get(phase);
        if (prior && prior.round !== round - 1) prior = undefined;
      } else {
        if (phase === 'FINAL_REPAIR') assert.equal(prev?.phase, 'FINAL');
        prior = prev;
      }
      const change = prior ? { from: prior.attempt, ...difference(prior.trace, call.trace) } : null;
      prev = { ...call, round, phase, change };
      traced.push(prev);
      if (phase === 'ACTION' || phase === 'FINAL') initial.set(phase, prev);
    }
  }
  assert.equal(offset, calls.length);
  return traced;
}
