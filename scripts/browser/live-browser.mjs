// 仅共用浏览器和 HTTP 操作。是否启用实测服务由各入口显式选择。
import assert from 'node:assert/strict';

export async function loadChromium() {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
  return chromium;
}

export function browserApi(origin, timeout, request = fetch) {
  return async (path, body, token, method = body ? 'POST' : 'GET', expected = 200) => {
    const response = await request(origin + '/api' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result.data;
  };
}

export function launchBrowser(chromium, stack, { width = 1360, height = 1000, reducedMotion } = {}) {
  return chromium.launchPersistentContext(stack.dir + '/browser', {
    channel: 'msedge', headless: true, viewport: { width, height },
    env: { ...process.env, TMP: stack.tmp, TEMP: stack.tmp },
    ...(reducedMotion && { reducedMotion }),
  });
}

export async function closeBrowser(browser, stack) {
  try { await browser?.close(); }
  finally { await stack.cleanup(); }
}
