import assert from 'node:assert/strict';
import test from 'node:test';
import { model, sha } from './p0-design.mjs';
import { fixLimits, groundedLimits, pairBatches, pairLimits, retryBatches, retryLimits, retryOpening, v3Batches, v3Limits,
  sessionBatch, sessionGate, sessionLimits, sessionStop } from './p0-session-budget.mjs';

function mockRequest(round, final, repair = false) {
  const messages = [{ role:'system', content:'合成题' }, { role:'user',
    content:JSON.stringify({ answeredCount:round, transcript:['合成回答'] }) + (final ? '' : '\n本场证据目录：{}') }];
  if (final) messages.push({ role:'user', content:'取证阶段已结束。生成结果。' });
  if (repair) messages.push({ role:'assistant', content:'取证阶段已结束' }, { role:'user', content:'修复' });
  return Buffer.from(JSON.stringify({ model, thinking:{ type:'disabled' }, max_tokens:3000, messages }));
}
const request = mockRequest(6, true);
const counts = { prompt_tokens:1, completion_tokens:1, total_tokens:2,
  prompt_cache_hit_tokens:0, prompt_cache_miss_tokens:1 };
const reply = usage => ({ status:200, body:Buffer.from(JSON.stringify({ usage })) });

function trial(pair, single) {
  const history = [], log = [];
  const gate = sessionGate({
    pair, single,
    preflight() { history.push('TLS'); },
    append(event) { log.push(event); history.push(event.kind); },
  });
  const run = (id, body = request, result = () => reply(counts)) =>
    gate.exchange(id, body, () => { history.push('POST'); return result(); });
  return { gate, run, history, log };
}

const first = { name:'pairFinal', count:0, spent:0 };
const second = { name:'pairSession', count:12, spent:54763 };
const retryFirst = { name:'pairFinalRetry', ...retryOpening };
const retrySecond = { name:'pairSessionRetry', count:18, spent:23471 + 54763, held:0 };

for (const [name, limits, cap] of [['v3Fix',fixLimits,110000],['v3Grounded',groundedLimits,90000]])
test(name + ' 独立单场最多 16 笔，禁用交接，预占不足或回执未知立即停止', async () => {
  assert.deepEqual(limits, { cap, limit:16, perArm:16 });
  assert.throws(() => trial(first,name));
  const single = () => trial(undefined,name);
  const a = single();
  for (let i = 0; i < 16; i++) await a.run('a' + i);
  await assert.rejects(a.run('over'), /BUDGET/);
  assert.deepEqual(a.gate.budget, { count:16, spent:32, held:0 });
  const b = single();
  for (let i = 0; i < 5; i++) await b.run('b' + i);
  await assert.rejects(b.run('late', mockRequest(1,false)), /ROUND_BUDGET/);
  assert.equal(b.gate.budget.count,5);
  const body = Buffer.concat([request,Buffer.alloc(cap-3512-request.length,' ')]);
  const over = single();
  await assert.rejects(over.run('over',Buffer.concat([body,Buffer.from(' ')])),/BUDGET/);
  assert.deepEqual(over.history,[]);
  const lost = single();
  await assert.rejects(lost.run('lost',body,() => reply({})),/UNKNOWN/);
  await assert.rejects(lost.run('again'));
  assert.deepEqual(lost.gate.budget,{ count:1,spent:0,held:cap });
  assert.deepEqual(lost.history,['TLS','RESERVED','POST','UNKNOWN']);
});

test('V3 独立额度仅从零开始，次场只接本次已结算的完整基线，两侧分别最多 16 笔', async () => {
  assert.deepEqual(v3Limits, { cap:190000, limit:32, perArm:16 });
  assert.deepEqual(v3Batches, { v3Final:pairBatches.pairFinal,
    v3Session:{ ...sessionBatch, variant:'SESSION_PREFIX_V3' } });
  const open = { name:'v3Final', count:0, spent:0, held:0 };
  const next = { ...second, name:'v3Session', held:0 };
  for (const invalid of [{ ...open, ...retryOpening }, { ...open, held:1 }, { ...next, held:1 },
    { ...next, count:11 }, { ...next, count:17 }, { ...next, spent:190001 }])
    assert.throws(() => trial(invalid));
  for (const count of [12,16]) {
    const a = trial(open);
    for (let i = 0; i < count; i++) await a.run('a' + i);
    if (count === 16) await assert.rejects(a.run('over'), /BUDGET/);
    const b = trial({ name:'v3Session', ...a.gate.budget });
    for (let i = 0; i < 16; i++) await b.run('b' + i);
    await assert.rejects(b.run('over'), /BUDGET/);
    assert.deepEqual(b.gate.budget, { count:count + 16, spent:2 * (count + 16), held:0 });
  }
  const size = 190000 - next.spent - 3512;
  const body = Buffer.concat([request, Buffer.alloc(size - request.length, ' ')]);
  const over = trial(next);
  await assert.rejects(over.run('over', Buffer.concat([body, Buffer.from(' ')])), /BUDGET/);
  assert.deepEqual(over.history, []);
  const exact = trial(next);
  await assert.rejects(exact.run('lost', body, () => reply({})), /UNKNOWN/);
  await assert.rejects(exact.run('again'));
  assert.deepEqual(exact.history, ['TLS','RESERVED','POST','UNKNOWN']);
  assert.deepEqual(exact.gate.budget, { count:13, spent:next.spent, held:190000 - next.spent });
});

