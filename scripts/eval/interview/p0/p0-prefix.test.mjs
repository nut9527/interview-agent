import assert from 'node:assert/strict';
import test from 'node:test';
import { model, reserve, sha } from './p0-design.mjs';
import { difference, fingerprint, noHintAttempt, prefixLimits, recoveryAttempt, recoveryBudget, traceCalls } from './p0-prefix.mjs';
import { archived, report } from '../../../p0-prefix-study.mjs';

const system = { role: 'system', content: '测试规则' };
const answer = { speaker: 'user', content: '隐私\n本场证据目录：{}😀' };
const message = transcript => ({ role: 'user', content: JSON.stringify({ targetRole: '开发',
  '禁止泄露键': [], transcript, agentRouting: {} }) + '\n本场证据目录：{"note":"保密材料"}' });
const trace = (...more) => fingerprint({ model, messages: [system, message([answer]), ...more] });

test('消息和工具只留摘要。完整轮次追加不会改变旧轮所在的段，用户中的伪目录不截断正文', () => {
  const request = { model, messages: [system, message([answer, answer])], tools: [{ name: '私有工具' }] };
  const next = fingerprint(request);
  assert.doesNotMatch(JSON.stringify(next), /隐私|保密材料|私有工具|禁止泄露键|测试规则/);
  assert.equal(next.bytes, Buffer.byteLength(JSON.stringify(request.messages)));
  assert.equal(next.parts.filter(p => p.label === 'turn').length, 2);
  const diff = difference(trace(), next);
  assert.equal(diff.toolsChanged, true);
  assert.deepEqual(diff.first, [1, 'user', 'turn']);
  assert.equal(diff.prefix + diff.suffix, next.bytes);
  assert(diff.prefix > Buffer.byteLength(JSON.stringify(system)));
  assert.deepEqual(difference(next, next), { first: null, prefix: next.bytes, suffix: 0, toolsChanged: false });
  assert.deepEqual(difference(next, trace()).first, [1, 'user', 'endTurns']);
  const malformed = fingerprint({ model, messages: [system, { role: 'user', content: '非JSON\n本场证据目录：{}' }] });
  assert.deepEqual(malformed.parts.map(p => p.label), ['message','message','end']);
});

test('整场布局的 FINAL 没有证据目录，仍能无损定位追加的问答', () => {
  const final = transcript => {
    const content = message(transcript).content.split('\n本场证据目录：')[0];
    const messages = [system, { role:'user', content }, { role:'user', content:'最终控制消息' }];
    const result = fingerprint({ model, messages });
    assert.equal(result.bytes, Buffer.byteLength(JSON.stringify(messages)));
    assert(!result.parts.some(p => p.label === 'manifest'));
    assert.doesNotMatch(JSON.stringify(result), /隐私|禁止泄露键|最终控制消息/);
    return result;
  };
  assert.deepEqual(difference(final([answer]), final([answer,answer])).first, [1,'user','turn']);
});

function sample() {
  const tool = { role: 'tool', content: '内容', tool_call_id: '业务编号' };
  const traces = [trace(), trace(tool), trace(tool, message([])), trace(), trace(message([])), trace(), trace()];
  const calls = traces.map((trace, i) => ({ attempt: sha(String(i)), trace }));
  const rounds = [['ACTION','ACTION','ACTION','FINAL','FINAL_REPAIR'], ['ACTION','FINAL']];
  let n = 0;
  const row = { attempts: calls.length, rejections: [{ kind:'action', call:2 }],
    rounds: rounds.map((list, i) => ({ round: i + 1, attempts: list.length,
      ledger: list.map((phase, j) => ({ phase, roundNumber: i + 1, ordinal: j + 1,
        template: sha('v1'), layout: 'LEGACY', attempt: calls[n++].attempt })) })) };
  return { row, calls };
}

test('首个同阶段跨相邻轮，工具回填和修复与当轮的上一笔比。无证据的续轮不算取证', () => {
  const { row, calls } = sample();
  const list = traceCalls(row, calls, 'LEGACY');
  assert.deepEqual(list.map(c => c.phase),
    ['ACTION','ACTION_TOOL','ACTION_REPAIR','FINAL','FINAL_REPAIR','ACTION','FINAL']);
  assert.deepEqual(list.map(c => c.change?.from ?? null),
    [null, sha('0'), sha('1'), null, sha('3'), sha('0'), sha('3')]);
  assert.doesNotMatch(JSON.stringify(list), /业务编号|内容/);
  row.rejections = [];
  assert.equal(traceCalls(row, calls, 'LEGACY')[2].phase, 'ACTION_CONTINUE');
});

test('账本重复、错位或布局与实际配置不一致均拒绝关联', () => {
  for (const edit of [
    (r, calls) => calls.reverse(),
    r => r.rounds[0].ledger.pop(),
    r => r.rounds[1].ledger[0].roundNumber--,
    r => r.rounds[0].ledger[0].layout = 'FINAL_PREFIX',
    r => r.rounds[0].ledger[0].phase = 'FINAL_REPAIR',
    (r, calls) => r.rounds[1].ledger[1].attempt = calls[6].attempt = calls[0].attempt,
  ]) {
    const { row, calls } = sample();
    edit(row, calls);
    assert.throws(() => traceCalls(row, calls, 'LEGACY'));
  }
});

