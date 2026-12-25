import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewProvider } from './evidence-review-provider.mjs';

const settings = { DEEPSEEK_API_KEY: 'secret-for-offline-test', DEEPSEEK_MODEL: 'fixture-model' };
const messages = [{ role: 'user', content: 'private fixture input', untrusted: 'must not be sent' }];
const normal = {
  choices: [{ finish_reason: 'stop', message: { content: '{"verdict":"SUPPORTED"}' } }],
  usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
};

test('one bounded official request is durably reserved, then usage is settled before its text is returned', async () => {
  const rows = [];
  let sends = 0;
  const provider = createReviewProvider({
    settings,
    maxRequests: 1,
    record: async (row) => {
      rows.push(row);
    },
    transport: async (url, options) => {
      sends++;
      assert.equal(rows[0].kind, 'RESERVED');
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      assert.equal(options.redirect, 'error');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.Authorization, 'Bearer ' + settings.DEEPSEEK_API_KEY);
      assert.equal(options.headers['X-Client-Request-Id'], 'case-1:review');
      assert.ok(options.signal instanceof AbortSignal);
      const body = JSON.parse(options.body);
      assert.deepEqual(body.messages, [{ role: 'user', content: 'private fixture input' }]);
      assert.equal(body.max_tokens, rows[0].maxOutputTokens);
      assert.equal(body.stream, false);
      assert.equal(body.thinking.type, 'disabled');
      return Response.json(normal);
    },
  });
  assert.equal(await provider.complete(messages, 'case-1:review'), '{"verdict":"SUPPORTED"}');
  assert.deepEqual(
    rows.map((r) => [r.kind, r.requestId]),
    [
      ['RESERVED', 'case-1:review'],
      ['REPORTED', 'case-1:review'],
    ],
  );
  assert.deepEqual([rows[1].promptTokens, rows[1].completionTokens, rows[1].totalTokens], [9, 3, 12]);
  assert.ok(Number.isSafeInteger(rows[1].durationMs) && rows[1].durationMs >= 0);
  assert.doesNotMatch(JSON.stringify(rows), /secret-for-offline-test|private fixture input|verdict/);
  await assert.rejects(provider.complete(messages, 'case-1:review'), /Duplicate/);
  await assert.rejects(provider.complete(messages, 'case-2'), /limit/);
  assert.equal(sends, 1);
});

test('unknown usage is journalled once, blocks queued requests and never exposes upstream errors or bodies', async () => {
  for (const [expected, exchange] of [
    [
      'TRANSPORT',
      async () => {
        throw new Error('private-secret');
      },
    ],
    [
      'TIMEOUT',
      async () => {
        throw new DOMException('private-secret', 'TimeoutError');
      },
    ],
    ['HTTP', async () => new Response('private-secret', { status: 429 })],
    ['INVALID_RESPONSE', async () => new Response('private-secret')],
    [
      'INVALID_USAGE',
      async () => Response.json({ ...normal, usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 1 } }),
    ],
    ['INVALID_RESPONSE', async () => new Response('x'.repeat(1048577))],
  ]) {
    const rows = [];
    let sends = 0;
    const api = createReviewProvider({
      settings,
      maxRequests: 2,
      record: async (row) => {
        rows.push(row);
      },
      transport: async (...args) => {
        sends++;
        return exchange(...args);
      },
    });
    const results = await Promise.allSettled([api.complete(messages, 'first'), api.complete(messages, 'next')]);
    assert.equal(sends, 1);
    assert.ok(results.every((r) => r.status === 'rejected' && !r.reason.message.includes('private-secret')));
    assert.deepEqual(
      rows.map((r) => r.kind),
      ['RESERVED', 'UNKNOWN'],
    );
    assert.equal(rows[1].requestId, 'first');
    assert.equal(rows[1].reason, expected);
    assert.equal(results[0].reason.code, expected);
    assert.equal(results[1].reason.code, 'PROVIDER_STOPPED');
    assert.ok(Number.isSafeInteger(rows[1].durationMs));
    assert.doesNotMatch(JSON.stringify(rows), /private-secret/);
  }
});

test('invalid model host, invalid inputs and failed reservation never send', async () => {
  let sends = 0;
  const args = {
    settings,
    maxRequests: 1,
    record: () => {
      throw new Error('private disk path');
    },
    transport: () => {
      sends++;
    },
  };
  for (const address of ['https://api.deepseek.com.evil', 'https://api.deepseek.com@evil', 'http://api.deepseek.com'])
    assert.throws(() => createReviewProvider({ ...args, settings: { ...settings, DEEPSEEK_BASE_URL: address } }));
  for (const limit of [0, -1, Infinity]) assert.throws(() => createReviewProvider({ ...args, maxRequests: limit }));
  const api = createReviewProvider(args);
  await assert.rejects(api.complete(messages, 'bad\nID'), /request ID/);
  await assert.rejects(api.complete([{ role: 'tool', content: 'x' }], 'one'), /text/);
  await assert.rejects(api.complete([{ role: 'user', content: '一'.repeat(100000) }], 'one'), /byte limit/);
  await assert.rejects(
    api.complete(messages, 'one'),
    (error) => error.message.includes('journal') && !error.message.includes('private'),
  );
  await assert.rejects(api.complete(messages, 'two'), /stopped/);
  assert.equal(sends, 0);
});

test('reported but unusable text retains its real charge without automatic retries', async () => {
  const rows = [];
  let sends = 0;
  const api = createReviewProvider({
    settings,
    maxRequests: 2,
    record: (row) => {
      rows.push(row);
    },
    transport: () => {
      sends++;
      return Response.json({ ...normal, choices: [{ finish_reason: 'length', message: { content: 'partial' } }] });
    },
  });
  await assert.rejects(api.complete(messages, 'truncated'), { code: 'TRUNCATED_REVIEW' });
  assert.equal(sends, 1);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ['RESERVED', 'REPORTED'],
  );
  assert.equal(rows[1].totalTokens, 12);
});