test('首轮第二次修复将使全场至少需要 14 笔，两场均在第 4 笔预检前停发', async () => {
  for (const pair of [retryFirst,retrySecond]) {
    const { gate,run,history } = trial(pair);
    await run('first', mockRequest(1,false));
    await run('repair', mockRequest(1,false,true));
    await run('final', mockRequest(1,true));
    await assert.rejects(run('over', mockRequest(1,true,true)), /ROUND_BUDGET/);
    await assert.rejects(run('again'));
    assert.equal(history.length, 3 * 4);
    assert.equal(gate.stop.attempt, sha('over'));
    assert.deepEqual(gate.budget, { count:pair.count + 3, spent:pair.spent + 6, held:0 });
  }
});

test('一次修复仍可完成，恰好用满 13 笔。生成修复与取证修复按所在阶段判断', async () => {
  for (const atFinal of [false,true]) {
    const { gate,run } = trial(retryFirst);
    for (let round=1; round<=6; round++) {
      for (const final of [false,true]) {
        await run(round + String(final), mockRequest(round,final));
        if (round === 1 && final === atFinal) await run('repair', mockRequest(round,final,true));
      }
    }
    assert.deepEqual(gate.budget, { count:19, spent:23497, held:0 });
  }
});

test('补跑固定前次失败账本，次臂只接收已结算的 12 或 13 笔基线', () => {
  assert.deepEqual(retryLimits, { cap:180000, limit:32, perArm:13 });
  assert.deepEqual(retryOpening, { count:6, spent:23471, held:0 });
  assert.deepEqual(retryBatches, {
    pairFinalRetry:pairBatches.pairFinal, pairSessionRetry:pairBatches.pairSession,
  });
  assert.deepEqual(trial(retryFirst).gate.budget, retryOpening);
  for (const invalid of [
    { ...retryFirst, count:0, spent:0 }, { ...retryFirst, count:5 }, { ...retryFirst, spent:23470 },
    { ...retryFirst, spent:23472 }, { ...retryFirst, held:1 }, { ...retryFirst, held:undefined },
    { ...retrySecond, count:17 }, { ...retrySecond, count:20 }, { ...retrySecond, held:1 },
    { ...retrySecond, spent:23471 }, { ...retrySecond, spent:180001 },
  ]) assert.throws(() => trial(invalid));
});

test('原 6 笔加两场最多 32 笔，补跑每臂上限 13 笔，未用次数不可转借', async () => {
  for (const count of [12, 13]) {
    const a = trial(retryFirst);
    for (let i = 0; i < count; i++) await a.run('a' + i);
    assert.deepEqual(a.gate.budget, { count:6 + count, spent:23471 + count * 2, held:0 });
    const b = trial({ name:'pairSessionRetry', ...a.gate.budget });
    for (let i = 0; i < 13; i++) await b.run('b' + i);
    await assert.rejects(b.run('over'), /BUDGET/);
    assert.equal(b.history.length, 13 * 4);
    assert.deepEqual(b.gate.budget, { count:6 + count + 13, spent:23471 + (count + 13) * 2, held:0 });
  }
  const a = trial(retryFirst);
  for (let i = 0; i < 13; i++) await a.run('a' + i);
  await assert.rejects(a.run('over'), /BUDGET/);
  assert.equal(a.history.length, 13 * 4);
});