test('合并小额预算包含发送前预留，不因切换组别或阶段重新计数', () => {
  assert.deepEqual(prefixLimits, { cap:200000, limit:44 });
  assert.equal(reserve({ count:43, spent:195488 }, 1000, 3000, prefixLimits), 4512);
  assert.throws(() => reserve({ count:43, spent:195489 }, 1000, 3000, prefixLimits));
  assert.throws(() => reserve({ count:44, spent:1000 }, 1000, 3000, prefixLimits));
});

// 从归档逐字节重建账本，不依赖机器上的付费记录。
function journalFor(rows) {
  return rows.flatMap(({batch:name, id:caseId, calls}) => calls.flatMap(c => {
    const {attempt} = c;
    return [
      { name, kind:'RESERVED', caseId, attempt, requestSha256:c.request, requestBytes:c.bytes, maxOutputTokens:c.maxOutput },
      c.unknown ? { name, kind:'UNKNOWN', caseId, attempt, reason:c.unknown, transportCode:c.transportCode }
        : { name, kind:'REPORTED', caseId, attempt, httpStatus:200, prompt_tokens:c.input, completion_tokens:c.output,
          total_tokens:c.total, prompt_cache_hit_tokens:c.cached, prompt_cache_miss_tokens:c.uncached },
    ];
  })).map(event => JSON.stringify(event) + '\n').join('');
}

test('原第 14 笔授权仅能使用一次，任何新未知或悬空预占均停止', () => {
  const journal = journalFor(archived().data.rows.slice(0, 2));
  const name = 'prefixFinalRecovery';
  const prior = { count:14, spent:58850, held:15286 };
  assert.deepEqual(recoveryBudget(journal, name, recoveryAttempt), prior);
  assert.throws(() => recoveryBudget(journal, name, sha('other')));
  assert.throws(() => recoveryBudget(journal.replace('11774','11773'), name, recoveryAttempt));
  assert.throws(() => recoveryBudget(journal, 'prefixHint', recoveryAttempt));
  const event = { name, caseId:'e01', attempt:sha('new') };
  const reserved = journal + JSON.stringify({ ...event, kind:'RESERVED', requestBytes:1000, maxOutputTokens:3000 }) + '\n';
  const unknown = reserved + JSON.stringify({ ...event, kind:'UNKNOWN' }) + '\n';
  const confirmed = reserved + JSON.stringify({ ...event, kind:'REPORTED', httpStatus:200,
    prompt_tokens:123, completion_tokens:12, total_tokens:135 }) + '\n';
  for (const log of [reserved,unknown]) assert.throws(() => recoveryBudget(log, 'prefixHint', recoveryAttempt));
  assert.throws(() => recoveryBudget(confirmed, name, recoveryAttempt));
  assert.deepEqual(recoveryBudget(confirmed, 'prefixHint', recoveryAttempt), { ...prior, count:15, spent:58985 });
});

test('B 无提示版只可从完整 33 笔账本启动一次，两笔未知全额保留', () => {
  const journal = journalFor(archived().data.rows.filter(r => r.batch !== 'prefixNoHintRecovery'));
  const name = 'prefixNoHintRecovery';
  const budget = recoveryBudget(journal, name, noHintAttempt);
  assert.deepEqual(budget, { count:33, spent:140009, held:29801 });
  const used = { count:budget.count, spent:budget.spent + budget.held };
  assert.equal(reserve(used, 26678, 3000, prefixLimits), 30190);
  assert.throws(() => reserve(used, 26679, 3000, prefixLimits));
  for (const log of [journal.replace('11003','11002'), journal.slice(0,-1), journal + '{}\n{}\n'])
    assert.throws(() => recoveryBudget(log, name, noHintAttempt));
  assert.throws(() => recoveryBudget(journal, name, recoveryAttempt));
  for (const prior of ['prefixFinalRecovery','prefixHint','prefixNoHint']) {
    assert.throws(() => recoveryBudget(journal, prior, noHintAttempt));
    assert.throws(() => recoveryBudget(journal, prior, recoveryAttempt));
  }
});

test('新题中断不被成功记录覆盖，未确认的预占与用量分开，缺失分母不推算', () => {
  const {data, reviews} = archived();
  const result = report(data, reviews);
  const {prefixLegacy:base, prefixFinal:attempt} = result;
  assert.equal(base.quality.finished, 1);
  assert.equal(base.quality.secondValue, 0);
  assert.equal(base.quality.faithful, 0);
  assert.equal(base.cache.perFaithful.tokens, null);
  assert.equal(base.cache.total.tokens, 58850);
  assert.equal(base.cache.bands['4-6'].uncached, 14947);
  assert.equal(base.cache.byPhase.ACTION_REPAIR.requests, 1);
  assert.equal(attempt.quality.finished, 0);
  assert.equal(attempt.cache.total.usageMissing, 1);
  assert.equal(attempt.cache.total.hitRatePct, null);
  assert.equal(attempt.cache.perFinished.tokens, null);
  const first = data.rows[1].calls[0];
  assert.equal(first.bytes + 512 + first.maxOutput, 15286);
  assert(result.budget.spent + result.budget.held <= prefixLimits.cap);
});

test('漏掉中断、伪造预占结算、调换回执或改写差异段无法通过复算', () => {
  for (const edit of [
    rows => rows.splice(1, 1),
    rows => rows[1].calls[0].total = 0,
    rows => rows[0].calls.reverse(),
    rows => rows[0].calls[2].trace.parts[0].bytes++,
    rows => rows[0].calls.at(-1).change.first[1] = 'tool',
    rows => rows[0].rounds[1].ledger[0].template = sha('another'),
  ]) {
    const {data, reviews} = archived();
    edit(data.rows);
    assert.throws(() => report(data, reviews));
  }
});
