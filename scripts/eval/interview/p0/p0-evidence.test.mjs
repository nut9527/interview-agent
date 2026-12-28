import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_ROOT } from '../../../dev.mjs';
import { audit, cards, collectBatches, comparison, report } from '../../../p0-evidence.mjs';
import { cap, limit, reserve, settle, sha } from './p0-design.mjs';

const load = (name, folder = 'p0-live') =>
  JSON.parse(readFileSync(new URL('../../../../docs/evidence/' + folder + '/' + name + '.json', import.meta.url)));
const data = load('runs');
const reviews = load('reviews');
const retest = load('runs', 'p0-retest');

test('P0 从单个批次目录核对夹具和驱动，拒绝漏账、重用或跨批次挪用回执', () => {
  const root = realpathSync(PROJECT_ROOT);
  const runtime = join(root, '.runtime');
  mkdirSync(runtime, { recursive: true });
  assert.equal(realpathSync(runtime), runtime);
  const work = mkdtempSync(join(runtime, 'p0-receipt-test-'));
  try {
    const fixture = 'interview/FidelityDialogueLiveIT.java', driver = 'interview/FactDialogueLiveIT.java';
    const digest = file => sha(readFileSync(join(root, 'backend/src/test/java/cn/edu/whu/zhizhida', file),
      'utf8').replaceAll('\r\n', '\n'));
    const plan = { fixture: digest(fixture), driver: digest(driver), config: digest('P0Study.java') };
    const write = (name, value) => writeFileSync(join(work, name + '.json'), JSON.stringify(value));
    const receipt = { name: 'one', caseId: 'q1', attempt: 'f'.repeat(64) };
    writeFileSync(join(work, 'usage.jsonl'), [
      { ...receipt, kind: 'RESERVED' }, { ...receipt, kind: 'REPORTED', httpStatus: 200, total_tokens: 7 },
    ].map(item => JSON.stringify(item)).join('\n'));
    const collect = () => collectBatches(work, ['one'], () => fixture, driver);
    write('one', plan);
    const row = { id: 'q1' };
    write('one-rows', [row]);
    const { plans, rows } = collect();
    assert.deepEqual(plans, { one: plan });
    assert.equal(rows[0].batch, 'one');
    assert.equal(rows[0].calls[0].total, 7);
    for (const bad of [[], [row, row], [{ id: 'q2' }]]) {
      write('one-rows', bad);
      assert.throws(collect, assert.AssertionError);
    }
    write('one-rows', [row]);
    for (const key of ['fixture', 'config', 'driver']) {
      write('one', { ...plan, [key]: 'bad' });
      assert.throws(collect, assert.AssertionError);
    }
  } finally {
    assert.equal(realpathSync(work), work);
    assert(work.startsWith(join(runtime, 'p0-receipt-test-')));
    rmSync(work, { recursive: true });
  }
});

test('P0 使用固定样本分母，未提交不会进入盲评或计作有效追问', () => {
  const { groups, usage } = report(data, reviews);
  assert.deepEqual(usage, { count: 73, spent: 300883 });
  assert.deepEqual(Object.values(groups).map(g => g.planned), [12, 12, 4, 4, 4]);
  for (const g of Object.values(groups)) {
    assert.equal(g.submitted + g.failures.length, g.planned);
    assert(g.effective <= g.followUp && g.followUp <= g.submitted);
    assert.equal(g.input + g.output, g.tokens);
  }
  assert.equal(groups.tuned.candidates, 3);
  assert.equal(groups.tuned.selected, 1);
  assert.equal(groups.tuned.submitted, 10);
  assert.equal(groups.tuned.failures.length, 2);
  assert.deepEqual([groups.base, groups.tuned].map(g => [g.submitted, g.hit, g.effective, g.tokens]),
    [[11, 3, 7, 95675], [10, 2, 5, 136655]]);
  assert.deepEqual([groups.off, groups.rotation, groups.paired].map(g => [g.pairs, g.effective, g.unsupported, g.tokens]),
    [[0, 4, 0, 15472], [0, 4, 0, 31997], [2, 3, 1, 21084]]);
});

test('盲评不暴露分组、预标、内部决策、状态或调用信息；每张卡仅收一个评分', () => {
  const blind = cards(data);
  for (const card of blind) {
    assert.deepEqual(Object.keys(card), ['card','question','answer','next', ...(card.history ? ['history'] : [])]);
    assert(card.next.trim());
  }
  assert.deepEqual(blind, cards({ rows: [...data.rows].reverse() }));
  assert.throws(() => report(data, reviews.slice(1)));
  assert.throws(() => report(data, [...reviews, reviews[0]]));
  assert.throws(() => report(data, reviews.map(r => ({ ...r, repeat: true, effective: true }))));
});

