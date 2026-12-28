// 只向隔离验收账号写入合成材料。注入的断线和 HTTP 错误只作用于当前页面的一条请求。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { finishAndPractice } from './phase1-training.mjs';

const sessionPath = id => '/api/interviews/sessions/' + id;
const submitted = session => session.turns.filter(turn => turn.speaker === 'user').map(turn => turn.content);
const editor = page => page.getByLabel('面试回答', { exact: true });
const submit = async (page, answer) => {
  await editor(page).fill(answer);
  await page.getByRole('button', { name: /提交回答/ }).click();
};
async function visibleAnswer(page, text) {
  await page.getByText(text, { exact: true }).first().waitFor();
  await page.waitForFunction(() => {
    const input = document.querySelector('textarea[aria-label="面试回答"]');
    return input && !input.disabled && input.value === '';
  });
}

async function save(page, path, button, previous) {
  const method = previous ? 'PUT' : 'POST';
  const endpoint = previous ? path + '/' + previous.id : path;
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === endpoint),
    page.getByRole('button', { name: button, exact: true }).click(),
  ]);
  assert(response.ok(), method + ' ' + endpoint + ' failed');
  return (await response.json()).data;
}

export async function saveMaterials(page, origin, jdText, summary, previous, selectFocus = false) {
  const title = 'Java 后端实习生', owner = '验收学员';
  await page.goto(origin + '/resumes/edit' + (previous ? '?resumeId=' + previous.resume.id : ''));
  if (!previous) {
    await page.getByLabel('姓名', { exact: true }).fill(owner);
    await page.getByLabel('目标岗位', { exact: true }).fill(title);
    await page.getByRole('button', { name: '添加项目经历', exact: true }).click();
    await page.getByLabel('项目名称', { exact: true }).fill('订单履约系统');
  }
  await page.getByLabel('个人简介', { exact: true }).fill(summary);
  await page.getByLabel('个人贡献（每行一条）', { exact: true }).fill(summary);
  const resume = await save(page, '/api/resumes', '保存', previous?.resume);
  assert.equal(resume.summary, summary);
  await page.waitForURL(url => url.searchParams.get('resumeId') === String(resume.id));
  await page.goto(origin + '/target-jobs');
  if (previous) {
    await page.getByRole('button', { name: /查看要求与简历证据/ }).click();
    await page.getByRole('button', { name: '编辑 / 纠正要求' }).click();
  } else {
    await page.getByRole('button', { name: '添加目标岗位' }).click();
    await page.getByLabel('岗位名称', { exact: true }).fill(title);
    await page.getByLabel('公司', { exact: true }).fill('验收实验室');
  }
  await page.getByLabel('粘贴完整 JD', { exact: true }).fill(jdText);
  assert(await page.getByRole('button', { name: '保存目标岗位' }).isDisabled());
  await page.getByRole('button', { name: '从 JD 提取要求' }).click();
  if (previous?.job.requirements.length) await page.getByRole('button', { name: '重新提取', exact: true }).click();
  await page.getByLabel('要求内容', { exact: true }).first().waitFor();
  const job = await save(page, '/api/target-jobs', '保存目标岗位', previous?.job);
  assert.equal(job.jdText, jdText);
  assert(job.requirements.length > 0);
  await page.locator('.ant-select').filter({ has: page.locator('#target-resume') }).click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: owner }).click();
  if (selectFocus) {
    await page.getByRole('link', { name: '以此为首问', exact: true }).first().click();
  } else {
    await page.getByRole('link', { name: /使用这份简历与岗位开始面试/ }).click();
  }
  return { job, resume };
}

async function start(page, job, resume) {
  await page.waitForURL(url => url.searchParams.get('targetJobId') === job.id && url.searchParams.get('resumeId') === String(resume.id));
  await page.getByText('查看完整 JD', { exact: true }).click();
  await page.getByText(job.jdText, { exact: true }).waitFor();
  await page.getByText('核对面试使用的经历', { exact: true }).click();
  await page.getByText(resume.summary, { exact: true }).first().waitFor();
  await page.locator('.ant-select').filter({ has: page.locator('#interview-direction') }).click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: /^项目深挖$/ }).click();
  await page.getByRole('button', { name: '开始模拟面试', exact: true }).click();
  await page.waitForURL(url => url.searchParams.has('sessionId'));
  await editor(page).waitFor();
  return new URL(page.url()).searchParams.get('sessionId');
}

function verifySnapshot(session, job, resume) {
  assert.equal(session.mode, 'PROJECT_DEEP_DIVE');
  assert.equal(session.resumeId, resume.id);
  assert.equal(session.resumeRevision, resume.revision);
  assert.ok(session.jobSnapshot.includes(job.jdText));
  assert.ok(session.jobSnapshot.includes(job.id + ' · 修订 ' + job.revision));
  assert.ok(session.resumeSnapshot.includes(resume.summary));
}