test('两次补跑入口均先扣旧账再检查预占，未知立即停发并保留整笔预占', async () => {
  for (const pair of [retryFirst, retrySecond]) {
    const size = 180000 - pair.spent - 3512;
    const body = Buffer.concat([request, Buffer.alloc(size - request.length, ' ')]);
    const over = trial(pair);
    await assert.rejects(over.run('over', Buffer.concat([body, Buffer.from(' ')])), /BUDGET/);
    await assert.rejects(over.run('small'));
    assert.deepEqual(over.history, []);
    const exact = trial(pair);
    await assert.rejects(exact.run('lost', body, () => reply({})), /UNKNOWN/);
    await assert.rejects(exact.run('again'));
    assert.deepEqual(exact.history, ['TLS','RESERVED','POST','UNKNOWN']);
    assert.deepEqual(exact.gate.budget, { count:pair.count + 1, spent:pair.spent, held:180000 - pair.spent });
  }
});

test('同题配对固定布局和顺序，拒绝错臂、未完成、未决或超限的交接', () => {
  assert.deepEqual(pairLimits, { cap:180000, limit:32, perArm:16 });
  assert.deepEqual(pairBatches, {
    pairFinal:{ ...sessionBatch, variant:'FINAL_PREFIX' }, pairSession:sessionBatch,
  });
  for (const pair of [
    null, { ...first, name:'sessionTrial' }, { ...first, count:1 }, { ...first, spent:1 },
    { ...second, count:0, spent:0 }, { ...second, count:11 }, { ...second, count:17 },
    { ...second, count:12.5 }, { ...second, spent:0 }, { ...second, spent:180001 },
    { ...second, spent:NaN }, { ...second, held:1 },
  ]) assert.throws(() => trial(pair));
});

test('两臂累计最多 32 笔，首臂用不满时次臂仍最多 16 笔', async () => {
  for (const count of [12, 16]) {
    const a = trial(first);
    for (let i = 0; i < count; i++) await a.run('a' + i);
    const b = trial({ name:'pairSession', ...a.gate.budget });
    for (let i = 0; i < 16; i++) await b.run('b' + i);
    await assert.rejects(b.run('over'), /BUDGET/);
    assert.equal(b.history.length, 16 * 4);
    assert.deepEqual(b.gate.budget, { count:count + 16, spent:(count + 16) * 2, held:0 });
  }
  const a = trial(first);
  for (let i = 0; i < 16; i++) await a.run('a' + i);
  await assert.rejects(a.run('over'), /BUDGET/);
  assert.equal(a.history.length, 16 * 4);
});

test('次臂继承首臂实耗，含预占恰好 18 万可发，多一字节即停且不重试', async () => {
  const size = 180000 - second.spent - 3512;
  const body = Buffer.concat([request, Buffer.alloc(size - request.length, ' ')]);
  const exact = trial(second);
  await exact.run('ok', body);
  assert.deepEqual(exact.gate.budget, { count:13, spent:54765, held:0 });
  const over = trial(second);
  await assert.rejects(over.run('over', Buffer.concat([body, Buffer.from(' ')])), /BUDGET/);
  await assert.rejects(over.run('small'));
  assert.deepEqual(over.history, []);
  assert.deepEqual(over.gate.budget, { count:12, spent:54763, held:0 });
});

test('配对预检与异步落盘失败都不出站，次臂未知用量保留累计实耗和本笔预占', async () => {
  for (const fail of ['preflight','append']) {
    let sent = 0;
    const gate = sessionGate({ pair:second, preflight() {}, append() {}, async [fail]() { throw new Error(fail); } });
    await assert.rejects(gate.exchange('a', request, () => sent++));
    await assert.rejects(gate.exchange('b', request, () => sent++));
    assert.equal(sent, 0);
    if (fail === 'preflight') assert.equal(gate.stop.reason, 'TLS_PREFLIGHT');
  }
  const { run, gate, history } = trial(second);
  await assert.rejects(run('lost', request, () => reply({})), /UNKNOWN/);
  await assert.rejects(run('again'));
  assert.deepEqual(history, ['TLS','RESERVED','POST','UNKNOWN']);
  assert.deepEqual(gate.budget, { count:13, spent:54763, held:request.length + 3512 });
});