test('缺分支、改答句、跨组复用、伪装失败或使用失效记录都会拒绝复算', () => {
  for (const mutation of [
    rows => rows.pop(),
    rows => { rows[0].answer += '。'; },
    rows => { rows[0].batch = 'tuned1'; },
    rows => { rows.find(r => r.status !== 'SUCCEEDED').status = 'SUCCEEDED'; },
    rows => { rows.find(r => r.batch === 'paired').stale = true; },
    rows => { rows.find(r => r.batch === 'off').received = 1; },
    rows => { rows.find(r => r.batch === 'paired' && !r.targetPair).retrieved = 1; },
  ]) {
    const changed = structuredClone(data);
    mutation(changed.rows);
    assert.throws(() => audit(changed));
  }
});

test('请求前预留额度，离线复核次数、输入输出和缓存回执', () => {
  assert.equal(reserve({ spent: cap - 532, count: limit - 1 }, 10, 10), 532);
  assert.throws(() => reserve({ spent: cap - 531, count: 0 }, 10, 10));
  assert.throws(() => reserve({ spent: 0, count: limit }, 10, 10));
  assert.throws(() => settle({ input: 100, output: 10, total: 110, bytes: 200, maxOutput: 9 }));
  for (const key of ['input', 'total', 'cached', 'uncached']) {
    const changed = structuredClone(data);
    changed.rows[0].calls[0][key]++;
    assert.throws(() => audit(changed));
  }
});

test('复测仅计算新发请求，历史回归、留出对照和未提交的分母各自保留', () => {
  const combined = comparison(retest, true);
  assert.equal(retest.rows.length, 48);
  assert.equal(combined.rows.length, 64);
  assert.equal(cards(combined).length, 60);
  assert.deepEqual(audit(retest, true), { count: 95, spent: 405681 });
  assert.equal(combined.rows.filter(r => r.status === 'FAILED').length, 4);
  for (const card of cards(combined)) {
    assert.deepEqual(Object.keys(card), ['card','question','answer','next', ...(card.history ? ['history'] : [])]);
  }
});

test('复测按实际问句计分，内部目标与成对召回不能代替问句质量', () => {
  const labels = load('reviews', 'p0-retest');
  const { groups: g } = report(retest, labels, true);
  assert.deepEqual([g.old, g.new, g.priorA, g.dev].map(a =>
    [a.submitted, a.expectedOffered, a.selectedExpected, a.hit, a.complete, a.effective, a.tokens]), [
    [10, 4, 3, 6, 0, 8, 118728], [12, 12, 12, 11, 2, 12, 112180],
    [10, 3, 0, 1, 0, 5, 136655], [12, 10, 10, 10, 2, 11, 98398],
  ]);
  assert.deepEqual([g.oldMemory, g.newMemory, g.priorB, g.devMemory].map(b =>
    [b.pairs, b.effective, b.repeat, b.unsupported, b.transfer, b.tokens]), [
    [2, 3, 1, 0, 0, 27501], [2, 3, 0, 1, 0, 21216],
    [2, 3, 0, 1, 0, 21084], [2, 2, 1, 1, 0, 27658],
  ]);
  assert.deepEqual([g.old, g.new].map(a => [a.actionRejected, a.finalRejected, a.finalRepairs]),
    [[0, 7, 5], [1, 2, 2]]);
  assert.throws(() => report(retest, labels.slice(1), true));
});

test('复测拒绝改写任一侧输入、历史回归题、工具关系、调用账本或拒绝阶段', () => {
  for (const mutate of [
    d => { d.plans.old1.fixture = 'mismatch'; },
    d => { d.rows.find(r => r.batch === 'dev1').answer += '。'; },
    d => { d.rows.find(r => r.batch === 'new1').expected = 'OTHER'; },
    d => { d.rows.find(r => r.batch === 'newMemory').history += '。'; },
    d => { d.rows.find(r => r.batch === 'newMemory' && !r.targetPair).retrieved = 1; },
    d => { d.rows[0].calls.pop(); },
    d => { d.rows.find(r => r.rejections.length).rejections[0].call = 0; },
    d => { d.rows.find(r => r.rejections.length).rejections[0].phase = 'UNKNOWN'; },
    d => {
      const { rejections } = d.rows.find(r => r.rejections.length);
      rejections.push(rejections[0]);
    },
    d => { d.rows[0].status = 'UNKNOWN'; },
  ]) {
    const changed = structuredClone(retest);
    mutate(changed);
    assert.throws(() => audit(changed, true));
  }
});
