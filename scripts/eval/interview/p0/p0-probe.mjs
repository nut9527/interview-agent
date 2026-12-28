import assert from 'node:assert/strict';

// 仅供 --probe。完全离线的协议替身，不读题号或预标，不参与模型质量和用量评测。
export function probeReply({ messages, model }, rulesProbe, includeCache = rulesProbe?.session) {
  const respond = (message, finish_reason = 'stop') => ({ status: 200, body: Buffer.from(JSON.stringify({
    model, choices: [{ finish_reason, message: { role: 'assistant', ...message } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2,
      ...(includeCache ? { prompt_cache_hit_tokens:0, prompt_cache_miss_tokens:1 } : {}) },
  })) });
  const [first, catalog] = messages[1].content.split('\n本场证据目录：');
  const input = JSON.parse(first);
  const { agentRouting: route, transcript, answeredCount, finalRound } = input;
  const quote = transcript.at(-1).content;
  const version = 'phased-v2';
  const isTransition = m => m.role === 'user' && m.content.startsWith('取证阶段已结束');
  const final = rulesProbe?.factProbe ? isTransition(messages.at(-1)) : messages.some(isTransition);
  if (rulesProbe?.session) {
    const roles = final ? ['system','user','user'] : ['system','user'];
    const repair = messages.length > roles.length;
    assert.deepEqual(messages.map(m => m.role), repair ? [...roles,'assistant','user'] : roles);
    assert.equal(transcript.length, answeredCount * 2);
    if (final) {
      assert(!Object.hasOwn(route, 'factRequired') && catalog === undefined);
    } else {
      assert.equal(route.factRequired, route.allowedActions.includes('FOLLOW_UP') ||
        (answeredCount > 1 && rulesProbe[answeredCount - 1] === route.current.id));
      rulesProbe[answeredCount] = route.current.id;
      assert.equal(Object.hasOwn(route.completeExample, 'fact'), route.factRequired);
      assert.equal(route.completeExample.action, 'COMPLETE');
    }
    // 仅离线制造契约错误，不根据题目或参考答案选值。第三版固定在首轮分别漏掉 fact 和提供非法目标。
    if (rulesProbe.sessionV3) {
      if (!final && answeredCount === 1) {
        const action = structuredClone(route.completeExample);
        assert.equal(action.fact.quote, action.checks[0].evidence[0].quote);
        if (rulesProbe.v3Fix && !repair) {
          // 同时漏掉必填字段并添加未授权根键。不得把这个名字或值带入服务端修复提示。
          delete action.reason;
          action.UNRECOGNIZED_PROBE_KEY = 'DO_NOT_COPY';
        } else if (!repair) delete action.fact;
        else {
          if (rulesProbe.v3Fix) {
            const message = messages.at(-1).content;
            assert(message.includes('缺少 [reason]') && message.includes('多出 1 个根键'));
            assert(!/UNRECOGNIZED_PROBE_KEY|DO_NOT_COPY/.test(message));
          }
          Object.assign(action.fact, { quote, value:'UNKNOWN' });
        }
        action.checks[0].claim = action.checks[0].evidence[0].quote = quote;
        return respond({ content:JSON.stringify(action) });
      }
    } else {
      if (!rulesProbe.singleRepair && !repair && final && answeredCount === 1) return respond({ content:'{}' });
      if (!repair && !final && answeredCount === 5)
        return respond({ content:JSON.stringify({ ...route.completeExample, fact:null }) });
    }
  }
  if (!final) {
    const enabled = rulesProbe?.session ? route.factRequired
      : rulesProbe ? verifyRules(messages[0].content, answeredCount, route, rulesProbe)
      : messages[0].content.includes('"fact":');
    if (rulesProbe?.factProbe) {
      assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
      // 只修改本机解析出的副本，核对 FINAL 与 ACTION 的唯一差异。
      delete route.factRequired;
      rulesProbe.user = JSON.stringify(input) + '\n本场证据目录：' + catalog;
    }
    const lookup = JSON.parse(catalog).pairedLookup;
    if (lookup && messages.length === 2) return respond({ content: null, tool_calls: [
      { id: 'probe_call', type: 'function', function: { name: 'find_practice_evidence', arguments: JSON.stringify(lookup) } },
    ] }, 'tool_calls');
    const fact = enabled ? { fact: null } : {};
    return respond({ content: JSON.stringify({ version, phase: 'ACTION', action: 'COMPLETE', ...fact,
      reason: '核对本轮自述', checks: [{ dimension: 'RESPONSIBILITY', claim: quote, status: 'SUPPORTED',
        evidence: [{ evidenceId: 'E1', quote }] }] }) });
  }
  if (rulesProbe?.factProbe) {
    assert(!Object.hasOwn(route, 'factRequired'));
    assert(messages[1].content === rulesProbe.user, 'FINAL history differs beyond factRequired');
    delete rulesProbe.user;
  }
  const follow = route.allowedActions.includes('FOLLOW_UP');
  const next = follow ? route.current : route.eligibleNext[0];
  const agentDecision = {
    level: 'PARTIAL', evidence: quote, gap: '待核实', reason: '核实依据', practice: '补充验证记录',
    intent: '核对第' + answeredCount + '轮的证据',
    focus: { dimension: 'RESPONSIBILITY', scenario: 'CURRENT', claimToVerify: '核实本轮依据' + answeredCount,
      expectedEvidence: '验证记录' },
  };
  const result = { claimIds: ['C1'], feedback: '已记录本轮自述。建议提供可核实的记录。', agentDecision };
  if (finalRound) result.finalSummary = '已完成本场练习。建议复核验证记录。';
  else {
    Object.assign(agentDecision, { action: follow ? 'FOLLOW_UP' : 'ADVANCE',
      nextCompetencyId: next.id, probe: follow ? 'EVIDENCE' : 'OPENING' });
    result.nextQuestion = '关于' + next.name + '，你可以提供哪份验证记录？';
  }
  const output = { version, phase:'FINAL', result };
  if (rulesProbe?.sessionV3 && answeredCount === 1) {
    const ids = JSON.parse(messages[2].content.split('\nallowedTargetIds=')[1]);
    assert(follow && ids.length && !ids.includes('INVALID_TARGET'));
    output.targetId = messages.length === 3 ? 'INVALID_TARGET' : ids[0];
  }
  return respond({ content: JSON.stringify(output) });
}

export function verifySessionPrefix(row, singleRepair = false, sessionV3 = false, v3Fix = false) {
  assert.equal(row.rounds.length, 6);
  assert.equal(row.prefix.length, singleRepair ? 13 : 14);
  assert.deepEqual(row.prefix.filter(c => c.phase.endsWith('_REPAIR')).map(c => [c.round,c.phase]),
    sessionV3 ? [[1,'ACTION_REPAIR'],[1,'FINAL_REPAIR']]
      : singleRepair ? [[5,'ACTION_REPAIR']] : [[1,'FINAL_REPAIR'],[5,'ACTION_REPAIR']]);
  if (v3Fix) {
    assert.deepEqual(row.rejections.map(r => [r.call,r.detail]), [[1,'UNSPECIFIED'],[3,'FACT_TARGET']]);
    assert.equal(row.rejections[0].reason, 'INVALID_VALUE');
    assert.equal(row.rejections[0].fieldPath, '$');
  } else if (sessionV3) assert.deepEqual(row.rejections.map(r => [r.call,r.detail]), [[1,'FACT_SHAPE'],[3,'FACT_TARGET']]);
  const systems = new Map();
  for (const step of row.rounds) {
    const calls = row.prefix.filter(c => c.round === step.round);
    const pair = calls.filter(c => !c.phase.endsWith('_REPAIR'));
    for (const repair of calls.filter(c => c.phase.endsWith('_REPAIR'))) {
      const initial = pair.find(c => repair.phase === c.phase + '_REPAIR');
      const parts = initial.trace.parts.slice(0,-1);
      assert.deepEqual(repair.trace.parts.slice(0,parts.length), parts);
      assert.deepEqual(repair.change.first, [initial.phase === 'FINAL' ? 3 : 2,'assistant','message']);
    }
    assert.deepEqual(pair.map(c => c.phase), ['ACTION','FINAL']);
    const turns = pair.map(({ trace, change, phase }) => {
      if (systems.has(phase)) {
        assert.equal(trace.parts[0].sha, systems.get(phase));
        assert.deepEqual(change.first, [1,'user','turn']);
      } else systems.set(phase, trace.parts[0].sha);
      return trace.parts.filter(p => p.label === 'turn');
    });
    assert.equal(turns[0].length, step.round * 2);
    assert.deepEqual(turns[0], turns[1]);
  }
}

// 只在本机内存比对公共规则，不向出站诊断追加系统正文。
function verifyRules(system, round, route, probe) {
  const [common, example, duplicate] = system.split('不输出评价、问题或思维链。无需再调用工具时才返回 JSON：\n');
  assert(example && duplicate === undefined && common.includes('reason、claim、nextAction 各不超过240字'));
  probe.common ??= common;
  assert(common === probe.common, 'ACTION common rules changed');
  assert.equal(system.split('"action":"COMPLETE"').length, 2);
  const [json, explanation] = example.split('COMPLETE 先确定本轮问的是什么关系');
  const contract = JSON.parse(json);
  assert.equal(contract.action, 'COMPLETE');
  const hasFact = Object.hasOwn(contract, 'fact');
  assert.equal(!!explanation, hasFact);
  if (probe.factProbe) {
    probe.system ??= system;
    assert(system === probe.system && system.includes('agentRouting.factRequired'), 'Expected stable fact rules');
    assert(contract.fact && Array.isArray(contract.checks) && contract.checks.length);
    assert.equal(typeof route.factRequired, 'boolean');
  }
  const enabled = probe.factProbe ? route.factRequired : hasFact;
  assert.equal(enabled, route.allowedActions.includes('FOLLOW_UP') || (round > 1 && probe[round - 1]?.id === route.current.id));
  if (round === 3) assert(probe[2].enabled && !enabled, 'Expected fact rules to turn off after round 2');
  probe[round] = { id:route.current.id, enabled };
  return enabled;
}

// 核对 SDK 实际出站的首条用户消息。只有相邻轮均已切换布局且系统指令相同时才比较历史。
export function verifyRoundPrefix(row, factProbe = false) {
  let projected = factProbe, previous, compared = 0;
  const user = call => call.trace.parts.filter(p => p.i === 1);
  const history = call => user(call).filter(p => !factProbe || p.label !== 'agentRouting');
  for (const step of row.rounds) {
    const calls = row.prefix.filter(c => c.round === step.round);
    const action = calls.find(c => c.phase === 'ACTION');
    const final = calls.find(c => c.phase === 'FINAL');
    assert(action && final);
    const labels = user(action).map(p => p.label);
    assert(labels.includes('transcript') && labels.includes('agentRouting'));
    assert.equal(labels.indexOf('transcript') < labels.indexOf('agentRouting'), projected);
    if (projected) {
      assert.deepEqual(history(action), history(final));
      if (factProbe && previous) assert.equal(action.trace.parts[0].sha, previous.trace.parts[0].sha);
      if (previous && action.trace.parts[0].sha === previous.trace.parts[0].sha) {
        assert.deepEqual(action.change.first, [1, 'user', 'turn']);
        compared++;
      }
      previous = action;
    }
    if (step.action === 'ADVANCE') projected = true;
  }
  assert(compared > 0, 'No adjacent projected ACTION pair observed');
}
