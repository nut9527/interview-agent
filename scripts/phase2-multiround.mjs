// 每次运行一个独立合成案例。模型负责面试及评价，候选人只从预先写好的事实中作答。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const cases = [
  ['自习室预约', '座位时段', '预约', '学生'],
  ['课程选课', '课程名额', '选课', '学生'],
  ['图书借阅', '在架副本', '借阅', '读者'],
  ['社团活动报名', '活动名额', '报名', '成员'],
  ['限量商品下单', '商品库存', '订单', '买家'],
];
const base = '/api/interviews';
const taskPath = base + '/training-tasks';
const sessionPath = id => base + '/sessions/' + id;
const spoken = (session, role) => session.turns.filter(t => t.speaker === role).map(t => t.content);

// 只根据公开问句选取事实，不把本轮评级或后台决策泄露给候选人。
function candidate([project, stock, ticket, actor]) {
  const choices = [
    [/职责|个人|负责|分工|模块|协作|交接/, '我在' + project + '里负责' + ticket + '写入接口和数据库事务。同学写前端，我们约定了请求号和冲突响应。'],
    [/取舍|代价|方案|为什么|替代|选择|优缺点/, '我比较了进程内锁和数据库条件更新。接口有两个实例，本地锁管不到另一个实例，所以用数据库，代价是热门记录会排队。'],
    [/指标|耗时|性能|吞吐|延迟|压测|量化/, '我记录了事务耗时和条件更新的影响行数。只在本地做了两个连接的并发测试，没有足够样本计算线上 P95。'],
    [/超时|重试|重放|幂等|重复|断网|丢失/, '首次提交时客户端生成请求号，重试必须沿用。我对' + actor + '账号和请求号建联合唯一索引，冲突后回滚当前事务，再到主库查原结果。'],
    [/边界|权限|越权|身份|归属/, '服务端从登录态取' + actor + '账号，每次查' + ticket + '记录都同时限定账号和请求号。别人的账号即使拿到同一请求号也不能读取这条记录。'],
    [/回滚|部分失败|异常|故障|事务|一致性/, '写入' + ticket + '记录和扣减放在同一个事务里。条件更新影响零行就抛异常回滚，提交成功才返回。遇到提交结果未知时我先按原请求号核查。'],
    [/并发|竞争|超卖|锁|原子|扣减/, '我让数据库直接在' + stock + '余量大于零时减一，检查影响行数，不先读再写。两个事务抢最后一份时，后一个在拿到锁后会重新判断。'],
    [/验证|结果|测试|复现|实验|证据/, '我把' + stock + '余量设为一，用两个账号在并发屏障后同时提交。数据库最后只新增一条' + ticket + '记录，剩余量为零，另一个请求返回不足。'],
    [/定位|排查|日志|监控|根因/, '我按请求号关联接口日志和事务日志，发现客户端报超时但主库已有记录。后来先查原结果，不再换新请求号重发。'],
    [/架构|接口|链路|调用|流程/, '控制器只取登录用户和请求号，业务层负责事务，仓储层执行条件更新。前端按原请求号查询最终' + ticket + '结果。'],
    [/改进|迁移|反思|局限|不足/, '目前没有验证主库切换后请求号的可见性。下一步我会在提交和回包之间注入连接中断，并对照主库记录与最终余量。'],
  ];
  const used = new Set();
  return question => {
    const matching = choices.filter(([pattern]) => pattern.test(question));
    const selected = matching.find(item => !used.has(item)) ?? matching[0] ?? choices.find(item => !used.has(item));
    used.add(selected);
    return selected[1];
  };
}

async function prepare(api, [name, stock, ticket, actor]) {
  const title = 'Java 后端实习生';
  const jdText = '开发' + name + '系统的并发写入接口，使用 MySQL 保证事务一致性，能解释方案取舍、故障定位和测试边界。';
  const job = await api('/api/target-jobs', 'POST', { title, revision: 0, company: '合成实验室', jdText, requirements: [] });
  const summary = '我在' + name + '项目中负责' + ticket + '接口的事务控制与并发测试。';
  const skills = ['Java', 'Spring Boot', 'MySQL'];
  const resume = await api('/api/resumes', 'POST', {
    ownerName: '合成学员', targetRole: title, summary, skills, templateKey: 'classic',
    educationExperiences: [], projectExperiences: [], internshipExperiences: [], certificates: [],
    details: { projects: [{
      name, role: '后端开发', background: '多名' + actor + '争抢最后一份' + stock + '，接口可能超时重试。', techStack: skills,
      contributions: ['使用带余量条件的更新与业务记录写入同一事务。', '按账号和请求号去重，在本机用两个连接验证并发写入。'],
    }] },
  });
  return { targetRole: title, mode: 'PROJECT_DEEP_DIVE', totalRounds: 6, experienceMode: 'TEACHING',
    targetJobId: job.id, targetJobRevision: job.revision, resumeId: resume.id };
}

