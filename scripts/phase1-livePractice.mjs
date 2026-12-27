// 每次都从空浏览器上下文和新演示空间开始。Mock 负责跑流程，换题结果只核对冻结的合成预标。
import assert from 'node:assert/strict';

const button = (root, name) => root.getByRole('button', { name, exact: typeof name === 'string' });
const editor = page => page.getByLabel('面试回答', { exact: true });
const opening = session => session.turns.find(t => t.speaker === 'interviewer').content;
const answers = session => session.turns.filter(t => t.speaker === 'user').map(t => t.content);
const elapsed = start => Math.round(performance.now() - start);

async function openJobs(page) {
  const narrow = page.viewportSize().width < 768;
  if (narrow) await button(page, '展开导航').click();
  // 动画开始时链接可能尚未可见。等菜单恢复到展开模式，再按实际展开状态操作。
  if (narrow) await page.locator('.ant-menu-inline').first().waitFor();
  const materials = page.getByRole('menuitem', { name: '求职材料' });
  if (await materials.getAttribute('aria-expanded') === 'false') await materials.click();
  await page.getByRole('link', { name: '目标岗位', exact: true }).click();
  await page.waitForURL('**/target-jobs');
  if (narrow) await button(page, '收起导航').click();
}

async function start(page, focus) {
  const card = page.locator('article').filter({ has: page.locator('strong').filter({ hasText: focus }) });
  await card.getByRole('link', { name: '以此为首问' }).press('Enter');
  await page.waitForURL(u => u.searchParams.has('targetRequirementId'));
  const params = new URL(page.url()).searchParams;
  await page.getByRole('combobox', { name: '首问重点' }).waitFor({ state: 'attached' });
  await page.locator('#interview-rounds').press('ArrowDown');
  await page.locator('.ant-select-item-option-content').getByText('3 轮', { exact: true }).click();
  const begin = performance.now();
  await button(page, '开始模拟面试').press('Enter');
  await editor(page).waitFor();
  return { params, waitMs: elapsed(begin) };
}

async function submit(page, content, round) {
  await editor(page).fill(content);
  await editor(page).press('Enter');
  await page.locator('[aria-label="回答进度"][aria-valuenow="' + round + '"]').waitFor();
}

async function finish(page, session, texts) {
  for (const [i, answer] of texts.entries()) await submit(page, answer, i + 1);
  await page.getByText('面试结束', { exact: true }).waitFor();
  const result = await session();
  assert.equal(result.state, 'FINISHED');
  assert.equal(result.agent.evaluations.length, 3);
  assert.deepEqual(answers(result), texts);
  return result;
}

