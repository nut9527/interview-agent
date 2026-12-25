import { randomUUID } from 'node:crypto';
import { validateCandidate, visibleSources } from './evidence-review-agent.mjs';
import { canonical } from './release-fixtures.mjs';
import { sha256 } from './release-candidate.mjs';

const version = 'evidence-review-blind-v1';
const instruction = '请仅依据所列来源，独立判断陈述中是否含有依据不足的结论。若有，unsupported 填 true；若整段有依据，填 false。填写评审人、含时区的时间和判断理由。未评卡片保留空白。';
const blankReview = { reviewer: null, reviewedAt: null, unsupported: null, reason: '' };
const text = value => typeof value === 'string' && value.trim().length > 0;
const hash = value => sha256(canonical(value));
const check = (ok, message) => { if (!ok) throw new Error(message); };
const same = (a, b) => canonical(a) === canonical(b);
const slot = (id, arm) => arm + ':' + id;

function submittedCards(cases, rows) {
  check(Array.isArray(cases) && Array.isArray(rows) && cases.length === rows.length, '样本与运行记录数量不符。');
  const byId = new Map(rows.map(row => [row.id, row]));
  const seen = new Set();
  const cards = new Map();
  for (const input of cases) {
    const candidate = validateCandidate(input);
    const row = byId.get(candidate.id);
    check(row && !seen.has(candidate.id), '缺少运行记录或样本 ID 重复。');
    seen.add(candidate.id);
    check(row.off?.action === 'KEEP' && row.off.text === candidate.claim, '关闭复核的提交文本与输入不符。');
    const sources = visibleSources(candidate);
    const inputHash = hash(candidate);
    for (const arm of ['off', 'on']) {
      const entry = row[arm];
      if (entry?.action === 'WITHHOLD') {
        check(arm === 'on' && entry.text === null, '撤回项不能携带已提交文本。');
        continue;
      }
      check(entry && ['KEEP', 'QUALIFY'].includes(entry.action) && text(entry.text), '提交动作或文本无效。');
      if (entry.action === 'KEEP') check(entry.text === candidate.claim, '保留项与原主张不一致。');
      cards.set(slot(candidate.id, arm), {
        id: candidate.id, arm, action: entry.action, inputHash,
        visible: { text: entry.text, sources, citations: candidate.citations },
      });
    }
  }
  return cards;
}

export function makeBlindReview(cases, rows) {
  const key = [], cards = [];
  for (const value of submittedCards(cases, rows).values()) {
    const blindId = randomUUID();
    key.push({ blindId, id: value.id, arm: value.arm, binding: hash({ blindId, ...value }) });
    cards.push({ blindId, ...structuredClone(value.visible), review: { ...blankReview } });
  }
  cards.sort((a, b) => a.blindId.localeCompare(b.blindId));
  return { key, packet: { version, instruction, cards } };
}

function isReviewed(review) {
  check(review && same(Object.keys(review).sort(), Object.keys(blankReview).sort()), '人工评审字段不符。');
  if (same(review, blankReview)) return false;
  const at = review.reviewedAt;
  check(text(review.reviewer) && text(review.reason) && typeof review.unsupported === 'boolean'
    && typeof at === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(at)
    && Number.isFinite(Date.parse(at)) && Date.parse(at) <= Date.now(),
    '人工评审应填写完整且时间有效，也可整张留空。');
  return true;
}

export function scoreBlindReview(cases, rows, key, packet) {
  const expected = submittedCards(cases, rows);
  check(packet?.version === version && packet.instruction === instruction && Array.isArray(packet.cards)
    && Array.isArray(key) && key.length === expected.size && packet.cards.length === expected.size,
    '盲评来源、卡片数或盲评说明不符。');
  const remaining = new Map(packet.cards.map(card => [card.blindId, card]));
  check(remaining.size === expected.size, '卡片缺少 ID 或 ID 重复。');
  const group = () => ({ submitted: 0, withheld: 0, reviewed: 0, pending: 0, unsupported: 0 });
  const arms = { off: group(), on: group() };
  const reviewed = new Set();
  for (const item of key) {
    const identity = slot(item.id, item.arm);
    const expectedCard = expected.get(identity), card = remaining.get(item.blindId);
    check(expectedCard && card && item.binding === hash({ blindId: item.blindId, ...expectedCard }),
      '盲评映射重复、缺失或与提交内容不符。');
    const { blindId, review, ...visible } = card;
    check(text(blindId) && same(visible, expectedCard.visible), '卡片文本、引文或来源已变更。');
    expected.delete(identity);
    remaining.delete(blindId);
    const arm = arms[item.arm];
    arm.submitted++;
    if (isReviewed(review)) {
      reviewed.add(identity);
      arm.reviewed++;
      if (review.unsupported) arm.unsupported++;
    } else arm.pending++;
  }
  arms.on.withheld = cases.length - arms.on.submitted;
  return { ...arms, reviewed: reviewed.size, pending: arms.off.pending + arms.on.pending,
    paired: cases.filter(c => reviewed.has(slot(c.id, 'off')) && reviewed.has(slot(c.id, 'on'))).length };
}
