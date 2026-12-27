// 只在脚本拥有的临时应用中注册合成账号，浏览器和断言客户端各自登录。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function browserAccount(page, { origin, mcp, libraryRoot, control, secrets, check }) {
  const username = 'qa_' + randomUUID().replaceAll('-', '').slice(0, 14), password = randomUUID();
  let token;
  const api = async (path, method = 'GET', body) => {
    assert(path.startsWith('/api/'));
    const response = await fetch(origin + path, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    assert(response.ok && result.success, method + ' ' + path.split('?')[0] + ' ' + response.status + ' ' + result.message);
    return result.data;
  };
  secrets.push(password);
  token = (await api('/api/auth/register', 'POST', { username, password, displayName: username })).token;
  assert(token);
  secrets.push(token);
  const login = async () => {
    await page.goto(origin + '/login');
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL('**/interview');
    await page.getByRole('button', { name: '账号菜单' }).filter({ hasText: username }).waitFor();
    const uiToken = await page.evaluate(() => localStorage.getItem('token'));
    assert(uiToken);
    secrets.push(uiToken);
  };
  const logout = async () => {
    await page.getByRole('button', { name: '账号菜单' }).click();
    await page.getByText('退出登录', { exact: true }).click();
    await page.waitForURL('**/login');
  };
  return { username, token, page, origin, api, login, logout, libraryRoot, control, mcp, check };
}
