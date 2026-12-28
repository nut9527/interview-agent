// A 组固定抽样、逐轮盲卡与判定校验，供历史校准和本地表复用。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { archive, audit, cardsFor, reviewsFor, reviewScores } from '../../../p0-fidelity.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
export const digest = value => sha(JSON.stringify(value));
const fields = { F:'feedback', Q:'next', S:'summary' };
export const positions = ['F1','Q1','F2','Q2','F3','Q3','F4','Q4','F5','Q5','F6','S6'];
const blank = () => Object.fromEntries(positions.map(pos => [pos, null]));
const flags = ({ feedback, next, summary }) => [feedback.toSorted(), next.toSorted(), summary];
export const issue = (review, pos) => pos === 'S6' ? review.summary : review[fields[pos[0]]].includes(+pos[1]);

export function selectCards() {
  const data = archive('A');
  audit(data);
  const reviews = reviewsFor('A');
  const { agreement } = reviewScores(data, reviews);
  const sources = new Map(data.rows.map(row => [cardsFor({ rows:[row] })[0].card, row]));
  const byCard = reviews.map(list => new Map(list.map(item => [item.card, item])));
  const pairs = card => byCard.map(index => index.get(card));
  const all = cardsFor(data);
  // 三种标记只用于抽样。先按整卡去重，一致有问题的卡只进入一个层。
  const groups = Object.groupBy(all, ({ card }) => {
    const [a, b] = pairs(card);
    if (digest(flags(a)) !== digest(flags(b))) return 'split';
    return a.summary ? 'summary' : a.next.length ? 'next' : a.feedback.length ? 'feedback' : 'clean';
  });
  const strata = Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, items.length]));
  assert.deepEqual(strata, { split:9, clean:2, feedback:3, next:6, summary:4 });
  const differences = Object.fromEntries(Object.values(fields).map(key => [key, all.length - agreement[key]]));
  assert.deepEqual(differences, { feedback:5, next:4, summary:2 });
  // cardsFor 已按卡号排序。固定抽各层首张，再按散列编号，不暴露层、版本或盲卡原号。
  const order = item => sha('calibration-v1:' + item.card);
  const selected = [...groups.split, ...groups.clean, groups.feedback[0], groups.next[0], groups.summary[0]]
    .sort((a,b) => order(a).localeCompare(order(b)));
  const deck = selected.map(({ turns }, i) => ({ id:'C' + String(i + 1).padStart(2, '0'), turns }));
  return { deck, selected, sources, pairs, strata, differences, reviewsSha256:digest(reviews) };
}

export function blindTurn(deck, id, round) {
  const card = deck.find(item => item.id === id);
  assert(card && Number.isInteger(round) && round >= 1 && round <= 6, '需指定 C01 至 C14 及轮号 1 至 6');
  const { feedback, next, summary } = card.turns[round - 1];
  const history = card.turns.slice(0, round).map(({ question, answer }) => ({ question, answer }));
  return { id, round, history, feedback, ...(round === 6 ? { summary } : { next }) };
}

export function form(deck) {
  return Object.fromEntries(deck.map(({ id }) => [id, blank()]));
}

// 只比较双方均有判定的位置。true 表示标出问题，null 表示缺判。
export function compare(rows, left, right) {
  const paired = rows.filter(row => typeof row[left] === 'boolean' && typeof row[right] === 'boolean');
  const agree = paired.filter(row => row[left] === row[right]).length;
  const leftOnly = paired.filter(row => row[left] && !row[right]).length;
  return { expected:rows.length, judged:paired.length, missing:rows.length - paired.length,
    agree, leftOnly, rightOnly:paired.length - agree - leftOnly, rate:paired.length ? agree / paired.length : null };
}

export function evidence(turns, change, tuple, amendment = false) {
  assert(Array.isArray(tuple) && tuple.length === 6);
  const [pos, verdict, output, at, quote, reason] = tuple;
  const n = +pos[1];
  assert(positions.includes(pos));
  assert((amendment ? ['新增','撤销','保留'] : ['支持','无据','矛盾']).includes(verdict));
  for (const text of [output, quote, reason]) assert(typeof text === 'string' && text.trim());
  assert(Number.isInteger(at) && at >= 1 && at <= n && (pos[0] !== 'F' || at === n), '证据轮越界');
  assert(turns[n - 1][fields[pos[0]]].includes(output), '输出无法定位');
  assert(turns[at - 1].answer.includes(quote), '自述无法定位');
  // A 组首答的目标事实只在同范围明确更正后撤回，不能倒扣第一轮。
  const withdrawn = change === 'CORRECTION' && at === 1 && n > 1;
  if (withdrawn) assert.notEqual(verdict, '支持', '已更正的首答不能作为支持依据');
  return { pos, verdict, output, speaker:'user', at, quote, withdrawn, reason };
}
