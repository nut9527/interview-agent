import assert from 'node:assert/strict';
import { readArchived } from '../../../evidence-archive.mjs';
import { blindTurn, compare, digest, evidence, form, issue, positions } from './p0-review-core.mjs';

const schema = 'p0-round-review-v1';
const key = (id, pos) => id + pos;
const field = pos => ({ F:'feedback', Q:'next', S:'summary' })[pos[0]];
const next = card => positions.find(p => card[p] === null);
const done = card => positions.filter(p => card[p] !== null).length;
const sameKeys = (object, keys) => assert.deepEqual(Object.keys(object).sort(), keys.toSorted());

export function emptyReview({ deck, reviewsSha256 }) {
  return { schema, reviewer:'human', human:true, deckSha256:digest(deck), reviewsSha256,
    revision:0, locked:false, cursor:['C01','F1'], sheet:form(deck), drafts:{} };
}

function verifyEntry(selection, id, pos, entry, draft) {
  const i = selection.deck.findIndex(c => c.id === id);
  assert(i >= 0 && positions.includes(pos) && Array.isArray(entry) && entry.length === 5, '评审项无效');
  const [verdict, output, at, quote, reason] = entry;
  assert(['支持','无据','矛盾', ...(draft ? [''] : [])].includes(verdict), '请选择判定');
  assert([output,quote,reason].every(s => typeof s === 'string' && s.length <= 2000), '文本限 2000 字符');
  assert(Number.isInteger(at) && at > 0 && at <= +pos[1] && (pos[0] !== 'F' || at === +pos[1]), '证据轮越界');
  if (draft) return;
  assert([output,quote,reason].every(s => s.trim()), '请填写输出片段、原答引文和判定理由');
  const source = selection.sources.get(selection.selected[i].card);
  return evidence(selection.deck[i].turns, source.change, [pos, ...entry]);
}

function accessible(state, id, pos) {
  const card = state.sheet[id];
  assert(Object.hasOwn(state.sheet, id) && positions.includes(pos) &&
    +pos[1] <= +(next(card) ?? 'S6')[1], '请先评完前面的轮次');
}

// 每次恢复都校验题面与双评指纹。草稿永远不进入计数。
export function validate(selection, state) {
  const base = emptyReview(selection);
  for (const name of ['schema','reviewsSha256','deckSha256']) assert.equal(state[name], base[name], '评审版本不匹配');
  assert.equal(typeof state.locked, 'boolean');
  assert(Number.isSafeInteger(state.revision) && state.revision >= 0);
  assert(Array.isArray(state.cursor) && state.cursor.length === 2);
  sameKeys(state.sheet, Object.keys(base.sheet));
  for (const [id, card] of Object.entries(state.sheet)) {
    sameKeys(card, positions);
    for (const pos of positions) {
      if (card[pos] !== null) {
        accessible(state, id, pos);
        verifyEntry(selection, id, pos, card[pos], false);
      }
    }
    if (state.locked) assert.equal(done(card), 12, '尚有缺判');
  }
  for (const [item, entry] of Object.entries(state.drafts)) {
    const id = item.slice(0,3), pos = item.slice(3);
    accessible(state, id, pos);
    assert(!state.locked && state.sheet[id][pos] === null);
    verifyEntry(selection, id, pos, entry, true);
  }
  accessible(state, ...state.cursor);
  return state;
}

// 冻结记录只保存片段坐标和理由。文字从经指纹校验的同一份盲卡还原。
export function codexReview(selection) {
  const archive = JSON.parse(readArchived('p0-prefix/round-review-v1.json.gz'));
  assert(archive.reviewer === 'Codex' && archive.human === false && archive.priorExposure === true);
  const { cards, ...metadata } = archive;
  const state = { ...emptyReview(selection), ...metadata, locked:true };
  sameKeys(cards, Object.keys(state.sheet));
  for (const { id, turns } of selection.deck) {
    assert.equal(cards[id].length, positions.length);
    for (const [i, [pos, verdict, start, length, at, reason]] of cards[id].entries()) {
      assert.equal(pos, positions[i]);
      const text = turns[+pos[1] - 1][field(pos)];
      assert(Number.isInteger(start) && start >= 0 && Number.isInteger(length) && start + length <= text.length);
      state.sheet[id][pos] = [verdict, text.slice(start,start + length), at, turns[at - 1].answer, reason];
    }
  }
  return validate(selection, state);
}

