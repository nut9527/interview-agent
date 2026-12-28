import assert from 'node:assert/strict';
import { saveMaterials } from './phase1-interview.mjs';

// 只经合成账号在页面选择要求，按服务端冻结的版本核对首问、优先练习及重复证据。
export async function focus({ page, origin, api, check }) {
  const { job, resume } = await saveMaterials(page, origin,
    '负责 Java 订单服务，要求熟悉 MySQL 事务和并发控制。\n负责 RocketMQ 重投和幂等核对。',
    '读过 MySQL、RocketMQ 的介绍，没有独立处理过生产故障。', undefined, true);
  await page.waitForURL(u => u.searchParams.has('targetRequirementId'));
  const params = new URL(page.url()).searchParams;
  assert.equal(params.get('targetJobId'), job.id);
  assert.equal(params.get('targetJobRevision'), String(job.revision));
  assert.equal(params.get('resumeId'), String(resume.id));
  const chosen = job.requirements.find(r => r.id === params.get('targetRequirementId'));
  assert(chosen);
  await page.getByRole('combobox', { name: '首问重点' }).waitFor({ state: 'attached' });
  await page.locator('.ant-select').filter({ has: page.locator('#interview-rounds') }).click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: /^3 轮/ }).click();
  await page.getByRole('button', { name: '开始模拟面试', exact: true }).click();
  const editor = page.getByLabel('面试回答', { exact: true });
  await editor.waitFor();
  const session = () => api('/api/interviews/sessions/' + new URL(page.url()).searchParams.get('sessionId'));
  const started = await session();
  assert.equal(started.preparation.targetRequirementId, chosen.id);
  assert.equal(started.preparation.targetJobSnapshot.revision, job.revision);
  assert.equal(started.resumeRevision, resume.revision);
  const question = started.turns.find(t => t.speaker === 'interviewer').content;
  assert.ok(question.includes(chosen.text));
  check('从岗位要求选首问，岗位修订、简历修订与服务端问题一致');
  const send = async (answer, n) => {
    await editor.fill(answer);
    await page.getByRole('button', { name: /提交回答/ }).click();
    await page.locator('[aria-label="回答进度"][aria-valuenow="' + n + '"]').waitFor();
  };
  const texts = ['我只做过本地订单实验。', '我重放了两次请求，对照了订单数量。', '我还没有验证并发写入。'];
  for (const [i, t] of texts.entries()) await send(t, i + 1);
  await page.getByText('面试结束', { exact: true }).waitFor();
  await page.reload();
  const review = page.getByRole('region', { name: '岗位要求核对' });
  await review.getByText('第 1 轮已提问，查看原题', { exact: true }).click();
  await review.getByText(question, { exact: true }).waitFor();
  await review.getByText(/未提及的经验保留为未知/).waitFor();
  if (job.requirements.length > 1) await review.getByText(/未逐项核对/).waitFor();
  await page.getByRole('button', { name: '查看能力复盘', exact: true }).click();
  const priority = page.getByRole('region', { name: '优先练习', exact: true });
  const quote = await priority.locator('blockquote').innerText();
  const completed = await session();
  const item = completed.agent.evaluations.find(e => e.decision.evidence === quote);
  assert.ok(item && texts[item.round - 1].includes(quote));
  assert.ok((await priority.innerText()).includes(item.decision.gap));
  assert.ok((await priority.innerText()).includes(item.decision.practice));
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await priority.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await priority.getByRole('button', { name: /先练这一项/ }).click();
  await editor.waitFor();
  const practice = await session();
  assert.equal(practice.agent.training.retry.sourceRound, item.round);
  assert.equal(practice.agent.training.retry.sourceSessionId, completed.sessionId);
  assert.ok(practice.turns.some(t => t.content.includes(item.decision.gap)));
  check('刷新能核对原题与尚未核对项，窄屏优先练习关联原话并承接对应缺口');
  for (const [i, t] of [quote, '使用两个事务并发修改同一订单，记录更新行数。', '其中一个写入被拒绝，还没验证网络中断。'].entries()) {
    await send(t, i + 1);
  }
  await page.getByText('面试结束', { exact: true }).waitFor();
  const comparison = page.getByRole('region', { name: '复练前后对照' });
  await comparison.getByText(/这句在原回答中已经出现/).waitFor();
  await comparison.getByText(/核对这句是否回答了原缺口/).first().waitFor();
  check('前后对照识别原话复述，提示核对新证据，不自动判定能力达标');
}
