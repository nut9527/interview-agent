import assert from 'node:assert/strict';
import test from 'node:test';
import { makeBlindReview, scoreBlindReview } from './evidence-review-blind.mjs';

const cases = ['one', 'two', 'three'].map((id, index) => ({
  id, dimension: 'TECHNICAL_CORRECTNESS', trigger: 'CONTROL', claim: '原判断 ' + index,
  sources: [{ id: 'note', version: 'v1', text: '任务以相同键重试。' }, { id: 'unused', version: 'v1', text: '不相关材料' }],
  citations: [{ sourceId: 'note', quote: '相同键' }],
}));
const rows = cases.map((c, index) => ({
  id: c.id, off: { action: 'KEEP', text: c.claim },
  on: [{ action: 'KEEP', text: c.claim }, { action: 'QUALIFY', text: '第二条只能确认重试键相同。' },
    { action: 'WITHHOLD', text: null }][index],
  verdict: { status: 'NOT_VISIBLE' },
}));
const prepare = () => makeBlindReview(cases, rows);
const score = ({ key, packet }) => scoreBlindReview(cases, rows, key, packet);
const assessment = unsupported => ({
  reviewer: 'TEST ONLY', reviewedAt: '2020-01-02T03:04:05Z', unsupported, reason: '单元测试专用数据。',
});

test('blank packet shows only submitted text and cited sources, with opaque randomized IDs', () => {
  const { key, packet } = prepare();
  assert.equal(key.length, 5);
  assert.equal(new Set(key.map(k => k.blindId)).size, 5);
  const ids = packet.cards.map(c => c.blindId);
  assert.deepEqual(ids, [...ids].sort((a, b) => a.localeCompare(b)));
  assert(prepare().key.every(k => !ids.includes(k.blindId)));
  for (const card of packet.cards) {
    assert.deepEqual(Object.keys(card).sort(), ['blindId', 'citations', 'review', 'sources', 'text']);
    assert.deepEqual(card.sources, [{ id: 'note', version: 'v1', excerpts: ['任务以相同键重试。'] }]);
    assert.deepEqual(card.review, { reviewer: null, reviewedAt: null, unsupported: null, reason: '' });
  }
  assert(!JSON.stringify(packet).includes('NOT_VISIBLE'));
  assert(!packet.cards.some(c => c.text === null));
  const control = packet.cards.find(c => c.text === '第二条只能确认重试键相同。');
  assert(!JSON.stringify(control).includes(cases[1].claim));
  assert.deepEqual(score({ key, packet }), {
    off: { submitted: 3, withheld: 0, reviewed: 0, pending: 3, unsupported: 0 },
    on: { submitted: 2, withheld: 1, reviewed: 0, pending: 2, unsupported: 0 },
    reviewed: 0, pending: 5, paired: 0,
  });
});

test('counts independent judgments, completed pairs and withheld items separately', () => {
  const pack = prepare();
  for (const [id, arm, unsupported] of [['one', 'off', true], ['one', 'on', false], ['three', 'off', true]]) {
    const identity = pack.key.find(item => item.id === id && item.arm === arm);
    pack.packet.cards.find(card => card.blindId === identity.blindId).review = assessment(unsupported);
  }
  assert.deepEqual(score(pack), {
    off: { submitted: 3, withheld: 0, reviewed: 2, pending: 1, unsupported: 2 },
    on: { submitted: 2, withheld: 1, reviewed: 1, pending: 1, unsupported: 0 },
    reviewed: 3, pending: 2, paired: 1,
  });
});

test('rejects altered evidence, key swaps, duplicate identities and missing cards', () => {
  const changes = [
    p => { p.packet.cards[0].text += '改动'; },
    p => { p.packet.cards[1].sources[0].excerpts[0] += '改动'; },
    p => { p.packet.cards[1].blindId = p.packet.cards[0].blindId; },
    p => { p.key[1] = p.key[0]; },
    p => { [p.key[0].arm, p.key[1].arm] = [p.key[1].arm, p.key[0].arm]; },
    p => { p.key[0].binding = p.key[1].binding; },
    p => { p.packet.cards.pop(); },
    p => { p.packet.instruction += '改动'; },
  ];
  for (const change of changes) {
    const pack = prepare();
    change(pack);
    assert.throws(() => score(pack));
  }
  const pack = prepare();
  const different = structuredClone(cases);
  different[0].sources[0].version = 'v2';
  assert.throws(() => scoreBlindReview(different, rows, pack.key, pack.packet));
  assert.throws(() => scoreBlindReview(cases, rows, prepare().key, pack.packet));
});

test('partial reviews and malformed submissions never count as completed', () => {
  for (const value of [{ unsupported: true }, { ...assessment(true), reviewedAt: '2020-01-02' },
    { ...assessment(false), reason: ' ' }, { ...assessment(true), unsupported: null }]) {
    const pack = prepare();
    pack.packet.cards[0].review = value;
    assert.throws(() => score(pack));
  }
  assert.throws(() => makeBlindReview(cases, [rows[0], rows[1], rows[1]]));
  assert.throws(() => makeBlindReview([cases[0], cases[0], cases[2]], rows));
  const invalid = structuredClone(rows);
  invalid[2].on.text = '';
  assert.throws(() => makeBlindReview(cases, invalid));
});