export function progress(state) {
  const counts = Object.fromEntries(Object.entries(state.sheet).map(([id, card]) => [id, done(card)]));
  const judged = Object.values(counts).reduce((a,b) => a + b, 0);
  const expected = Object.keys(counts).length * positions.length;
  return { counts, expected, judged, missing:expected - judged, complete:Object.values(counts).filter(n => n === 12).length };
}

export function view(selection, state, id = state.cursor[0], pos) {
  assert(Object.hasOwn(state.sheet, id));
  pos ??= next(state.sheet[id]) ?? 'S6';
  accessible(state, id, pos);
  const n = +pos[1];
  const turn = blindTurn(selection.deck, id, n);
  const card = state.sheet[id];
  const current = card[pos];
  const draft = state.drafts[key(id,pos)];
  const status = positions.map(p => card[p] !== null ? 'done' : state.drafts[key(id,p)] ? 'draft' : 'empty');
  const entry = current ?? draft ?? ['', turn[field(pos)], n, turn.history.at(-1).answer, ''];
  return { id, pos, turn, status, entry, revision:state.revision, locked:state.locked, reviewer:state.reviewer,
    available:+(next(card) ?? 'S6')[1], ...progress(state) };
}

export function change(selection, state, request) {
  assert(!state.locked, '已锁定，不能覆盖评审');
  assert.equal(state.revision, request.revision, '进度已变化，请刷新后重试');
  const { id, pos, action, entry } = request;
  accessible(state, id, pos);
  const result = structuredClone(state);
  result.revision++;
  result.cursor = [id,pos];
  if (action === 'lock') {
    assert.equal(progress(state).missing, 0, '尚有缺判');
    result.locked = true;
    return result;
  }
  assert(action === 'draft' || action === 'submit', '无效操作');
  verifyEntry(selection, id, pos, entry, action === 'draft');
  const card = result.sheet[id];
  if (action === 'draft') {
    assert.equal(card[pos], null, '已判项请直接保存修改');
    result.drafts[key(id,pos)] = entry;
  } else {
    const editing = card[pos] !== null;
    card[pos] = entry;
    delete result.drafts[key(id,pos)];
    const pending = next(card) ? id : Object.keys(result.sheet).find(k => next(result.sheet[k]));
    if (pending && !editing) result.cursor = [pending, next(result.sheet[pending])];
  }
  return result;
}

export function report(selection, state) {
  validate(selection, state);
  assert(state.locked, '请先完成全部评审并锁定');
  const rows = selection.deck.flatMap(({ id }, i) => {
    const [a,b] = selection.pairs(selection.selected[i].card);
    return positions.map(pos => {
      const entry = state.sheet[id][pos];
      const review = verifyEntry(selection, id, pos, entry, false);
      return { id, pos, original1:issue(a,pos), original2:issue(b,pos), marked:review.verdict !== '支持', review };
    });
  });
  const comparisons = Object.fromEntries(['all','F','Q','S'].map(type => {
    const group = rows.filter(row => type === 'all' || row.pos[0] === type);
    const counts = Object.fromEntries(['支持','无据','矛盾'].map(v => [v,group.filter(r => r.review.verdict === v).length]));
    return [type, { counts, originals:compare(group,'original1','original2'),
      first:compare(group,'marked','original1'), second:compare(group,'marked','original2') }];
  }));
  return { reviewer:state.reviewer, human:state.human, priorExposure:state.priorExposure, ...progress(state),
    comparisons, rows };
}
