import assert from 'node:assert/strict';
import test from 'node:test';
import { firstArm } from './p0-pair-run.mjs';

function snapshot() {
  const events = [], rounds = [];
  for (let round=1; round<=6; round++) {
    const ledger = [];
    for (const phase of ['ACTION','FINAL']) {
      const attempt = round + phase;
      ledger.push({ attempt,phase });
      const id = { name:'pairFinal', caseId:'e01', attempt };
      events.push({ ...id, kind:'RESERVED', requestBytes:12000, maxOutputTokens:3000 },
        { ...id, kind:'REPORTED', httpStatus:200, prompt_tokens:3000, completion_tokens:400, total_tokens:3400,
          prompt_cache_hit_tokens:2000, prompt_cache_miss_tokens:1000 });
    }
    rounds.push({ round, status:'SUCCEEDED', attempts:2, ledger });
  }
  return { events, row:{ id:'e01', status:'SUCCEEDED', rounds, attempts:12 } };
}
const read = ({ events,row }) => firstArm(events.map(e => JSON.stringify(e)).join('\n') + '\n',row);

test('V3 交接拒绝历史基线、错臂、未知用量或六轮未提交', () => {
  const { events,row } = snapshot();
  const verify = () => firstArm(events.map(e => JSON.stringify(e)).join('\n'), row, 'v3Final');
  assert.throws(verify);
  for (const event of events) event.name = 'v3Final';
  assert.deepEqual(verify(), { count:12, spent:40800, held:0 });
  assert.throws(() => read({ events,row }));
  events[1].name = 'v3Session';
  assert.throws(verify);
  events[1].name = 'v3Final';
  events.at(-1).kind = 'UNKNOWN';
  assert.throws(verify);
  events.at(-1).kind = 'REPORTED';
  row.rounds.at(-1).status = 'FAILED';
  assert.throws(verify);
});

test('两场交接重放逐笔结算，拒绝用量缺失、错位、缓存异常与不完整提交', () => {
  assert.deepEqual(read(snapshot()), { count:12, spent:40800, held:0 });
  for (const alter of [
    s => s.events.pop(),
    s => { s.events[1].kind = 'UNKNOWN'; },
    s => { s.events[5].attempt = s.events[3].attempt; },
    s => { s.events[9].prompt_cache_hit_tokens++; },
    s => { s.events[4].requestBytes = 160000; s.events[16].requestBytes = 160000; },
    s => { s.row.rounds[5].status = 'FAILED'; },
  ]) {
    const s = snapshot();
    alter(s);
    assert.throws(() => read(s));
  }
});

test('重开基线交接保留中断实耗，禁止混用旧场和超出 13 笔', () => {
  const { events,row } = snapshot();
  const replay = () => firstArm(events.map(e => JSON.stringify(e)).join('\n'),row,'pairFinalRetry');
  assert.throws(replay);
  for (const event of events) event.name = 'pairFinalRetry';
  assert.deepEqual(replay(),{ count:18, spent:64271, held:0 });
  for (const attempt of ['extra1','extra2']) {
    row.rounds[5].ledger.push({ attempt });
    row.rounds[5].attempts++;
    row.attempts++;
    events.push(...events.slice(0,2).map(e => ({ ...e,attempt })));
    if (attempt === 'extra1') assert.deepEqual(replay(),{ count:19, spent:67671, held:0 });
    else assert.throws(replay);
  }
});
