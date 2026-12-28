import assert from 'node:assert/strict';
import test from 'node:test';
import { browserApi, closeBrowser, launchBrowser } from './live-browser.mjs';

test('浏览器验收按入口限时，保留匿名请求、鉴权、方法和预期拒绝状态', async t => {
  const timeouts = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const calls = [];
  const send = async (url, options) => {
    calls.push({ url, ...options });
    return { status: options.method === 'DELETE' ? 403 : 200, json: async () => ({ data: calls.length }) };
  };
  const api = browserApi('http://localhost', 30000, send);
  assert.equal(await api('/auth', { name: 'test' }), 1);
  assert.equal(await api('/doc', null, 'test', 'DELETE', 403), 2);
  await assert.rejects(api('/doc', null, 'test', 'DELETE'), assert.AssertionError);
  assert.equal(await browserApi('http://localhost', 120000, send)('/status'), 4);
  assert.deepEqual(timeouts.mock.calls.map(c => c.arguments[0]), [30000, 30000, 30000, 120000]);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'DELETE', 'DELETE', 'GET']);
  assert.equal(calls[0].url, 'http://localhost/api/auth');
  assert.equal(calls[0].body, '{"name":"test"}');
  assert(!calls[0].headers.Authorization);
  assert.equal(calls[1].headers.Authorization, 'Bearer test');
  assert.equal(calls[1].body, undefined);
});

test('演练沿用专属目录和各自视口，浏览器未启动或关闭失败时仍清理服务', async () => {
  const events = [];
  const stack = { dir: 'owned', tmp: 'temp', cleanup: () => events.push('stack') };
  const chromium = { launchPersistentContext(dir, options) {
    assert.equal(dir, 'owned/browser');
    assert.equal(options.channel, 'msedge');
    assert.equal(options.env.TMP, stack.tmp);
    assert.equal(options.env.TEMP, stack.tmp);
    return options;
  } };
  const normal = await launchBrowser(chromium, stack, { reducedMotion: 'reduce' });
  assert.deepEqual(normal.viewport, { width: 1360, height: 1000 });
  assert.equal(normal.reducedMotion, 'reduce');
  const small = await launchBrowser(chromium, stack, { width: 1280, height: 960 });
  assert.deepEqual(small.viewport, { width: 1280, height: 960 });
  assert(!('reducedMotion' in small));
  await closeBrowser(undefined, stack);
  await assert.rejects(closeBrowser({ close() { events.push('browser'); throw Error('failed'); } }, stack), /failed/);
  assert.deepEqual(events, ['stack', 'browser', 'stack']);
});
