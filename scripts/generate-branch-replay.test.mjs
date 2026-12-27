import assert from 'node:assert/strict';
import test from 'node:test';
import { replayOptions, replayProvider, replayRedis, replayRequestGate } from './generate-branch-replay.mjs';

const model = 'deepseek-flash';
const request = (changes = {}) =>
  Buffer.from(
    JSON.stringify({
      model,
      thinking: { type: 'disabled' },
      max_tokens: 2000,
      stream: false,
      messages: [{ role: 'user', content: 'SYNTHETIC_TEST_INPUT' }],
      ...changes,
    }),
  );
const success = () => ({
  status: 200,
  body: Buffer.from('{"usage":{"prompt_tokens":9,"completion_tokens":2,"total_tokens":11}}'),
});

test('offline is the default and a paid invocation selects one case', () => {
  assert.equal(replayOptions([]).provider, 'mock');
  assert.throws(() => replayOptions(['--provider', 'deepseek']), /one frozen case/);
  assert.equal(replayOptions(['--provider', 'deepseek', '--case', 'order-paraphrase']).case, 'order-paraphrase');
  assert.throws(() => replayOptions(['--provider', 'another']));
});

test('paid replay restricts the upstream to the project-configured official service and isolated loopback Redis', () => {
  assert.deepEqual(replayProvider({ AI_API_KEY: 'test' }), { key: 'test', model });
  for (const url of [
    'https://api.deepseek.com.example',
    'https://api.deepseek.com@invalid',
    'http://api.deepseek.com',
    'https://api.deepseek.com/path',
  ])
    assert.throws(() => replayProvider({ DEEPSEEK_BASE_URL: url, DEEPSEEK_API_KEY: 'test' }));
  assert.throws(() => replayProvider({ DEEPSEEK_MODEL: model }), /Missing/);
  assert.throws(() => replayRedis({ REDIS_RATE_HOST: 'prod', REDIS_RATE_PORT: '6379', APP_REDIS_NAMESPACE: 'q' }));
  assert.deepEqual(replayRedis({ REDIS_RATE_HOST: '127.0.0.1', REDIS_RATE_PORT: '16382', APP_REDIS_NAMESPACE: 'q' }), {
    host: '127.0.0.1',
    port: 16382,
  });
});

test('each attempt has one durable reservation before dispatch and at most 24 can be sent', async () => {
  const journal = [],
    gate = replayRequestGate(model, async (row) => {
      journal.push(row);
    });
  let sent = 0;
  const send = async (_body, id) => {
    assert.equal(journal.at(-1).kind, 'RESERVED');
    assert.equal(journal.at(-1).attemptId, id);
    sent++;
    return success();
  };
  for (let i = 0; i < 24; i++) await gate.exchange('attempt-' + i, request(), send);
  await assert.rejects(gate.exchange('attempt-24', request(), send));
  assert.equal(sent, 24);
  assert.equal(journal.at(-1).total_tokens, 11);
  assert.equal(JSON.stringify(journal).includes('SYNTHETIC_TEST_INPUT'), false);
});

test('duplicate IDs, changed model, streaming, excess tokens and expanded inputs never reach transport', async () => {
  const gate = replayRequestGate(model, async () => {});
  let sent = 0;
  const send = async () => {
    sent++;
    return success();
  };
  await gate.exchange('same-id', request(), send);
  await assert.rejects(gate.exchange('same-id', request(), send));
  for (const changes of [
    { model: 'other' },
    { stream: true },
    { max_tokens: 3001 },
    { max_tokens: 0 },
    { n: 2 },
    { thinking: { type: 'enabled' } },
    { messages: [{ role: 'user', content: 'x'.repeat(160000) }] },
  ])
    await assert.rejects(gate.exchange('new-id', request(changes), send));
  assert.equal(sent, 1);
});

test('missing usage or a transport failure is retained as unknown and blocks additional spend', async () => {
  for (const failure of [
    async () => ({ status: 403, body: Buffer.from('{}') }),
    async () => {
      throw new Error('test interrupted');
    },
    async () => ({
      status: 200,
      body: Buffer.from('{"usage":{"prompt_tokens":9,"completion_tokens":2,"total_tokens":12}}'),
    }),
  ]) {
    const journal = [],
      gate = replayRequestGate(model, async (row) => {
        journal.push(row);
      });
    await gate.exchange('first', request(), failure).catch(() => {});
    assert.deepEqual(
      journal.map((row) => row.kind),
      ['RESERVED', 'UNKNOWN'],
    );
    await assert.rejects(gate.exchange('second', request(), success));
  }
});

test('HTTPS 和 fetch 的传输错误只记录安全错误码，未知用量后关闭代理', async () => {
  for (const [fields, expected] of [
    [{ code: 'SELF_SIGNED_CERT_IN_CHAIN' }, 'SELF_SIGNED_CERT_IN_CHAIN'],
    [{ cause: { code: 'ECONNRESET' } }, 'ECONNRESET'],
    [{ code: 'private detail' }, undefined],
  ]) {
    const journal = [];
    const gate = replayRequestGate(model, (event) => journal.push(event));
    await assert.rejects(gate.exchange('first', request(), async () => {
      throw Object.assign(new Error('private detail'), fields);
    }));
    assert.equal(journal.at(-1).kind, 'UNKNOWN');
    assert.equal(journal.at(-1).transportCode, expected);
    assert.doesNotMatch(JSON.stringify(journal), /private detail/);
    await assert.rejects(gate.exchange('second', request(), success));
  }
});

test('a failed durable pre-dispatch reservation blocks the sender', async () => {
  const gate = replayRequestGate(model, async () => {
    throw new Error('full disk');
  });
  let sent = 0;
  await assert.rejects(
    gate.exchange('attempt-1', request(), async () => {
      sent++;
      return success();
    }),
  );
  assert.equal(sent, 0);
});

test('candidate diagnostics are explicit, whitelisted, and exclude prompts and unsuccessful HTTP responses', async () => {
  assert.throws(() => replayOptions(['--record-candidates']));
  assert.throws(() =>
    replayOptions(['--provider', 'deepseek', '--case', 'order-idempotency', '--answers', 'x', '--record-candidates']),
  );
  assert.equal(
    replayOptions(['--provider', 'deepseek', '--case', 'order-idempotency', '--record-candidates'])[
      'record-candidates'
    ],
    true,
  );
  const result = [];
  const gate = replayRequestGate(
    model,
    async () => {},
    async (row) => {
      result.push(row);
    },
  );
  const response = {
    ...JSON.parse(success().body),
    unused: 'PRIVATE',
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          reasoning_content: 'PRIVATE',
          content: 'safely retained candidate',
          tool_calls: [{ id: 'call_1', function: { name: 'source', arguments: '{"id":1}', extra: 'PRIVATE' } }],
        },
      },
    ],
  };
  const body = Buffer.from(JSON.stringify(response));
  await gate.exchange('ok', request(), async () => ({ status: 200, body }));
  await gate.exchange('denied', request(), async () => ({ status: 401, body }));
  assert.deepEqual(result, [
    {
      attemptId: 'ok',
      choices: [
        {
          finishReason: 'tool_calls',
          content: 'safely retained candidate',
          toolCalls: [{ id: 'call_1', name: 'source', arguments: '{"id":1}' }],
        },
      ],
    },
  ]);
});
