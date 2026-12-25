// 显式 --real 才会启动收费验证。仅使用本仓库声明的合成样本。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { origin, sha } from './phase2-runtime.mjs';
import { inspect } from './phase2-results.mjs';

const safeId = id => { assert.match(id, /^[a-zA-Z0-9_-]{1,64}$/); return id; };
const asLines = s => s ? s.split(/\r?\n/).map(row => JSON.parse(row)) : [];
export async function client(stack, save = row => stack.record('results', inspect(row))) {
  const {sql, calls, record, live} = stack;
  let token;
  async function api(path, method = 'GET', body) {
    assert(path.startsWith('/api/'));
    const response = await fetch((stack.endpoint ?? origin) + path, {method, redirect: 'error', signal: AbortSignal.timeout(18000),
      headers: { 'Content-Type': 'application/json', ...(token ? {Authorization:'Bearer ' + token} : {}) },
      body: body && JSON.stringify(body) });
    const json = await response.json();
    if (!response.ok || !json.success) throw new Error(method + ' ' + path + ' ' + response.status + ' ' + json.code);
    return json.data;
  }
  token = (await api('/api/auth/register', 'POST', {username:'qa_' + randomUUID().slice(0,8),
    displayName:'合成候选人', password:randomUUID()})).token;
  assert(token);
  async function run(path, body, label, sample) {
    assert(live(), 'Model budget unavailable');
    const start = Date.now();
    let result = await api(path, 'POST', body);
    const id = safeId(result.runId);
    while (['RUNNING','ACCEPTED'].includes(result.status) && Date.now() - start < 140000) {
      await wait(450);
      result = await api('/api/interview-runs/' + id);
    }
    const elapsed = Date.now() - start;
    const line = await sql("SELECT JSON_OBJECT('route',route,'config',config_json,'error',error_code,'repairs',repairs,'checkpoint',checkpoint_json) FROM interview_runs WHERE id='" + id + "'");
    const {route, config, error, repairs, checkpoint} = JSON.parse(line);
    const cp = JSON.parse(checkpoint || '{}');
    const attempts = asLines(await sql("SELECT JSON_OBJECT('id',attempt_id,'status',status,'code',error_code,'requestPhase',budget_phase,'backendUsage',CAST(usage_json AS JSON)) FROM interview_model_attempts WHERE run_id='" + id + "' ORDER BY ordinal"));
    const receipts = asLines(await sql("SELECT JSON_OBJECT('id',tool_call_id,'name',tool_name,'execution',execution_kind,'args',args_json,'result',result_json) FROM interview_tool_receipts WHERE run_id='" + id + "' ORDER BY id"));
    for (const a of attempts) {
      const request = calls.get(a.id);
      if (!request) continue;
      Object.assign(a, request.entry);
      if (sample) {
        a.initial = request.messages.includes(sample.initialMarker);
        a.revealed = sample.withheldMarkers.filter(m => request.messages.includes(m));
      }
    }
    const session = result.sessionId ? await api('/api/interviews/sessions/' + result.sessionId).catch(() => null) : null;
    const row = {label, status:result.status, route, elapsed, error, repairs, config:JSON.parse(config), attempts,
      receipts, fixedReserved:cp.fixedReserved === true, session, round:body.expectedTurn || 0 };
    await record('runs', row);
    await save(row);
    console.log(label, result.status, error || '', route, 'calls', attempts.length, 'tools', receipts.length,
      'tokens', attempts.reduce((n,a) => n + (a.tokens||0),0), 'ms', elapsed);
    if (result.status !== 'SUCCEEDED') throw Object.assign(new Error(label + ' ' + result.status + ' ' + error), { recorded: true });
    assert(session && session.agent.executionMode === 'model');
    assert(attempts.every(a => a.tokens > 0), 'Usage reconciliation failed');
    return session;
  }
  return {api, run};
}

// 各族只开场一次。复制的对象仅限临时库中该测试账号刚生成、尚未作答的会话。
// 固定首问及最初可见片段，后续一律走正式 HTTP 受理、Worker 和提交路径。
const literal = s => "CONVERT(0x" + Buffer.from(s).toString('hex') + " USING utf8mb4)";
export async function fixture(stack, item, {api, run}, doc, onSeed) {
  const first = doc.chunks[0];
  assert(first.content.includes(item.initialMarker) && item.withheldMarkers.every(m => !first.content.includes(m)
    && doc.chunks.slice(1).some(c => c.content.includes(m))), 'Unexpected passage split ' + doc.chunks.length);
  const seed = await run('/api/interviews/start-commands', {requestId:randomUUID(), configuration:{
    targetRole:'Java 后端', resumeSummary:item.resume, totalRounds:6, trainingTopic:'PROJECT',
    knowledgeDocumentIds:[doc.id], experienceMode:'TEACHING'}}, item.family + '-seed');
  onSeed?.(seed);
  const source = safeId(seed.sessionId);
  const {agent, turns} = JSON.parse(await stack.sql("SELECT JSON_OBJECT('agent',agent_json,'turns',turns_json) FROM interview_sessions WHERE session_id='" + source + "'"));
  const state = typeof agent === 'string' ? JSON.parse(agent) : agent;
  const conversation = typeof turns === 'string' ? JSON.parse(turns) : turns;
  const snapshot = state.training.knowledge[0];
  assert(snapshot.id === doc.id && snapshot.sha256 === sha(item.material));
  assert.equal(conversation.at(-1).speaker, 'interviewer');
  conversation.at(-1).content = item.question;
  const {id:chunkId, heading, startLine, endLine, content} = first;
  snapshot.excerpts = [{chunkId, heading, startLine, endLine, content}];
  return async (c, prefetch = false, tag = c.id) => {
    assert.equal(c.question, item.question);
    const id = randomUUID();
    const columns = 'user_id,target_role,resume_snapshot,job_snapshot,mode,difficulty,experience_json,total_rounds,state,turn_count,answered_count,preparation_json,material_manifest_json';
    const frozen = structuredClone(state);
    if (prefetch) frozen.training.knowledge[0].excerpts = [];
    await stack.sql("INSERT INTO interview_sessions (session_id," + columns + ",agent_json,turns_json,preview) SELECT '"
      + id + "'," + columns + "," + literal(JSON.stringify(frozen)) + "," + literal(JSON.stringify(conversation))
      + "," + literal(c.question.slice(0, 80)) + " FROM interview_sessions WHERE answered_count=0 AND active_run_id IS NULL AND session_id='" + source + "'");
    const url = '/api/interviews/sessions/' + id;
    const before = await api(url);
    assert.equal(before.turns.at(-1).content, c.question);
    assert(before.resumeSnapshot.includes(item.resume));
    assert.equal(before.agent.training.knowledge[0].excerpts.length, prefetch ? 0 : 1);
    const label = tag + (prefetch ? '-prefetch' : '');
    for (const [n, answer] of [c.answer, c.followupAnswer].filter(Boolean).entries()) {
      const completed = await run(url + '/answer-commands', {requestId:randomUUID(), expectedTurn:n+1, answer},
        label + (n ? '-second' : ''), c);
      assert.deepEqual(completed.turns.filter(t => t.speaker === 'user').map(t => t.content), [c.answer, c.followupAnswer].slice(0, n+1));
    }
  };
}
