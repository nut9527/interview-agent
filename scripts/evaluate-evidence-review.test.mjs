import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { registerCases, simulate, summarize } from './evaluate-evidence-review.mjs';
import { reviewMessages } from './evidence-review-agent.mjs';

const data = new URL('../docs/evidence/evidence-review/', import.meta.url);
const fixtures = async (name) => JSON.parse(await readFile(new URL(name + '.json', data), 'utf8'));

test('frozen references cover both partitions and a family cannot leak into validation', async () => {
  const [cases, refs] = await Promise.all([fixtures('cases'), fixtures('references')]);
  assert.equal(registerCases(cases, refs).length, cases.length);
  const selected = refs.find((r) => r.split === 'validation');
  selected.family = refs.find((r) => r.split === 'development').family;
  assert.throws(() => registerCases(cases, refs), /家族/);
  for (const candidate of cases) {
    const visible = JSON.parse(reviewMessages(candidate)[1].content);
    assert.deepEqual(Object.keys(visible).sort(), ['citations', 'claim', 'dimension', 'sources']);
  }
});

test('changing metadata or unused sources cannot conceal an identical model input across splits', async () => {
  const [cases, refs] = await Promise.all([fixtures('cases'), fixtures('references')]);
  const first = cases.find((c) => refs.some((r) => r.id === c.id && r.split === 'development'));
  const duplicate = structuredClone(first);
  duplicate.id = 'duplicate-visible-input';
  duplicate.trigger = first.trigger === 'CONTROL' ? 'CONFLICT' : 'CONTROL';
  duplicate.sources.push({ id: 'unused', version: 'v2', text: '这一段不会提供给复核员。' });
  const ref = {
    ...refs.find((r) => r.id === first.id),
    id: duplicate.id,
    split: 'validation',
    family: 'renamed-family',
  };
  assert.deepEqual(reviewMessages(first), reviewMessages(duplicate));
  assert.throws(() => registerCases([...cases, duplicate], [...refs, ref]), /可见输入重复/);
});

test('unreviewed and withheld cases stay in denominators and qualified outputs remain paired with baseline', async () => {
  const [cases, refs] = await Promise.all([fixtures('cases'), fixtures('references')]);
  const selected = cases.filter((c) => refs.some((r) => r.id === c.id && r.split === 'validation'));
  const denied = selected.find((c) => refs.find((r) => r.id === c.id).expected !== 'SUPPORTED');
  const ledger = [];
  const rows = selected.map((c) => {
    const status = refs.find((r) => r.id === c.id).expected;
    const verdict =
      c === denied ? null : { status, reason: '依据本次指定来源核对该主张的范围和条件。', citations: [c.citations[0]] };
    ledger.push(
      { kind: 'RESERVED', requestId: c.id },
      c === denied
        ? { kind: 'UNKNOWN', requestId: c.id, reason: 'TIMEOUT' }
        : { kind: 'REPORTED', requestId: c.id, totalTokens: 123 },
    );
    return { id: c.id, elapsedMs: 100, failure: verdict ? null : 'TIMEOUT', verdict, ...simulate(c, verdict) };
  });
  const selectedRefs = refs.filter((r) => selected.some((c) => c.id === r.id));
  const { validation } = summarize(selected, selectedRefs, rows, ledger);
  assert.equal(validation.problems, validation.detected + 1);
  assert.equal(validation.off.submitted, selected.length);
  assert.equal(validation.off.retainedUnsupportedClaims, validation.problems);
  assert.equal(validation.on.retainedUnsupportedClaims, 0);
  assert.ok(validation.on.withheld >= 1);
  assert.equal(validation.on.submitted + validation.on.withheld, selected.length);
  assert.equal(validation.timeouts, 1);
  assert.equal(validation.unknownUsage, 1);
  assert.equal(validation.reportedTokens, (selected.length - 1) * 123);
  assert.throws(() => summarize(selected, selectedRefs, rows.slice(1), ledger), /全部/);
  rows[0].on = { action: 'KEEP', text: '其他分支的评价' };
  assert.throws(() => summarize(selected, selectedRefs, rows, ledger), /开关输出/);
});

test('distinguishes unknown costs, reported but invalid reviews, and skipped requests', async () => {
  const [cases, refs] = await Promise.all([fixtures('cases'), fixtures('references')]);
  const c = cases.find((candidate) => refs.some((ref) => ref.id === candidate.id && ref.split === 'validation'));
  const ref = refs.find((item) => item.id === c.id);
  const row = { id: c.id, elapsedMs: 300, verdict: null, failure: 'TIMEOUT', ...simulate(c, null) };
  const reservation = { requestId: c.id, kind: 'RESERVED' };
  const unknown = { requestId: c.id, kind: 'UNKNOWN', reason: 'TIMEOUT' };
  const reported = { requestId: c.id, kind: 'REPORTED', totalTokens: 70 };
  const summary = (result, ledger) => summarize([c], [ref], [result], ledger).validation;

  const skipped = summary({ ...row, failure: 'PROVIDER_STOPPED' }, []);
  assert.equal(skipped.cases, 1);
  assert.equal(skipped.unreviewed, 1);
  assert.equal(skipped.skipped, 1);
  assert.equal(skipped.requests, 0);
  const invalid = summary({ ...row, failure: 'INVALID_VERDICT' }, [reservation, reported]);
  assert.equal(invalid.unreviewed, 1);
  assert.equal(invalid.reportedTokens, 70);
  assert.equal(invalid.requests, 1);

  const { verdict, ...missingVerdict } = row;
  assert.throws(() => summary({ ...missingVerdict, failure: null }, [reservation, reported]), /有效终态/);
  assert.throws(() => summary(row, []), /缺少.*账本/);
  assert.throws(() => summary(row, [reservation]), /不完整/);
  assert.throws(() => summary(row, [reservation, reported]), /终态不符/);
  assert.throws(() => summary({ ...row, failure: 'HTTP' }, [reservation, unknown]), /失败原因不符/);
  assert.throws(() => summary({ ...row, failure: 'INVALID_VERDICT' }, []), /缺少.*账本/);
  assert.throws(() => summary({ ...row, failure: 'PROVIDER_STOPPED' }, [reservation, reported]), /终态不符/);
});
