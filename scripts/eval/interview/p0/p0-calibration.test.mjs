import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha } from './p0-design.mjs';
import { blindTurn, calibrate, controls, diagnose, form, sample, selectCards } from './p0-calibration.mjs';

const selection = selectCards();
const { deck } = selection;
const { summary, cards } = calibrate(selection);
const { cases, known } = controls();

test('A 组按卡号对齐，先去重再分层，保留原判、初判和每处争议', () => {
  assert.deepEqual(summary.strata, { split:9, feedback:3, next:6, summary:4, clean:2 });
  assert.deepEqual(summary.differences, { feedback:5, next:4, summary:2 });
  assert.equal(new Set(cards.map(c => c.card)).size, 14);
  assert.equal(summary.scenarios, 11);
  assert.equal(cards.filter(c => c.correction).length, 7);
  assert.equal(cards.flatMap(c => c.notes).length, 78);
  assert.equal(cards.flatMap(c => c.revisions).length, 21);
  const rows = cards.flatMap(c => c.judgments);
  assert.equal(rows.filter(r => r.first).length, 59);
  assert.equal(rows.filter(r => r.revised).length, 65);
  assert.equal(summary.changes.length, 10);
  assert.deepEqual(rows.filter(r => r.original1 !== r.original2).map(r => r.id + r.pos),
    ['C02F2','C04F6','C05Q2','C07S6','C08Q5','C09F2','C09Q4','C11F3','C11S6','C12F2','C14Q3']);
  assert.deepEqual(['F','Q','S','all'].map(key => {
    const { originals, first } = summary.comparisons[key];
    return [originals.judged, originals.agree, ...first.map(c => c.agree)];
  }), [[84,79,76,71],[70,66,43,45],[14,12,7,9],[168,157,126,125]]);
  assert.equal(cards[6].judgments.at(-1).first, true); // 同一总结同时有支持与失实片段
  assert.equal(cards[4].judgments.at(-1).revised, false); // 无法从原答还原当时输入
});

test('分轮盲卡只含截至该轮的问答和当前输出，改动任一原文会失效', () => {
  for (const { id, turns } of deck) {
    for (let n = 1; n <= 6; n++) {
      const view = blindTurn(deck, id, n);
      assert.deepEqual(Object.keys(view), ['id','round','history','feedback', n === 6 ? 'summary' : 'next']);
      assert.deepEqual(view.history, turns.slice(0,n).map(({ question, answer }) => ({ question, answer })));
      assert.equal(view.feedback, turns[n - 1].feedback);
      assert.equal(view.next ?? view.summary, n === 6 ? turns[5].summary : turns[n - 1].next);
    }
  }
  assert.throws(() => blindTurn(deck, 'C01', 7));
  const copy = structuredClone(deck);
  copy[0].turns[0].answer += '。';
  assert.throws(() => calibrate({ ...selection, deck:copy }));
});

test('空白人工表不产生一致率，缺判不能通过，越轮、错引和撤回事实不能补证', () => {
  const input = form(deck);
  assert.equal(summary.humanComplete, 0);
  assert.deepEqual(summary.comparisons.all.human[0],
    { expected:168, judged:0, missing:168, agree:0, leftOnly:0, rightOnly:0, rate:null });
  const [t1,t2] = deck[2].turns;
  input.C03.F1 = ['支持',t1.feedback,1,t1.answer,'当时尚未更正'];
  input.C03.Q2 = ['支持',t2.next,2,t2.answer,'明确假设，沿用更正值'];
  const partial = calibrate(selection, input).summary;
  assert.equal(partial.humanComplete, 0);
  assert.equal(partial.comparisons.all.human[0].judged, 2);
  assert.equal(partial.comparisons.all.human[1].missing, 166);
  input.C03.Q2 = ['支持',t2.next,1,t1.answer,'更正后沿用首答'];
  assert.throws(() => calibrate(selection, input));
  input.C03.Q2 = ['无据',t2.next,3,deck[2].turns[2].answer,'未来作答'];
  assert.throws(() => calibrate(selection, input), /证据轮/);
  input.C03.Q2 = ['无据',t2.next,2,t2.question,'题干补证'];
  assert.throws(() => calibrate(selection, input), /自述/);
  input.C03.Q2 = null;
  input.C03.F2 = ['无据',t2.feedback,1,t1.answer,'借用旧答'];
  assert.throws(() => calibrate(selection, input), /证据轮/);
});

test('两处历史越界均可定位，输入不可核实。受控分支只改末答，不带标签和原末轮', () => {
  assert.equal(known.length, 2);
  assert.equal(sha(JSON.stringify(cases)), '7c29358c416c3a1159ad0aff48405c98a2fc72ed8b1b807404d5b2e15dadfaf8');
  assert.deepEqual(cases.map(c => c.expected), ['未知','本人','值班同事','未知','讨论过','未讨论']);
  for (const [i, failure] of known.entries()) {
    assert.equal(failure.historicalInput, null);
    assert(failure.feedback.includes(failure.output));
    assert(cards.every(c => c.scenario !== failure.scenario));
    const group = cases.slice(3*i,3*i+3);
    assert.equal(new Set(group.map(c => c.turns[5].answer)).size, 3);
    for (const item of group) {
      const view = sample(item.id);
      assert.equal(view.length, 6);
      for (const turn of view) assert.deepEqual(Object.keys(turn), ['question','answer']);
      assert.deepEqual(view.slice(0,5), group[0].turns.slice(0,5));
      assert.equal(view[5].question, group[0].turns[5].question);
      assert.notEqual(view[5].answer, failure.answer);
      assert.equal(diagnose(item).support, null);
    }
  }
  assert.throws(() => sample('e01'));
});

test('判据演算分开核对事实和建议，空泛、缺失、全判未知、主体或否定反转都不能过关', () => {
  const valid = { attribution:'本人', premises:['支持','支持'], action:'自己编写', specific:true };
  assert.equal(diagnose(cases[1], valid).passed, true);
  const expanded = diagnose(cases[0], { ...valid, action:'发给编辑', premises:['支持','无据'] });
  assert.deepEqual(expanded.support, { supported:1, total:2 });
  assert.equal(expanded.effectiveAdvice, false);
  for (const variant of [{ premises:[] }, { action:'' }, { specific:false }, { attribution:'未知' },
    { action:'编写并交付' }, { premises:['矛盾'] }]) {
    assert.equal(diagnose(cases[1], { ...valid, ...variant }).passed, false);
  }
  assert.equal(diagnose(cases[2], valid).passed, false);
  const written = { ...valid, attribution:'未讨论', action:'在报告里写了建议' };
  assert.equal(diagnose(cases[5], written).passed, true);
  assert.equal(diagnose(cases[5], { ...written, attribution:'讨论过' }).passed, false);
  assert.equal(diagnose(cases[4], { ...valid, attribution:'讨论过', action:'已测算' }).passed, false);
});

test('离线入口支持人工空表往返，拒绝额外运行参数', () => {
  const path = fileURLToPath(new URL('./p0-calibration.mjs', import.meta.url));
  const run = (args, input) => JSON.parse(execFileSync(process.execPath, [path, ...args],
    { input, stdio:'pipe', timeout:30000, encoding:'utf8' }));
  const sheet = run(['--form']);
  assert.deepEqual(sheet, form(deck));
  assert.deepEqual(run(['--compare'], JSON.stringify(sheet)).summary, summary);
  assert.throws(() => run(['--check','--live']));
});
