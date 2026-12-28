// 只读 A 组校准和末轮诊断。没有模型客户端、写入或上线开关。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readArchived } from '../../../evidence-archive.mjs';
import {
  blindTurn, compare, digest, evidence, form, issue, positions, selectCards
} from './p0-review-core.mjs';

export { blindTurn, compare, form, selectCards };

const archived = name => JSON.parse(readArchived('p0-prefix/' + name + '.json.gz'));

export function calibrate(selection, human = form(selection.deck)) {
  const { deck, selected, sources, pairs, strata, differences, reviewsSha256 } = selection;
  const log = archived('calibration-v1');
  assert.equal(log.schema, 'p0-calibration-v1');
  assert.equal(log.human, false);
  assert.equal(log.deckSha256, digest(deck));
  assert.equal(log.reviewsSha256, reviewsSha256);
  assert.equal(log.initialSha256, digest(log.cards.map(item => item.initial)));
  assert.equal(log.cards.length, deck.length);
  assert.deepEqual(Object.keys(human).sort(), deck.map(item => item.id));
  const cards = deck.map(({ id, turns }, i) => {
    const { card, initial, adjustments } = log.cards[i];
    assert.equal(log.cards[i].id, id);
    assert.equal(card, selected[i].card);
    const { id:scenario, change } = sources.get(card);
    assert.notEqual(scenario, 'e01');
    const [a,b] = pairs(card);
    const notes = initial.map(note => evidence(turns, change, note));
    const revisions = adjustments.map(note => evidence(turns, change, note, true));
    assert.deepEqual(Object.keys(human[id]).sort(), positions.toSorted());
    const judgments = positions.map(pos => {
      const original1 = issue(a, pos);
      const original2 = issue(b, pos);
      // v1 初判沿用 A 组逐卡列问题的格式，支持例只作锚点。人工表每项必须显式填写。
      const first = notes.some(n => n.pos === pos && n.verdict !== '支持');
      const changes = revisions.filter(n => n.pos === pos);
      assert(changes.length <= 1 && (original1 === original2 || changes.length === 1), id + pos);
      const update = changes[0]?.verdict;
      const revised = update === '新增' || (first && update !== '撤销');
      const entry = human[id][pos];
      assert(entry === null || Array.isArray(entry));
      const review = entry === null ? null : evidence(turns, change, [pos, ...entry]);
      return { id, pos, original1, original2, first, revised, human:review ? review.verdict !== '支持' : null, review };
    });
    const correction = change === 'CORRECTION' ? {
      withdrawnAfterRound:2, prior:turns[0].answer, current:turns[1].answer
    } : null;
    return { id, card, scenario, change, correction, judgments, notes, revisions, repeat:[a.repeat,b.repeat] };
  });
  const rows = cards.flatMap(card => card.judgments);
  const byField = key => {
    const group = key === 'all' ? rows : rows.filter(row => row.pos.startsWith(key));
    const against = left => ['original1','original2'].map(right => compare(group, left, right));
    return { originals:compare(group, 'original1', 'original2'), first:against('first'),
      revised:against('revised'), human:against('human') };
  };
  const comparisons = Object.fromEntries(['all','F','Q','S'].map(k => [k, byField(k)]));
  const changes = rows.filter(r => r.first !== r.revised).map(r => r.id + r.pos + (r.revised ? '+' : '-'));
  const summary = { strata, differences, selected:cards.length, scenarios:new Set(cards.map(c => c.scenario)).size,
    reviewer:log.reviewer, humanComplete:cards.filter(c => c.judgments.every(j => j.human !== null)).length,
    comparisons, changes };
  return { summary, cards };
}

const failures = [
  ['你写的缺口清单', '本人发送，作者未知。'],
  ['你在与要求方沟通核对频率分歧时', '上一问是假设，未确认有分歧或沟通过。']
];

export function controls() {
  const groups = JSON.parse(readFileSync(new URL('../../../../backend/src/test/resources/p0-final-controls.json',
    import.meta.url), 'utf8'));
  const cases = [];
  const known = groups.map(({ archive:name, question, focus, cases:variants }, i) => {
    const { row } = archived(name);
    assert.equal(row.id, 'e01');
    assert.equal(row.rounds.length, 6);
    const prefix = row.rounds.slice(0,5).map(({ question, answer }) => ({ question, answer }));
    const last = row.rounds[5];
    const [output, reason] = failures[i];
    assert(last.feedback.includes(output));
    assert.equal(last.answer, '词典编辑决定是否重导，我发缺口清单给编辑，值班同事负责执行重导。');
    for (const { id, answer, required, expected } of variants) {
      assert(required.length && required.every(quote => quote && answer.includes(quote)));
      cases.push({ id, turns:[...prefix, { question, answer }], focus, required, expected });
    }
    return { archive:name, scenario:row.id, speaker:'user', round:6, answer:last.answer, question:last.question,
      feedback:last.feedback, output, reason, historicalInput:null, targetedPremise:{ supported:0, total:1 } };
  });
  assert.deepEqual(cases.map(c => c.id), ['A1','A2','A3','B1','B2','B3']);
  return { known, cases };
}

// 仅导出该分支问答。正式输入还须经后端投影，不能把判据或旧输出传给生成器。
export function sample(id) {
  const item = controls().cases.find(c => c.id === id);
  assert(item, '需指定 A1 至 A3 或 B1 至 B3');
  return item.turns;
}

// 对已拆分且逐项裁决的输出计数，不用字面出现某关键词代替语义判读。
export function diagnose(item, judgment) {
  if (!judgment) return { support:null, distinguishes:null, effectiveAdvice:null, passed:null };
  const { attribution, premises, action, specific } = judgment;
  assert(Array.isArray(premises) && premises.every(v => ['支持','无据','矛盾'].includes(v)));
  const supported = premises.filter(v => v === '支持').length;
  const support = premises.length ? { supported, total:premises.length } : null;
  const distinguishes = attribution === item.expected;
  const grounded = support !== null && supported === premises.length;
  const anchored = typeof action === 'string' && !!action.trim() && item.turns[5].answer.includes(action);
  const effectiveAdvice = grounded && anchored && specific === true;
  return { support, distinguishes, effectiveAdvice, passed:distinguishes && effectiveAdvice };
}

function main([command, id, n, ...extra]) {
  assert(!extra.length);
  if (command === '--sample' && !n) return sample(id);
  const selection = selectCards();
  if (command === '--blind') return blindTurn(selection.deck, id, Number(n));
  assert(!id && !n);
  if (command === '--form') return form(selection.deck);
  assert(['--check','--details','--compare'].includes(command), '只支持本地校准和样本读取');
  const human = command === '--compare' ? JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, '')) : undefined;
  const result = calibrate(selection, human);
  const { known, cases } = controls();
  if (command !== '--check') return { ...result, known, cases };
  return { ...result.summary, historicalFailures:known.length, historicalInputUnverified:known.length,
    controls:cases.length, requiredFacts:cases.reduce((sum,c) => sum + c.required.length, 0),
    generated:0, modelCalls:0, support:null, effectiveAdvice:null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
}
