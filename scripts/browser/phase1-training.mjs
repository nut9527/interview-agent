import assert from 'node:assert/strict';
import { startInterview } from '../interview-run-client.mjs';

// 用不同原话区分各轮，防止只匹配到相同能力名、占位文案或另一轮的证据。
const trace = '我负责订单入库，先按业务号查询是否已写入，再尝试提交订单。'
  + '当时还会检查是否已有处理中的请求，客户端通过轮询获取最新状态，发现失败后再重试。'
  + '我在本地用两组独立的订单进行测试，记录每次查询的时间、业务号、请求号、接口返回和事务是否提交，'
  + '并比较最终状态与业务预期是否一致。以下重复相同的记录步骤，确认第二次执行结果，核实库存记录和订单数量均符合预期。';
const original = [
  trace + '\n' + trace + '\n第一轮没有覆盖并发场景。',
  '两个线程可能同时读取到空结果，我用订单号唯一索引防止重复写入。',
  '提交之后网络断开，我按业务号重新查询落库状态，避免同一订单被重复创建。'
    + '为了区分请求未到达和提交结果未知，我跟踪每次重试的请求号，记录客户端是否收到回执，以及服务端到底提交了多少次。'
    + '测试时用两个连接并发写入同一个业务号，先阻塞其中一个事务，依次模拟首个事务提交、回滚和写入完成但响应丢失。'
    + '每种情况都检查返回的订单号和库存扣减次数，并对照数据库的唯一索引和事务记录。'
    + '本次验证仍有局限，我暂时没有模拟主从延迟。',
];
const practice = [
  '复练时我准备了两个数据库连接，用并发屏障控制两个事务的写入顺序。',
  '我让首个事务回滚，验证另一个事务能成功提交，并按订单号检查最终行数。',
  '我在提交后断开网络，通过同一请求号从主库核对状态，验证重复请求返回已有结果。',
];

