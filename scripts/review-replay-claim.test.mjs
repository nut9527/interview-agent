import assert from 'node:assert/strict';
import { readFile, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reviewMessages } from './evidence-review-agent.mjs';
import { replayClaimOptions, reviewReplayClaim, selectReplayClaim } from './review-replay-claim.mjs';

const file = 'frontend/src/pages/Interview/branchReplayExample.json';
const fixture = async () => JSON.parse(await readFile(new URL('../' + file, import.meta.url), 'utf8'));
const claim = '已有事务与确认顺序';
const selected = { archive: file, branch: 'B', turn: 1, claim };

test('preview selects an exact original evaluation and only evidence visibly cited in this branch and turn', async () => {
  const parsed = replayClaimOptions(['--archive', file, '--branch', 'B', '--turn', '1', '--claim', claim]);
  const preview = await reviewReplayClaim(parsed, {
    transport: () => {
      assert.fail('preview sent a request');
    },
  });
  assert.equal(preview.mode, 'PREVIEW');
  assert.equal(preview.provenance.field, 'gap');
  assert.equal(preview.provenance.branch, 'B');
  assert.equal(preview.provenance.origin, 'EXAMPLE');
  assert.deepEqual(
    preview.provenance.locations.map((x) => x.sourceId),
    ['answer', 'order-notes'],
  );
  assert.equal(preview.candidate.claim, claim);
  assert.equal(preview.directory, undefined);
  const archive = await fixture();
  assert.ok(!JSON.stringify(preview.candidate).includes(archive.branches[0].turns[0].answer));
  assert.ok(!JSON.stringify(preview.candidate).includes(archive.branches[1].turns[1].answer));
  assert.equal(preview.provenance.end - preview.provenance.start, claim.length);
});

test('requires a committed turn, its own exact claim and persisted citations before sending', async () => {
  const archive = await fixture();
  await assert.rejects(
    selectReplayClaim(archive, { ...selected, claim: archive.branches[0].turns[0].result.gap }),
    /逐字/,
  );
  await assert.rejects(selectReplayClaim(archive, { ...selected, turn: 3 }), /成功轮次/);
  const b = archive.branches[1];
  const second = b.turns[1];
  b.status = 'FAILED';
  second.status = 'FAILED';
  delete second.result;
  second.error = 'TIMEOUT';
  await assert.rejects(selectReplayClaim(archive, { ...selected, turn: 2 }), /成功轮次/);
  b.turns[0].result.citations = [];
  await assert.rejects(selectReplayClaim(archive, selected), /持久化引文/);
  await assert.rejects(reviewReplayClaim({ ...selected, archive: '../outside.json' }), /项目内/);
  for (const turn of ['0', '-1', '1.5', '1e3'])
    assert.throws(() => replayClaimOptions(['--archive', file, '--branch', 'A', '--turn', turn, '--claim', claim]));
});

test('a selected clause preserves conditions and negations and must resolve unambiguously', async () => {
  const archive = await fixture(),
    result = archive.branches[1].turns[0].result;
  result.feedback = '即时反馈：未解决一致性问题。如果提交成功，订单只更新一次。';
  for (const snippet of ['解决一致性问题', '订单只更新一次', '一致性'])
    await assert.rejects(selectReplayClaim(archive, { ...selected, claim: snippet }), /完整/);
  for (const snippet of ['未解决一致性问题', '如果提交成功，订单只更新一次'])
    assert.equal((await selectReplayClaim(archive, { ...selected, claim: snippet })).candidate.claim, snippet);
  result.reason = '未解决一致性问题。';
  await assert.rejects(selectReplayClaim(archive, { ...selected, claim: '未解决一致性问题' }), /多次/);
});

test('positioned citations that repeat in an answer retain the selected occurrence', async () => {
  const archive = await fixture();
  const t = archive.branches[1].turns[0];
  t.answer = '回滚后重试。成功后确认。回滚后重试。';
  const quote = '回滚后重试';
  const start = t.answer.lastIndexOf(quote);
  t.result.citations = [{ sourceId: 'answer', quote, start, end: start + quote.length }];
  const { candidate, provenance } = await selectReplayClaim(archive, selected);
  assert.equal(provenance.locations[0].start, start);
  const excerpt = JSON.parse(reviewMessages(candidate)[1].content).sources[0].excerpts.join('');
  assert.equal(excerpt.indexOf(quote), excerpt.lastIndexOf(quote));
  assert.equal(
    candidate.sources[0].text.slice(start - provenance.locations[0].excerptStart).slice(0, quote.length),
    quote,
  );
});

test('explicit provider archives a single bounded, validated review beside its usage and never mutates the replay', async () => {
  const original = await fixture();
  let sends = 0;
  const result = await reviewReplayClaim(
    { ...selected, provider: 'deepseek' },
    {
      settings: { DEEPSEEK_API_KEY: 'test-only' },
      transport: async (_url, options) => {
        sends++;
        const context = JSON.parse(JSON.parse(options.body).messages[1].content);
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  status: 'SUPPORTED',
                  reason: '候选人原文给出了事务提交和确认的先后顺序。',
                  citations: [context.citations[0]],
                }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        });
      },
    },
  );
  const allowed = await realpath(fileURLToPath(new URL('../outputs/evidence-review', import.meta.url)));
  const path = await realpath(result.directory);
  assert.equal(dirname(path), allowed);
  assert.match(basename(path), /^[\da-f-]{36}$/);
  try {
    assert.equal(sends, 1);
    assert.equal(result.failure, null);
    assert.deepEqual((await readdir(path)).sort(), ['candidate.json', 'usage.jsonl', 'verdict.json']);
    const ledger = (await readFile(join(path, 'usage.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(
      ledger.map((row) => row.kind),
      ['RESERVED', 'REPORTED'],
    );
    assert.equal(ledger[1].totalTokens, 110);
    assert.deepEqual(JSON.parse(await readFile(join(path, 'verdict.json'), 'utf8')).verdict, result.verdict);
    assert.deepEqual(await fixture(), original);
  } finally {
    await rm(path, { recursive: true });
  }
});