const events = body => body.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
async function reconnect(page, path, answer) {
  // 让首个事件到达后丢掉剩余字节。Mock 可能瞬间完成，回放真实受理快照一次，
  // 使浏览器先续读 SSE 再查终态。第二段由服务器按浏览器发出的游标返回。
  const streamPath = /\/api\/interview-runs\/[^/]+\/events\?afterSeq=\d+$/;
  const statusPath = /\/api\/interview-runs\/[^/?]+$/;
  let first, second, replayed = false;
  const accepted = page.waitForResponse(r => new URL(r.url()).pathname === path && r.status() === 202)
    .then(r => r.json());
  const replay = async route => {
    const receipt = await accepted;
    if (first && !replayed && route.request().url().endsWith('/' + receipt.data.runId)) {
      replayed = true;
      return route.fulfill({ status: 200, json: receipt });
    }
    return route.continue();
  };
  const cut = async route => {
    const response = await route.fetch();
    const body = await response.text();
    const cursor = Number(new URL(route.request().url()).searchParams.get('afterSeq'));
    if (!first) {
      const prefix = body.split(/\r?\n\r?\n/).find(frame => frame.includes('data:'));
      first = { cursor, events: events(body) };
      return route.fulfill({ status: response.status(), contentType: 'text/event-stream', body: prefix + '\n\n' });
    }
    second = { cursor, events: events(body) };
    return route.fulfill({ response });
  };
  await page.route(statusPath, replay);
  await page.route(streamPath, cut);
  try {
    await submit(page, answer);
    await visibleAnswer(page, answer);
    const { data: run } = await accepted;
    assert.equal(first.cursor, 0);
    assert.ok(first.events.length >= 2 && replayed);
    assert.equal(second.cursor, first.events[0].seq);
    assert.ok(second.events.every(e => e.runId === run.runId));
    assert.deepEqual(second.events.map(e => e.seq), first.events.slice(1).map(e => e.seq));
  } finally {
    await page.unroute(streamPath, cut);
    await page.unroute(statusPath, replay);
  }
}

// 只重建页面。编辑中的文字没有 requestId，刷新和输入法选词都不得发送。
export async function verifyUnsentDraft(page, check) {
  const text = '订单已提交，确认消息前还要核对重复消费。'.repeat(25) + '\n末尾条件仍需保留。';
  const input = editor(page);
  await input.fill(text);
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
  await input.dispatchEvent('keyup', { key: 'Enter' });
  await page.reload();
  await page.getByText('已恢复本轮草稿，尚未提交。', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), text);
  await page.getByRole('button', { name: '清除草稿' }).click();
  await page.reload();
  await page.locator('textarea[aria-label="面试回答"]:enabled').waitFor();
  assert.equal(await input.inputValue(), '');
  check('未发送的长回答刷新后原样恢复，清除再刷新为空，输入法确认不误发');
}

// 第二个标签只注入失败回执，不向后端写回答。用主标签的真实提交检验旧草稿失效。
async function budgetAndAdvance(page, path, answer, check) {
  const other = await page.context().newPage();
  let attempts = 0;
  const draft = '这是另一个标签页里未提交的故障恢复方案。';
  try {
    await other.route('**' + path, route => {
      attempts++;
      return route.fulfill({ status: 202, json: { success: true, data: {
        runId: randomUUID(), sessionId: new URL(page.url()).searchParams.get('sessionId'),
        status: 'FAILED', errorCode: 'RUN_BUDGET',
      } } });
    });
    await other.goto(page.url());
    await submit(other, draft);
    await other.getByText(/无法据此确认是否计费.*不会自动重试.*本轮未提交.*草稿已保留/).waitFor();
    await other.reload();
    await other.getByText('已恢复本轮草稿，尚未提交。', { exact: true }).waitFor();
    assert.equal(await editor(other).inputValue(), draft);
    assert.equal(await editor(page).inputValue(), '');
    await reconnect(page, path, answer);
    await other.reload();
    await visibleAnswer(other, answer);
    assert.equal(attempts, 1);
    check('第二标签注入 RUN_BUDGET，刷新保留原答且不重发，主标签推进后旧草稿失效');
  } finally {
    await other.close();
  }
}