async function checkWidth(section) {
  assert(await section.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Review clipped horizontally');
}

function checkFocus(session, params, focus) {
  const { targetJobSnapshot: job, targetRequirementId } = session.preparation;
  assert.equal(job.id, params.get('targetJobId'));
  assert.equal(String(job.revision), params.get('targetJobRevision'));
  assert.equal(targetRequirementId, params.get('targetRequirementId'));
  const selected = job.requirements.find(r => r.id === targetRequirementId);
  assert(selected.text.includes(focus) && opening(session).includes(selected.text));
}

export async function livePractice({ page, origin, sample, secrets, check }) {
  const narrow = ['M', 'P', 'R'].includes(sample.id);
  if (narrow) await page.setViewportSize({ width: 390, height: 844 });
  const metrics = { id: sample.id, width: page.viewportSize().width, externalHints: false, injected: [] };
  let stage = '演示登录';
  try {
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + '/login');
    const begin = performance.now();
    await button(page, '进入独立演示空间').click();
    await page.waitForURL('**/interview');
    await button(page, '账号菜单').waitFor();
    const token = await page.evaluate(() => localStorage.getItem('token'));
    assert(token);
    secrets.push(token);
    const session = async () => {
      const id = new URL(page.url()).searchParams.get('sessionId');
      assert(id);
      const response = await page.request.get(origin + '/api/interviews/sessions/' + id, {
        headers: { Authorization: 'Bearer ' + token }, maxRedirects: 0,
      });
      assert.equal(response.status(), 200);
      const { data } = await response.json();
      assert.equal(data.agent.executionMode, 'mock');
      return data;
    };

    stage = '岗位与简历';
    await openJobs(page);
    const job = page.locator('article').filter({ hasText: sample.job });
    await button(job, /查看要求与简历证据/).click();
    // 只打断本页第一次简历核对。确认出错后，必须通过界面的按钮恢复。
    if (sample.id === 'M') {
      await page.route('**/api/target-jobs/*/analysis', route => route.fulfill({
        status: 503, json: { success: false, message: '模拟核对暂不可用' },
      }), { times: 1 });
    }
    await page.locator('.ant-select').filter({ has: page.locator('#target-resume') }).click();
    await page.locator('.ant-select-item-option-content').filter({ hasText: sample.resume }).click();
    if (sample.id === 'M') {
      await page.getByRole('alert').filter({ hasText: '模拟核对暂不可用' }).waitFor();
      await button(page, '重新核对').press('Enter');
      metrics.injected.push('analysis503');
    }
    await page.getByText(/岗位修订 .*简历修订/).waitFor();
    stage = '岗位首问';
    const prepared = await start(page, sample.focus);
    metrics.openMs = elapsed(begin);
    metrics.startWaitMs = prepared.waitMs;
    const initial = await session();
    checkFocus(initial, prepared.params, sample.focus);
    assert.equal(String(initial.resumeId), prepared.params.get('resumeId'));
    assert.equal(String(initial.resumeRevision), prepared.params.get('resumeRevision'));
    stage = '首场与原话';
    const finished = await finish(page, session, [sample.prior, ...sample.followups]);
    await page.reload();
    await button(page, '查看能力复盘').press('Enter');
    const priority = page.getByRole('region', { name: '优先练习', exact: true });
    const quote = await priority.locator('blockquote').innerText();
    const evidence = finished.agent.evaluations.find(e => e.decision.evidence === quote);
    assert(evidence && quote === sample.prior && answers(finished)[evidence.round - 1] === quote);
    assert.equal(evidence.round, 1, '换题依据必须对应预设的岗位首答');
    assert((await priority.innerText()).includes(evidence.decision.gap));
    assert((await priority.innerText()).includes(evidence.decision.practice));
    await checkWidth(priority);
    metrics.sourceRound = evidence.round;

    stage = '从同轮缺口复练';
    await button(priority, /先练这一项/).press('Enter');
    await editor(page).waitFor();
    const retry = await session();
    const original = retry.agent.training.retry;
    assert.equal(original.sourceSessionId, finished.sessionId);
    assert.equal(original.sourceRound, evidence.round);
    assert.equal(original.competencyId, evidence.competencyId);
    assert.equal(original.answer, quote);
    assert.equal(original.question, opening(initial));
    assert.equal(original.gap, evidence.decision.gap);
    assert(opening(retry).includes(original.gap));
    await finish(page, session, [quote, ...sample.retry]);
    const comparison = page.getByRole('region', { name: '复练前后对照', exact: true });
    await comparison.getByText(/这句在原回答中已经出现/).waitFor();
    await comparison.getByText(/若与原说法冲突/).first().waitFor();
    assert.deepEqual(await comparison.locator('blockquote').allTextContents(), [quote, quote, ...sample.retry]);
    await checkWidth(comparison);
    metrics.retryMs = elapsed(begin);
    await comparison.getByRole('link', { name: '打开原会话' }).press('Enter');
    await page.waitForURL(u => u.searchParams.get('sessionId') === finished.sessionId);
    const link = page.getByLabel('关联复练记录').getByRole('link', { name: /查看复练与对照/ });
    assert.equal(new URL(await link.getAttribute('href'), origin).searchParams.get('sessionId'), retry.sessionId);

    stage = '隔离的新题';
    await openJobs(page);
    await button(page, '添加目标岗位').click();
    await page.getByLabel('岗位名称', { exact: true }).fill('Java 后端开发实习生');
    await page.getByLabel('粘贴完整 JD', { exact: true }).fill(sample.question);
    await button(page, '从 JD 提取要求').click();
    await page.getByLabel('要求内容', { exact: true }).first().waitFor();
    await button(page, '保存目标岗位').click();
    const transfer = await start(page, sample.question);
    const fresh = await session();
    checkFocus(fresh, transfer.params, sample.question);
    assert.notEqual(fresh.preparation.targetJobSnapshot.id, initial.preparation.targetJobSnapshot.id);
    assert(!fresh.resumeId && !fresh.agent.training && answers(fresh).length === 0);
    const presentation = JSON.stringify(fresh) + await page.locator('body').innerText();
    for (const hidden of [sample.prior, ...sample.retry, sample.rule, sample.gap, sample.answer].filter(Boolean))
      assert(!presentation.includes(hidden), '新题首答前显示了原答、练习内容、预标依据或预设答案');
    stage = '新题首答';
    if (sample.answer !== null) {
      await submit(page, sample.answer, 1);
      await page.reload();
      await editor(page).waitFor();
    }
    const saved = await session();
    assert.equal(saved.sessionId, fresh.sessionId);
    assert.deepEqual(answers(saved), sample.answer === null ? [] : [sample.answer]);
    assert.equal(saved.agent.evaluations.length, sample.answer === null ? 0 : 1);
    if (sample.answer !== null) {
      assert.equal(saved.agent.evaluations[0].decision.evidence, sample.answer);
      assert.equal(sample.answer === quote, sample.expected === 'REPEATED');
    }
    metrics.totalMs = elapsed(begin);
    metrics.savedAnswers = answers(saved).length;
    metrics.prelabel = sample.expected;
    check('合成复练 ' + JSON.stringify(metrics));
  } catch (error) {
    console.error('[livePractice] 卡点 ' + stage + ' ' + JSON.stringify(metrics));
    throw error;
  }
}
