// 生产界面回放隔离 MySQL 测试导出，不调用模型或业务数据库。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { verifyGoalScenario } from './verify-goals-browser.mjs';

function setupCompletion(goal, checks) {
  goal.criteriaRevision = 1; goal.revision = 1;
  goal.dimensions = ['CAUSAL_EXPLANATION', 'RESPONSIBILITY'];
  let sequence = 0;
  return (pathname, req) => {
    if (pathname === '/api/learning/observations') return { observations: [{ id: 'b'.repeat(64), status: 'ACTIVE', executionMode: 'deepseek', competencyId: goal.competencyId, dimension: 'CAUSAL_EXPLANATION', sourceRound: 1, fact: { observation: 'NOT_OBSERVED' } }], preferences: { personalizationEnabled: true, revision: 1 } };
    if (pathname.endsWith('/criteria')) {
      const body = req.postDataJSON(); assert.equal(body.confirmed, true); assert.equal(body.expectedRevision, goal.revision);
      goal.revision++; goal.criteriaRevision++; goal.requiredScenarios = body.requiredScenarios; goal.dimensions = body.dimensions;
      goal.completionCriterion = '在至少两个不同场景核对因果解释、方案权衡与职责；须本人逐场复核，不代表专业能力认证。';
      goal.plans.forEach(p => { p.status = 'SUPERSEDED'; });
      checks.push('criteria require explicit consent and invalidate old drafts'); return goal;
    }
    if (pathname.endsWith('/complete')) {
      const body = req.postDataJSON(); assert.equal(body.confirmed, true); assert.equal(body.expectedRevision, goal.revision);
      assert.equal(body.evidenceHash, 'a'.repeat(64)); assert.ok(body.reviewNote.length > 5);
      goal.status = 'ACHIEVED'; goal.revision++;
      checks.push('completion binds consent, current revision, source digest and review note'); return goal;
    }
    if (pathname.endsWith('/plan-commands')) {
      assert.deepEqual(req.postDataJSON().observationIds, ['b'.repeat(64)]);
      const previous = goal.plans[0];
      goal.plans.unshift({ ...structuredClone(previous), id: 'proposed-plan-' + ++sequence, revision: 1, status: 'PENDING_CONFIRMATION', taskIds: [], observationRefs: [{ id: 'b'.repeat(64), revision: 1, sourceSessionId: 'synthetic-history', sourceVersion: 'v1' }] });
      goal.reservedRuns++;
      checks.push('goal planning pins explicitly selected observation IDs and exposes source link');
      return { id: 'synthetic-goal-run', status: 'ACCEPTED', error: null };
    }
    if (pathname.endsWith('/review')) return { outcome: 'AWAITING_HUMAN_REVIEW', validScenarios: 2, requiredScenarios: 2,
      evidenceHash: 'a'.repeat(64), goalRevision: goal.revision, criteriaRevision: goal.criteriaRevision, dimensions: goal.dimensions,
      results: [{ sessionId: 'synthetic-s1', limitation: '合成真实模式结构记录；不代表专业验收' }, { sessionId: 'synthetic-s2', limitation: '请核对原回答' }], limitation: '本人确认只记录训练目标完成，不替代独立专业验收。' };
  };
}

async function checkCompletion({ page, goal, evidence, checks }) {
  await page.getByRole('button', { name: '修改完成标准' }).click();
  assert.equal(await page.getByRole('button', { name: '确认并保存新标准' }).isEnabled(), false);
  await page.getByText('方案权衡', { exact: true }).click();
  await page.waitForFunction(() => document.querySelector('input[value="TRADEOFFS"]')?.checked);
  await page.getByRole('checkbox', { name: '我确认这些是本次训练的完成条件，结束时仍须逐场复核。' }).check();
  await page.getByRole('button', { name: '确认并保存新标准' }).click();
  await page.getByText('已被替代', { exact: true }).waitFor();
  await page.reload(); await page.getByText('已被替代', { exact: true }).waitFor();
  checks.push('reload preserves confirmed criteria and superseded draft');
  await page.getByRole('combobox', { name: `为${goal.title}选择学习观察` }).click();
  await page.getByText('因果解释 · 第 1 轮 · 尚未充分观察', { exact: true }).click();
  await page.getByRole('button', { name: '提出训练草稿' }).click();
  await page.getByRole('link', { name: '查看原场次 · 观察修订 1' }).waitFor();
  await page.getByRole('button', { name: '拒绝草稿' }).click();
  await page.getByText('已拒绝', { exact: true }).waitFor();
  await page.getByRole('button', { name: '核对跨场证据' }).click();
  await page.getByText('有效场景 2 / 2 · 等待本人核对').waitFor();
  const complete = page.getByRole('button', { name: '确认训练目标完成' });
  assert.equal(await complete.isEnabled(), false);
  await page.getByRole('textbox', { name: '逐场复核记录' }).fill('逐场检查了原回答、反例与限制；本次仅确认训练目标完成。');
  assert.equal(await complete.isEnabled(), false);
  await page.getByRole('checkbox', { name: '我已核对各场原回答及结论，确认本次训练目标完成；这不是独立专业认证。' }).check();
  await page.screenshot({ path: join(evidence, 'goal-completion-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForSelector('.ant-layout-sider-collapsed');
  await page.waitForFunction(() => document.querySelector('.ant-layout-sider').getBoundingClientRect().width <= 65);
  assert.equal(await page.getByLabel('训练目标与确认计划', { exact: true }).evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await page.getByText('有效场景 2 / 2 · 等待本人核对').evaluate(element => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: join(evidence, 'goal-completion-mobile.png'), fullPage: true });
  checks.push('390px viewport has no horizontal overflow');
  await complete.click(); await page.getByText('已达成', { exact: true }).waitFor();
  await page.reload(); await page.getByText('已达成', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '提出训练草稿' }).count(), 0);
  checks.push('confirmed state survives reload and stops new planning');
}

await verifyGoalScenario({
  setup: setupCompletion, run: checkCompletion,
  report: 'goal-completion-browser.json', transport: 'intercepted synthetic fixture, not live API or semantic review',
});