export async function interview(ctx) {
  const { page, origin, api, login, logout, check } = ctx;
  const { job, resume } = await saveMaterials(page, origin, '负责 Java 订单服务，要求熟悉 MySQL 事务、库存扣减与超卖预防。',
    '我负责库存预占模块的事务控制和回滚验证。');
  const oldId = await start(page, job, resume);
  const original = await api(sessionPath(oldId));
  verifySnapshot(original, job, resume);
  const { job: newJob, resume: newResume } = await saveMaterials(page, origin, '负责 Java 订单服务，要求熟悉 RocketMQ 重投、消费幂等和故障恢复。',
    '我负责订单消费去重与消息积压恢复。', { job, resume });
  assert.equal(newJob.id, job.id);
  assert.equal(newResume.id, resume.id);
  assert.equal(newJob.revision, job.revision + 1);
  assert.equal(newResume.revision, resume.revision + 1);
  const id = await start(page, newJob, newResume);
  assert.notEqual(id, oldId);
  const view = sessionPath(id);
  verifySnapshot(await api(view), newJob, newResume);
  const archived = await api(sessionPath(oldId));
  assert.equal(archived.jobSnapshot, original.jobSnapshot);
  assert.equal(archived.resumeSnapshot, original.resumeSnapshot);
  await page.goto(origin + '/interview?sessionId=' + oldId);
  for (const [heading, text] of [['创建时的岗位 / JD', job.jdText], ['创建时的简历依据', resume.summary]]) {
    const section = page.locator('details').filter({ has: page.getByText(heading, { exact: true }) });
    await section.locator('summary').first().click();
    await section.getByText(text, { exact: false }).first().waitFor();
  }
  check('1 · 两次从已保存岗位及简历开始项目深挖，新场使用更新后的版本，历史场保留原始双快照');

  const url = origin + '/interview?sessionId=' + id;
  await page.goto(url);
  await editor(page).waitFor();
  const path = view + '/answer-commands';
  const answers = [
    '我在消费者中用消息 ID 做唯一索引，在同一事务内写入订单和去重记录，提交后才确认消息。',
    '如果提交成功但确认失败，消息会重投。重复请求命中唯一约束，核对已完成的订单后应答。',
    '我会暂停消费者模拟积压，恢复后检查消息处理次数、唯一订单数和重试日志，确认没有重复扣库存。',
  ];
  const requests = [];
  const onRequest = request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === path) requests.push(request.postDataJSON());
  };
  page.on('request', onRequest);
  try {
    const desktop = page.viewportSize();
    await verifyUnsentDraft(page, check);
    await page.setViewportSize({ width: 390, height: 844 });
    await verifyUnsentDraft(page, check);
    assert.equal(requests.length, 0);
    assert.deepEqual(submitted(await api(view)), []);
    await page.setViewportSize(desktop);
    await budgetAndAdvance(page, path, answers[0], check);
    assert.deepEqual(submitted(await api(view)), answers.slice(0, 1));
    assert.equal(requests.length, 1);
    check('2 · 截断真实 SSE 首条事件后回放一次受理状态，按事件序号续读，剩余序列与原流一致');

    const accepted = page.waitForResponse(r => new URL(r.url()).pathname === path && r.status() === 202);
    await submit(page, answers[1]);
    await accepted;
    await page.reload();
    await visibleAnswer(page, answers[1]);
    assert.deepEqual(submitted(await api(view)), answers.slice(0, 2));
    assert.equal(requests.length, 2);
    check('2 · 第二次回答受理后立即刷新，持久化两条回答，未重发');

    const refused = route => route.fulfill({ status: 503, json: {
      success: false, code: 'SERVICE_UNAVAILABLE', message: '测试临时断线',
    } });
    await page.route('**' + path, refused, { times: 1 });
    await page.setViewportSize({ width: 390, height: 844 });
    await submit(page, answers[2]);
    await page.getByRole('button', { name: '核对并恢复', exact: true }).click();
    await page.locator('textarea[aria-label="面试回答"]:enabled').waitFor();
    assert.deepEqual(submitted(await api(view)), answers.slice(0, 2));
    assert.equal(await editor(page).inputValue(), answers[2]);
    await editor(page).press('Control+Enter');
    await visibleAnswer(page, answers[2]);
    assert.equal(requests.length, 4);
    assert.equal(requests[2].requestId, requests[3].requestId);
    check('2 · 单次 503 后手动核对未提交状态，草稿保留且使用原幂等键完成重试');

    await logout();
    await login();
    await page.setViewportSize(desktop);
    await page.goto(url);
    await visibleAnswer(page, answers[2]);
    assert.deepEqual(submitted(await api(view)), answers);
    assert.equal(requests.length, 4);
    assert.equal((await api(view + '/runs')).length, 4);
    check('2 · 退出并重新登录恢复三轮原回答，仅有一次开场和三条回答任务');

    const missingId = randomUUID();
    const lookup = page.waitForResponse(r => new URL(r.url()).pathname === '/api/interview-runs/' + missingId);
    await page.goto(origin + '/interview?runId=' + missingId);
    assert.equal((await lookup).status(), 404);
    await page.getByRole('button', { name: '核对并恢复', exact: true, disabled: false }).waitFor();
    await page.goto(url);
    await visibleAnswer(page, answers[2]);
    assert.equal(requests.length, 4);
    check('2 · 访问不存在的任务收到真实 404 后，仍能打开自己的面试，未重发回答');
  } finally {
    page.off('request', onRequest);
  }
  return finishAndPractice(ctx, id, [...answers,
    '我会记录消息 ID 和消费次数，确认回滚的事务能够重投成功。',
    '压测同一订单的并发请求，核对库存只扣减一次。',
    '最后检查消费失败记录和人工补偿结果，避免丢失订单。',
  ], 3);
}
