// 模拟已获授权的选择列表和规划提交。所有 API 都由本地夹具接管，无模型请求。
import assert from 'node:assert/strict';
import { verifyGoalScenario } from './verify-goals-browser.mjs';

await verifyGoalScenario({
  setup: () => () => undefined,
  async run({ page, goal, checks }) {
    const ok = (route, data) => route.fulfill({ json: { success: true, data } });
    const fail = route => route.fulfill({ status: 503, json: { success: false, message: '合成断线' } });
    const questions = Array.from({ length: 102 }, (_, n) => ({
      id: 'q-' + n, title: '合成题目 ' + (n + 1), competencyId: n === 101 ? 'foundation' : goal.competencyId,
    }));
    let failQuestions = true, failObservations = true, revision = 1, enabled = true;
    let planned = 0;
    await page.route(/\/api\/questions(?:\?|\/by-competency\/)/, route => {
      const url = new URL(route.request().url());
      const pageNo = Number(url.searchParams.get('page'));
      const size = Number(url.searchParams.get('size'));
      if (pageNo === 2 && failQuestions) { failQuestions = false; return fail(route); }
      const scoped = url.pathname.endsWith('/by-competency/' + goal.competencyId);
      const rows = questions.filter(q => (!scoped || q.competencyId === goal.competencyId)
        && q.title.includes(url.searchParams.get('keyword') || ''));
      return ok(route, { items: rows.slice((pageNo - 1) * size, pageNo * size), page: pageNo, size, total: rows.length });
    });
    const observations = Array.from({ length: 21 }, (_, n) => ({
      id: String(n + 1).padStart(64, '0'), sourceRound: n + 1, sourceSessionId: 'session-' + (n + 1),
      dimension: 'RESPONSIBILITY', observation: 'OBSERVED',
    }));
    await page.route('**/api/learning/observations/goal-options**', route => {
      const params = new URL(route.request().url()).searchParams;
      assert.equal(params.get('competencyId'), goal.competencyId);
      const start = (Number(params.get('page')) - 1) * 20;
      if (start && failObservations) { failObservations = false; return fail(route); }
      return ok(route, { preferences: { revision, personalizationEnabled: enabled },
        items: enabled ? observations.slice(start, start + 20) : [], hasMore: enabled && start + 20 < observations.length });
    });
    await page.route('**/plan-commands', route => {
      planned++;
      assert.deepEqual(route.request().postDataJSON().observationIds, [observations[0].id, observations[20].id]);
      return ok(route, { id: 'synthetic-goal-run', status: 'ACCEPTED' });
    });
    const button = name => page.getByRole('button', { name, exact: true });
    const select = async (label, item) => {
      await page.getByRole('combobox', { name: label }).click();
      await page.getByText(item, { exact: true }).click();
      await page.keyboard.press('Escape');
    };
    await button('新建目标').click();
    const picker = '允许练习的题目';
    await select(picker, '合成题目 1');
    await button('下一页题目').click();
    await button('重试加载题目').click();
    await select(picker, '合成题目 101');
    const form = page.getByLabel('设置训练目标', { exact: true });
    await form.getByText('合成题目 1', { exact: true }).waitFor();
    await form.getByText('合成题目 101', { exact: true }).waitFor();
    await page.getByRole('combobox', { name: picker }).fill('合成题目 77');
    await page.locator('.ant-select-item-option-content').filter({ hasText: /^合成题目 77$/ }).waitFor();
    await page.keyboard.press('Escape');
    checks.push('102 道题跨页保留标签，按能力和关键词搜索，第二页失败后可重试');
    await button('收起表单').click();
    const memory = '为' + goal.title + '选择学习观察';
    await select(memory, '职责 · 第 1 轮 · 待复核观察');
    await button('下一页观察').click();
    await button('重试加载观察').click();
    await select(memory, '职责 · 第 21 轮 · 待复核观察');
    const sources = page.getByRole('link', { name: /查看来源会话/ });
    assert.equal(await sources.count(), 2);
    assert.equal(await sources.nth(1).getAttribute('href'), '/interview?sessionId=session-21');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('.ant-layout-sider-collapsed');
    assert.equal(await page.getByLabel('训练目标与确认计划', { exact: true })
      .evaluate(element => element.scrollWidth <= element.clientWidth), true);
    checks.push('390px 页面在跨页选中两条观察后无横向溢出');
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/learning/goals')), button('提出训练草稿').click()]);
    await sources.first().waitFor();
    assert.equal(planned, 1);
    checks.push('21 条观察跨页选择、失败重试、定位原会话，只提交选中的两个编号');
    revision++;
    observations.pop();
    await button('提出训练草稿').click();
    await page.getByText(/本次未提交规划/).waitFor();
    assert.equal(await sources.count(), 0);
    assert.equal(planned, 1);
    enabled = false;
    await button('刷新目标').click();
    await page.getByRole('combobox', { name: memory }).click();
    await page.getByText('在学习观察中开启个性化后可选择来源').waitFor();
    assert.equal(await page.getByRole('combobox', { name: memory }).isDisabled(), true);
    checks.push('观察修订变化后清除旧选择，不发起规划，关闭授权后不可选');
  },
});