// api 返回已解包的 data。run(path, body, label) 负责计量并等待任务成功，返回服务端会话。
export async function multiRound({ api, run, index = 0, onStep }) {
  assert(Number.isInteger(index) && cases[index], 'index must be 0..4');
  const sample = cases[index], scenario = sample[0], steps = [];
  const configuration = await prepare(api, sample);
  async function interview(phase, path, start, rounds, task) {
    const respond = candidate(sample);
    const answers = [];
    let session;
    for (let round = 0; round <= rounds; round++) {
      const label = 'm' + (index + 1) + '-' + phase + '-' + round;
      const question = round ? spoken(session, 'interviewer').at(-1) : null;
      const body = { requestId: randomUUID() };
      if (round) {
        body.expectedTurn = round;
        body.answer = respond(question);
        answers.push(body.answer);
      } else Object.assign(body, start);
      const command = round ? sessionPath(session.sessionId) + '/answer-commands' : path;
      const completed = await run(command, body, label);
      if (round) assert.equal(completed.sessionId, session.sessionId, label);
      const url = sessionPath(completed.sessionId);
      session = await api(url);
      assert.equal(session.sessionId, completed.sessionId, label);
      assert.equal(session.totalRounds, rounds, label);
      assert.equal(session.state, round === rounds ? 'FINISHED' : 'WAITING_ANSWER', label);
      assert.equal(session.agent.executionMode, 'model', label + ' needs a real provider');
      assert.deepEqual(spoken(session, 'user'), answers, label);
      assert.equal(session.agent.evaluations.length, round, label);
      assert.equal(spoken(session, 'interviewer').length, round + 1, label);
      const runs = await api(url + '/runs');
      assert.equal(runs.length, round + 1, label);
      assert(runs.every(r => r.status === 'SUCCEEDED' && r.sessionId === session.sessionId), label);
      if (task) {
        const progress = (await api(taskPath)).items.find(t => t.id === task.id);
        assert.equal(progress.activeSessionId, session.sessionId, label);
        assert.equal(progress.status, round === rounds ? 'COMPLETED' : 'ACTIVE', label);
        assert.equal(progress.answeredCount, round, label);
      }
      const evaluation = session.agent.evaluations.at(-1);
      if (round) assert.equal(evaluation.round, round, label);
      const step = { label, phase, round, scenario, state: session.state, question, answer: answers.at(-1),
        competency: evaluation?.competencyId, decision: evaluation?.decision,
        nextQuestion: round === rounds ? null : spoken(session, 'interviewer').at(-1),
        quoteMatched: evaluation?.decision.evidence ? body.answer.includes(evaluation.decision.evidence) : null };
      steps.push(step);
      await onStep?.(step);
    }
    return session;
  }
  const main = await interview('main', base + '/start-commands', { configuration }, 6);
  assert.equal(main.resumeId, configuration.resumeId);
  assert(main.resumeSnapshot.includes(scenario) && main.jobSnapshot.includes(scenario));
  const points = await api(sessionPath(main.sessionId) + '/resources');
  // 复用网页推荐的第一项。若全为 STRONG，保留真实结果，不把强项称为薄弱点。
  const sourceRound = points[0]?.round ?? main.agent.evaluations.at(-1).round;
  const source = main.agent.evaluations.find(e => e.round === sourceRound);
  const task = await api(taskPath, 'POST', { sourceSessionId: main.sessionId, sourceRound });
  assert.equal(task.sourceSessionId, main.sessionId);
  assert.equal(task.sourceRound, sourceRound);
  assert.equal(task.gap, source.decision.gap);
  const retry = await interview('retry', taskPath + '/' + task.id + '/start-commands', {}, 3, task);
  assert.notEqual(retry.sessionId, main.sessionId);
  for (const key of ['jobSnapshot', 'resumeSnapshot', 'resumeRevision', 'difficulty']) assert.equal(retry[key], main[key], key);
  const before = retry.agent.training.retry;
  assert.equal(before.sourceSessionId, main.sessionId);
  assert.equal(before.sourceRound, sourceRound);
  assert.equal(before.competencyId, source.competencyId);
  assert.equal(before.answer, spoken(main, 'user')[sourceRound - 1]);
  assert.equal(before.question, spoken(main, 'interviewer')[sourceRound - 1]);
  for (const key of ['level', 'evidence', 'gap']) assert.equal(before[key], source.decision[key], key);
  assert(retry.agent.evaluations.every(e => e.competencyId === source.competencyId));
  const related = await api(sessionPath(main.sessionId) + '/retries');
  assert(related.items.some(r => r.sessionId === retry.sessionId && r.answeredCount === 3 && r.state === 'FINISHED'));
  const comparison = { recommended: !!points.length, before, after: steps.filter(s => s.phase === 'retry' && s.round) };
  return { index, scenario, main, retry, sourceRound, comparison, steps };
}