export async function finishAndPractice({ page, origin, api, check }, sessionId, responses, submitted = 0) {
  const tasks = '/api/interviews/training-tasks';
  const session = id => api('/api/interviews/sessions/' + id);
  const answer = page.getByLabel('面试回答', { exact: true });
  const planLink = page.getByRole('link', { name: '个人训练计划', exact: true });
  const plan = page.getByLabel('个人训练计划', { exact: true }).and(page.locator('section'));
  async function finish(id, answers, offset = 0) {
    for (const [i, text] of answers.entries()) {
      if (i < offset) continue;
      await answer.fill(text);
      await page.getByRole('button', { name: /提交回答/ }).click();
      await page.locator('[aria-label="回答进度"][aria-valuenow="' + (i + 1) + '"]').waitFor();
    }
    await page.getByText('面试结束', { exact: true }).waitFor();
    const result = await session(id);
    assert.equal(result.state, 'FINISHED');
    assert.equal(result.agent.evaluations.length, answers.length);
    assert.deepEqual(result.turns.filter(t => t.speaker === 'user').map(t => t.content), answers);
    return result;
  }
  await answer.waitFor();
  assert.equal(await page.getByLabel('面试能力复盘').count(), 0);
  const finished = await finish(sessionId, responses, submitted);
  await page.getByRole('button', { name: '查看能力复盘', exact: true }).click();
  const report = page.getByLabel('面试能力复盘', { exact: true });
  await report.getByText(/展开逐轮评估与追问依据/).click();
  for (const review of finished.agent.evaluations) {
    const text = responses[review.round - 1], quote = review.decision.evidence;
    assert.ok(quote && text.includes(quote));
    await page.locator('div[aria-live="polite"] article').getByText(text, { exact: true }).first().waitFor();
    const row = report.locator('details > article').filter({ hasText: '第 ' + review.round + ' 轮 ·' });
    await row.locator('blockquote').filter({ hasText: quote }).first().waitFor();
  }
  check('3 · 完成 ' + responses.length + ' 轮面试，核对逐轮评价引文及已保存的原回答');

  const resources = page.getByLabel('薄弱点关联资料', { exact: true });
  const add = resources.getByRole('button', { name: '将此能力加入计划', exact: true }).first();
  async function addTask() {
    const response = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === tasks);
    await add.click();
    const result = await response;
    assert.ok(result.ok(), '未成功写入个人训练任务');
    return (await result.json()).data;
  }
  const task = await addTask(), taskId = task.id;
  assert.equal(task.sourceSessionId, sessionId);
  const source = finished.agent.evaluations.find(e => e.round === task.sourceRound);
  assert.ok(source);
  assert.equal(task.gap, source.decision.gap);
  assert.equal((await addTask()).id, taskId);
  assert.equal((await api(tasks)).items.filter(x => x.id === taskId).length, 1);
  await planLink.click();
  const item = plan.locator('article').filter({ hasText: task.gap });
  await item.getByRole('button', { name: '开始练习', exact: true }).click();
  await answer.waitFor();
  const active = (await api(tasks)).items.find(x => x.id === taskId);
  const retryId = active.activeSessionId;
  assert.ok(retryId && retryId !== sessionId);
  assert.equal(active.status, 'ACTIVE');
  const retry = await session(retryId);
  const target = retry.agent.training.retry;
  assert.equal(target.sourceSessionId, sessionId);
  assert.equal(target.sourceRound, task.sourceRound);
  assert.equal(target.competencyId, source.competencyId);
  assert.equal(target.gap, task.gap);
  assert.equal(target.answer, responses[task.sourceRound - 1]);
  assert.ok(retry.turns.some(t => t.content.includes(target.gap)));
  check('从复盘缺口创建训练任务，重复添加仍为同一任务，复练首问使用原缺口');

  const completed = await finish(retryId, practice);
  assert.ok(completed.agent.evaluations.every(e => e.competencyId === source.competencyId));
  await planLink.click();
  await item.getByText('已完成', { exact: true }).waitFor();
  await item.getByText(/实际完成 3 \/ 3 轮回答/).waitFor();
  await item.getByRole('button', { name: '查看复练结果', exact: true }).click();
  const comparison = page.getByLabel('复练前后对照', { exact: true });
  for (const text of [target.answer, ...practice]) {
    await comparison.locator('p').filter({ hasText: text }).first().waitFor();
  }
  await comparison.getByRole('link', { name: '打开原会话', exact: true }).click();
  const link = page.getByLabel('关联复练记录').getByRole('link', { name: /查看复练与对照/ });
  assert.equal(new URL(await link.getAttribute('href'), origin).searchParams.get('sessionId'), retryId);
  check('任务按 3 次真实提交完成，前后对照包含原回答和每轮复练回答，原场次可追溯复练');
  return { task, target, source, finished, completed, report };
}

export async function training(ctx) {
  const { page, origin, token, check } = ctx;
  const { sessionId } = await startInterview(origin, token, {
    targetRole: 'Java 后端数据库训练', trainingTopic: 'DATABASE', totalRounds: 3, experienceMode: 'FORMAL',
  });
  await page.goto(origin + '/interview?sessionId=' + sessionId);
  const { task, target, source, finished, report } = await finishAndPractice(ctx, sessionId, original);

  // 回到原复盘后，能力卡上的短引文不能代替完整原话，尤其不能丢失最后的限制说明。
  assert.equal(task.sourceRound, 3);
  assert.ok(source.decision.evidence.length < target.answer.length);
  await report.getByRole('heading', { name: '回答证据与练习建议' }).waitFor();
  async function verifySource(round) {
    const toggle = report.getByText('核对第 ' + round + ' 轮完整回答', { exact: true });
    assert.equal(await toggle.count(), 1, '每条长回答应有唯一的原话核对入口');
    await toggle.click();
    const full = toggle.locator('..').locator('pre');
    await full.waitFor();
    assert.equal(await full.textContent(), original[round - 1]);
    assert.equal(await full.locator('mark').count(), 0, '无偏移信息的摘录不能推测高亮位置');
  }
  await verifySource(3);
  await report.getByText(/展开逐轮评估与追问依据/).click();
  const firstQuote = finished.agent.evaluations[0].decision.evidence;
  assert.notEqual(original[0].indexOf(firstQuote), original[0].lastIndexOf(firstQuote));
  await verifySource(1);
  assert.equal(await report.getByText('核对第 2 轮完整回答', { exact: true }).count(), 0);
  check('能力卡和逐轮复盘均可核对长回答，重复引文不猜测高亮，短回答不重复显示全文');
}
