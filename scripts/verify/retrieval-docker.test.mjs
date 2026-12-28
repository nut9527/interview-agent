import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { mount, openRetrievalDocker } from './retrieval-docker.mjs';

// 记录参数，不启动子进程，也不把宿主机环境写入断言输出。
async function fixture(reply, prefix = 'global-budget') {
  const commands = [], stages = [];
  const session = await openRetrievalDocker({ docker: 'fake', prefix, workPrefix: 'retrieval-test-', stages },
    async (executable, args, { timeout, signal }) => {
      commands.push({ executable, args, timeout, signal });
      return { code: 0, output: '', ...reply(args) };
    });
  return { ...session, commands, stages };
}

test('离线检索只重试一次超时，阶段耗时仅登记成功的尝试', async () => {
  const codes = [124, 0, 124, 124, 1];
  const session = await fixture(() => ({ code: codes.shift(), output: ' test\n' }));
  try {
    assert.equal(await session.run('retry', 'fake', []), 'test');
    await assert.rejects(session.run('stop', 'fake', []), /命令超时/);
    await assert.rejects(session.run('failed', 'fake', []), /failed:  test/);
    assert.deepEqual(session.stages.map(({ label, attempt }) => [label, attempt]), [['retry', 2]]);
    assert.equal(session.commands.length, 5);
    assert(session.commands.every(c => c.timeout === 300000 && c.signal === session.controller.signal));
  } finally { await session.close(); }
  assert(!existsSync(session.work));
  assert.equal(session.commands.length, 5);
});

test('检索容器禁止拉取，内部网络、只读挂载与中断后的回收限于本次运行', async () => {
  const id = 'a'.repeat(64), net = 'b'.repeat(64);
  const before = process.listenerCount('SIGINT');
  const session = await fixture(([kind, action]) => ({
    output: action === 'ls' ? (kind === 'container' ? id : net) : kind === 'run' ? id : ''
  }));
  try {
    await session.createNetwork();
    const container = await session.start('probe', ...mount(session.repo, '/repo'), 'image');
    assert.equal(container, id);
    await session.exec('', id, 'check');
    session.controller.abort();
  } finally { await session.close(); }
  const [network, start, exec, ...cleanup] = session.commands.map(c => c.args);
  const label = network[4], name = network[5];
  assert.match(label, /^zhizhida\.global\.budget=[a-f0-9-]{36}$/);
  assert.deepEqual(network, ['network', 'create', '--internal', '--label', label, name]);
  assert.deepEqual(start, ['run', '-d', '--pull=never', '--label', label, '--network', name,
    '--network-alias', 'probe', '--name', name + '-probe', '--mount',
    'type=bind,source=' + session.repo + ',target=/repo,readonly', 'image']);
  assert.deepEqual(exec, ['exec', id, 'timeout', '-k', '3', '290', 'check']);
  assert.deepEqual(cleanup, [
    ['container', 'ls', '-a', '--no-trunc', '-q', '--filter', 'label=' + label],
    ['container', 'rm', '--force', '--volumes', id],
    ['network', 'ls', '--no-trunc', '-q', '--filter', 'label=' + label],
    ['network', 'rm', net]
  ]);
  assert(session.commands.slice(3).every(c => c.timeout === 30000 && !c.signal));
  assert.equal(process.listenerCount('SIGINT'), before);
  assert(!existsSync(session.work));
});

test('建网响应丢失仍按标签查询，拒绝用异常 ID 回收资源', async () => {
  const session = await fixture(([, action]) => action === 'create' ? { code: 1 } : { output: 'unexpected' }, 'global-rag');
  try {
    await assert.rejects(session.createNetwork(), /Create internal network/);
  } finally { await assert.rejects(session.close(), assert.AssertionError); }
  assert.deepEqual(session.commands.map(c => c.args[1]), ['create', 'ls']);
  assert(!existsSync(session.work));
});

test('离线编译保留依赖顺序，拒绝项目 Maven 缓存外的路径', async () => {
  const session = await fixture(() => ({}), 'public-rag');
  try {
    await session.compileBackend('mvn');
    assert.equal(session.commands.length, 2);
    assert(session.commands.every(c => c.args.includes('-o') && c.args.includes('-Dmaven.repo.local=' + session.repo)));
    const list = join(session.work, 'backend.txt');
    const jars = ['z.jar', 'a.jar'].map(f => join(session.repo, 'test', f));
    writeFileSync(list, jars.join(delimiter));
    assert.deepEqual(await session.classpath('backend', '/work/classes'), jars);
    assert.equal(readFileSync(join(session.work, 'backend.args'), 'utf8'), '-cp "/work/classes:/repo/test/z.jar:/repo/test/a.jar"\n');
    writeFileSync(list, join(session.work, 'outside.jar'));
    await assert.rejects(session.classpath('backend', '/work/classes'), /outside project Maven cache/);
  } finally { await session.close(); }
});
