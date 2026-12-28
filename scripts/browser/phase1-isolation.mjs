import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startInterview, answerInterview } from '../interview-run-client.mjs';

const tasks = '/api/interviews/training-tasks';
const documents = '/api/knowledge/documents';
const answers = '/api/knowledge/answers';
const menu = (page, user) => page.getByRole('button', { name: '账号菜单' }).filter({ hasText: user });

async function watchPrivateData(page, marker) {
  return page.evaluateHandle(text => {
    const state = { leaked: false };
    const contains = () => document.body.textContent.includes(text)
      || [...document.querySelectorAll('input, textarea')].some(el => el.value.includes(text));
    const observer = new MutationObserver(() => { state.leaked ||= contains(); });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    return () => { observer.disconnect(); return state.leaked || contains(); };
  }, marker);
}

// 第二个标签页先真正读到 A 的文档，等主标签页切换到 B 再交付。允许浏览器主动中止旧请求。
async function switchAccount({ page, origin, logout, other, privateMarker }, path, url) {
  const tab = await page.context().newPage();
  const captured = Promise.withResolvers(), release = Promise.withResolvers(), done = Promise.withResolvers();
  const timeout = setTimeout(() => {
    captured.reject(new Error('Missing owner document request'));
    done.resolve(new Error('Delayed owner request was not released'));
  }, 30000);
  await tab.route(origin + path, async route => {
    try {
      const response = await route.fetch({ timeout: 10000 });
      assert.equal(response.status(), 200);
      assert((await response.text()).includes(privateMarker));
      captured.resolve();
      await release.promise;
      await route.fulfill({ response });
    } catch (e) {
      captured.reject(e);
      if (!route.request().failure()) done.resolve(e);
    } finally {
      done.resolve();
    }
  }, { times: 1 });
  try {
    await Promise.all([tab.goto(url), captured.promise]);
    await logout();
    await tab.waitForURL('**/login');
    await other.login();
    await menu(page, other.username).waitFor();
    const watchers = await Promise.all([tab, page].map(target => watchPrivateData(target, privateMarker)));
    release.resolve();
    const failure = await done.promise;
    if (failure) throw failure;
    for (const watcher of watchers) {
      assert.equal(await watcher.evaluate(async inspect => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return inspect();
      }), false);
      await watcher.dispose();
    }
  } finally {
    clearTimeout(timeout);
    release.resolve();
    await tab.close();
  }
}

export async function isolation(ctx) {
  const { page, origin, api, token, login, other, check, privateMarker: marker } = ctx;
  const job = await api('/api/target-jobs', 'POST', {
    title: 'Java 后端实习生', company: '验收实验室', jdText: marker + ' 负责数据库事务与并发控制。', requirements: [], revision: 0,
  });
  const profile = await api('/api/resumes', 'POST', {
    ownerName: '合成候选人', targetRole: job.title, summary: marker + ' 处理库存预占。', skills: ['Java'],
    educationExperiences: [], projectExperiences: ['订单事务回滚'], internshipExperiences: [], certificates: [], templateKey: 'classic',
  });
  const doc = await api(documents, 'POST', { title: '个人事务笔记', content: marker + ' 订单写入前检查唯一键，数据库事务控制库存预占。' });
  const qa = await api(answers, 'POST', { question: marker, documentIds: [doc.id] });
  assert(qa.historyId && qa.claims[0].citations[0].documentId === doc.id);
  let session = await startInterview(origin, token, {
    targetRole: 'Java 后端数据库训练', trainingTopic: 'DATABASE', totalRounds: 3, experienceMode: 'FORMAL',
  });
  for (let i = 1; i <= 3; i++) {
    session = await answerInterview(origin, token, session.sessionId, {
      requestId: randomUUID(), expectedTurn: i, answer: marker + ' 第' + i + '轮，我先查询业务号，再尝试提交订单。',
    });
  }
  assert.equal(session.state, 'FINISHED');
  const task = await api(tasks, 'POST', { sourceSessionId: session.sessionId, sourceRound: session.agent.evaluations[0].round });
  const view = '/api/interviews/sessions/' + session.sessionId, docPath = documents + '/' + doc.id;
  const runPath = '/api/interview-runs/' + (await api(view + '/runs'))[0].runId;
  const resume = '/api/resumes/' + profile.id;
  const sessionUrl = origin + '/interview?sessionId=' + session.sessionId, docUrl = origin + '/knowledge?document=' + doc.id;
  await page.goto(sessionUrl);
  await page.getByRole('button', { name: '查看能力复盘', exact: true }).click();
  await page.getByLabel('面试能力复盘', { exact: true }).waitFor();
  await page.locator('div[aria-live="polite"] article').filter({ hasText: marker }).first().waitFor();
  await switchAccount(ctx, docPath, docUrl);
  check('5 · 双标签页切换账号，延迟 A 的真实文档响应至 B 登录后释放或取消，页面和输入框无旧正文');

  const reads = ['/api/target-jobs/' + job.id, resume, resume + '/versions', view, view + '/runs',
    runPath, runPath + '/steps', docPath, docPath + '/versions/1', answers + '/' + qa.historyId];
  // 同一 URL 先由 A 正向读取，防止拼错路径误判为隔离成功。
  for (const path of reads) assert(await api(path));
  const forbidden = async (path, body) => {
    const res = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + other.token, 'Content-Type': 'application/json' },
    });
    assert.equal(res.status, 404, path + ' returned ' + res.status);
    const text = await res.text();
    assert(!text.includes(marker) && !text.includes(token) && !text.includes(other.token));
    assert.doesNotMatch(text, /(?:[a-z]:[\\/]|\/app\/|\.runtime|Bearer )/i);
  };
  for (const path of reads) await forbidden(path);
  await forbidden(runPath + '/events?afterSeq=0');
  await forbidden(tasks + '/' + task.id + '/status', { action: 'PAUSE' });
  await forbidden(answers, { question: '订单如何写入', documentIds: [doc.id] });
  assert.deepEqual(await other.api('/api/resumes'), []);
  assert.deepEqual(await other.api('/api/knowledge/search?query=' + marker), []);
  for (const path of [tasks, documents, answers]) assert.equal((await other.api(path)).total, 0);
  check('5 · B 不能读 A 的岗位、简历与版本、面试与报告、任务流、资料与问答，不能暂停训练或指定 A 的文档提问');

  for (const [url, path] of [[sessionUrl, view], [docUrl, docPath]]) {
    const response = page.waitForResponse(r => r.url() === origin + path);
    await page.goto(url);
    assert.equal((await response).status(), 404);
    await menu(page, other.username).waitFor();
    assert(!(await page.locator('body').textContent()).includes(marker));
  }
  await other.logout();
  await login();
  await page.goto(sessionUrl);
  await menu(page, ctx.username).waitFor();
  await page.locator('div[aria-live="polite"] article').filter({ hasText: marker }).first().waitFor();
  assert.equal((await api(tasks)).items.find(item => item.id === task.id).status, task.status);
  assert.equal((await api(docPath)).content, doc.content);
  check('5 · B 打开 A 的面试和文档链接均为 404，切回 A 可读取原回答，训练状态及文档正文未改变');
}