test('单场 e01 固定布局，预占恰好达到上限允许，多一个字节在认证前拒绝', async () => {
  assert.deepEqual(sessionBatch, { study:'A', arm:'tuned', cases:['e01'], variant:'SESSION_PREFIX' });
  assert.deepEqual(sessionLimits, { cap:50000, limit:14 });
  for (const extra of [0, 1]) {
    const { run, gate, history, log } = trial();
    await run('first');
    assert.deepEqual(history, ['TLS','RESERVED','POST','REPORTED']);
    assert.deepEqual(gate.budget, { count:1, spent:2, held:0 });
    assert.equal(log[0].requestSha256, sha(request));
    assert.doesNotMatch(JSON.stringify(log), /合成回答|first/);
    const body = Buffer.concat([request, Buffer.alloc(50000 - 2 - 512 - 3000 - request.length + extra, ' ')]);
    if (!extra) await run('next', body);
    else {
      await assert.rejects(run('next', body), /BUDGET/);
      assert.equal(gate.stop.requestBytes, body.length);
      await assert.rejects(run('retry'));
      assert.equal(history.length, 4);
    }
  }
});

test('第 15 笔和其他输出上限均不得出站，TLS 失败或预占未落盘不发送', async () => {
  const { run, gate, history } = trial();
  for (let n = 0; n < 14; n++) await run('a' + n);
  await assert.rejects(run('a14'), /BUDGET/);
  assert.equal(history.length, 14 * 4);
  assert.equal(gate.budget.count, 14);
  const invalid = trial();
  await assert.rejects(invalid.run('wrong', Buffer.from(request.toString().replace('3000', '2999'))));
  assert.deepEqual(invalid.history, []);
  for (const fail of ['preflight','append']) {
    const stages = [];
    const blocked = sessionGate({ preflight() {}, append() {}, [fail]() { throw new Error(fail); } });
    await assert.rejects(blocked.exchange('a', request, () => stages.push('POST')));
    await assert.rejects(blocked.exchange('b', request, () => stages.push('POST')));
    assert.deepEqual(stages, []);
    if (fail === 'preflight') assert.equal(blocked.stop.reason, 'TLS_PREFLIGHT');
  }
});

test('传输失败、缺用量或无法结算时保留整笔预占，缺缓存或缓存和不符时保留已知结算，均立即停发', async () => {
  for (const [result, reason] of [
    [() => { throw Object.assign(new Error('私密信息'), { code:'ECONNRESET' }); }, 'UNKNOWN'],
    [() => reply({}), 'UNKNOWN'],
    [() => reply({ ...counts, prompt_tokens:0, total_tokens:1 }), 'UNKNOWN'],
    [() => reply({ ...counts, prompt_cache_hit_tokens:undefined }), 'CACHE_INVALID'],
    [() => reply({ ...counts, prompt_cache_miss_tokens:undefined }), 'CACHE_INVALID'],
    [() => reply({ ...counts, prompt_cache_hit_tokens:1 }), 'CACHE_INVALID'],
  ]) {
    const { gate, run, history, log } = trial();
    await assert.rejects(run('halt', request, result));
    await assert.rejects(run('again'));
    const unknown = reason === 'UNKNOWN';
    assert.deepEqual(history, ['TLS','RESERVED','POST',unknown ? 'UNKNOWN' : 'REPORTED']);
    assert.equal(gate.stop.reason, reason);
    assert.equal(gate.stop.attempt, log[1].attempt);
    assert.doesNotMatch(JSON.stringify(log), /私密信息/);
    assert.deepEqual(gate.budget, { count:1, spent:unknown ? 0 : 2, held:unknown ? request.length + 3512 : 0 });
  }
});

test('中断归档保留已出站的未知尝试，排除 Java 已登记但未发送的尝试，拒绝错位', () => {
  const base = { id:'e01', attempts:3, rounds:[
    { status:'SUCCEEDED', attempts:2, ledger:[{ attempt:'a' }, { attempt:'b' }] },
    { status:'FAILED', attempts:1, ledger:[{ attempt:'c', phase:'ACTION', roundNumber:2 }] },
  ] };
  const calls = base.rounds.flatMap(s => s.ledger);
  for (const reason of ['BUDGET','ROUND_BUDGET','TLS_PREFLIGHT','UNKNOWN','CACHE_INVALID']) {
    const row = structuredClone(base);
    const stop = { reason, caseId:'e01', attempt:'c', requestBytes:16500, maxOutputTokens:3000 };
    const sent = calls.slice(0, ['BUDGET','ROUND_BUDGET','TLS_PREFLIGHT'].includes(reason) ? 2 : 3);
    assert.deepEqual(sessionStop(row, sent, stop), { ...stop, round:2, phase:'ACTION' });
    assert.equal(row.attempts, sent.length);
    assert.equal(row.rounds[1].attempts, sent.length - 2);
    assert.deepEqual(row.rounds.flatMap(s => s.ledger), sent);
    assert.throws(() => sessionStop(structuredClone(base), sent.toReversed(), stop));
  }
});
