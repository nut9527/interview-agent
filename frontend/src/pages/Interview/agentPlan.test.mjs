import test from 'node:test';
import assert from 'node:assert/strict';
import { orderedAgentPlan } from './agentPlan.ts';
import { compareEvidence, hasGroundedGap, practicePriorities } from './practiceFocus.ts';

test('优先练习只使用当前轮可定位的引文，同级沿用提问顺序', () => {
  const item = (round, level, evidence, gap = '还要说明时序') => ({
    evaluation: { round, decision: { level, gap, evidence } },
  });
  const rows = [{}, item(1, 'STRONG', '正确'), item(2, 'PARTIAL', '确认'),
    item(3, 'INSUFFICIENT', '确认'), item(4, 'INSUFFICIENT', '遗漏'), item(5, 'INSUFFICIENT', '重投')];
  const original = [...rows];
  const valid = practicePriorities(rows).filter(({ evaluation }) =>
    hasGroundedGap(evaluation, ['正确', '提交后确认', '不匹配', '遗漏', '重投']));
  assert.deepEqual(valid.map(r => r.evaluation.round), [4, 5, 2]);
  assert.deepEqual(original, rows);
  assert.equal(hasGroundedGap(item(1, 'PARTIAL', '原话', '  ').evaluation, ['原话']), false);
});

test('对照区分缺失、跨轮误引、仅复述与需核对的新原句，不自动判定达标', () => {
  assert.equal(compareEvidence('提交后确认', '仍需验证', ''), 'absent');
  assert.equal(compareEvidence('提交后确认', '仍需验证', '提交后'), 'unlocated');
  assert.equal(compareEvidence('提交后 确认', '提交后确认。', '提交后确认'), 'repeated');
  assert.equal(compareEvidence('提交后确认', '更正为提交前确认', '提交前确认'), 'review');
  assert.equal(compareEvidence('提交后确认', undefined, '证据'), 'unlocated');
});

const plan = ['a', 'b', 'c', 'd'].map(id => ({ id }));
for (const version of ['interview-agent-v5', 'interview-agent-v6']) test(`${version} follows committed visits, preserves scope, and never mutates the original plan`, () => {
  const agent = { version, plan, activeCompetencyId: 'b',
    evaluations: [{ competencyId: 'a' }, { competencyId: 'a' }, { competencyId: 'd' }] };
  assert.deepEqual(orderedAgentPlan(agent).map(c => c.id), ['a', 'd', 'b', 'c']);
  assert.deepEqual(plan.map(c => c.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(orderedAgentPlan({ ...agent, evaluations: [agent.evaluations[0]], activeCompetencyId: 'd' })
    .map(c => c.id), ['a', 'd', 'b', 'c']);
  assert.deepEqual(orderedAgentPlan({ ...agent, evaluations: [], activeCompetencyId: 'a' }), plan);
});
test('legacy/formal plans retain their order; unknown persisted IDs cannot add a competency', () => {
  const agent = { version: 'interview-agent-v4', plan, activeCompetencyId: 'd', evaluations: [{ competencyId: 'a' }] };
  assert.equal(orderedAgentPlan(agent), plan);
  assert.deepEqual(orderedAgentPlan({ ...agent, version: 'interview-agent-v5', activeCompetencyId: 'unknown' })
    .map(c => c.id), ['a', 'b', 'c', 'd']);
});
