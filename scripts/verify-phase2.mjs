// 显式 --real 才会启动收费验证。仅使用本仓库声明的合成样本。
import assert from 'node:assert/strict';
import { withStack, sha } from './phase2-runtime.mjs';
import { multiRound } from './phase2-multiround.mjs';
import { cases } from './phase2-cases.mjs';
import { client, fixture } from './phase2-session.mjs';

const [confirm, mode, ...ids] = process.argv.slice(2);
if (confirm !== '--real' || !['multi', 'pairs'].includes(mode)) {
  console.log('node --use-system-ca scripts/verify-phase2.mjs --real multi 1 [2 ...] | --real pairs [case-id ...]');
  process.exit(confirm === '--help' ? 0 : 1);
}
const selected = ids.length ? cases.filter(c => ids.includes(c.id)) : cases;
const multi = mode === 'multi';
if (multi) assert(ids.length && ids.every(i => /^[1-5]$/.test(i)) && ids.length === new Set(ids).size);
else assert(selected.length === (ids.length || 30));
const limit = multi ? ids.length * 36 : 6 * new Set(selected.map(c => c.family)).size + 4 * selected.length;
async function pairs(stack, list, evaluate) {
  await stack.record('manifest', {cases:list.map(c => c.id), sampleSha256:sha(JSON.stringify(list))});
  const jobs = [...new Set(list.map(c => c.family))].map(family => ({
    family, cases:list.filter(c => c.family === family)
  }));
  for (const job of jobs) {
    job.user = await client(stack);
    const {title, material} = job.cases[0];
    job.doc = await job.user.api('/api/knowledge/documents', 'POST', {title, content:material});
    if (job.cases.length === 6 && job.family === 'payment') job.prefetch = true;
  }
  async function worker() {
    while (jobs.length && stack.live()) {
      const job = jobs.shift();
      if (!job.run) job.run = await evaluate(job.family + '-seed', () => fixture(stack, job.cases[0], job.user, job.doc));
      if (!job.run) continue;
      const c = job.cases.shift();
      if (c) await evaluate(c.id, () => job.run(c));
      else {
        const probe = list.find(c => c.id === 'payment-wrong');
        await evaluate(probe.id + '-prefetch', () => job.run(probe, true));
        continue;
      }
      if (job.cases.length || job.prefetch) jobs.push(job);
    }
  }
  await Promise.all(Array.from({length:4}, worker));
  assert.equal(jobs.length, 0, 'Budget ended before all samples were processed');
}

await withStack(limit, async stack => {
  const failures = [];
  async function evaluate(label, fn) {
    try { return await fn(); }
    catch (e) {
      const reason = e.message.slice(0, 160);
      failures.push(label);
      await stack.record('failures', {label, reason});
      console.error('Incomplete', label, reason, e.stack.split('\n').find(s => s.includes('phase2-'))?.split('scripts/').at(-1));
    }
  }
  if (multi) {
    const users = [];
    for (const id of ids) users.push(await client(stack));
    const queue = ids.map((id, i) => ({id, user:users[i]}));
    await Promise.all(Array.from({length:Math.min(ids.length, 3)}, async () => {
      while (queue.length && stack.live()) {
        const {id, user} = queue.shift();
        await evaluate('multi-' + id, async () => {
          const result = await multiRound({ ...user, index:Number(id) - 1 });
          await stack.record('completed', {index:result.index, sourceRound:result.sourceRound, comparison:result.comparison});
          console.log('Verified 6+3', id);
        });
      }
    }));
    assert.equal(queue.length, 0, 'Budget ended before all sessions were processed');
  } else {
    await pairs(stack, selected, evaluate);
  }
  console.log('Incomplete cases:', JSON.stringify(failures));
  if (failures.length) process.exitCode = 1;
});
