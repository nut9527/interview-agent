import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertRedisReachable, parseEnv } from './dev.mjs';
import { replayProvider, replayRedis, startPaidReplay } from './generate-branch-replay.mjs';
import { verifyBackend } from './verify-backend.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  real: { type: 'boolean' }, probe: { type: 'boolean' }, prefetch: { type: 'boolean' },
  'replay-duplicate': { type: 'boolean' },
} });
if (values.prefetch && !values.probe) throw new Error('--prefetch requires --probe.');
const replay = Boolean(values['replay-duplicate']);
if (replay && !(values.real && values.probe && values.prefetch))
  throw new Error('--replay-duplicate requires --real --probe --prefetch.');
const readInput = async name => (await readFile(join(root, 'docs/evidence/tool-choice', name), 'utf8')).replaceAll('\r\n', '\n');
const source = await readInput('development-v1.json');
const data = JSON.parse(source);
if (data.version !== 1 || data.partition !== 'development'
    || data.cases.map(c => c.id).join() !== 'verify,sufficient,unanswered')
  throw new Error('Requires the three synthetic development cases.');
if (values.probe) {
  const branch = JSON.parse(await readInput('probe-v1.json'));
  if (branch.id !== 'explicit-verification') throw new Error('Unexpected probe.');
  data.probe = true;
  data.cases = [branch];
  if (values.prefetch) data.prefetch = true;
}
const input = values.probe ? JSON.stringify(data, null, 2) + '\n' : source;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Reinject only the first archived ACTION. All subsequent decisions use the normal budget proxy.
const replayHash = '05ee6d0dc188d4d8021ed27f7fc563fac401694312e80688236b949e4451e18e';
if (replay && sha(input) !== 'a71edce8eb643d54cf843920963b15a069609a808b66202cb05b9d22a1184735')
  throw new Error('The frozen prefetch input changed.');
const sources = 'backend/src/main/java/cn/edu/whu/zhizhida';
const files = (await readdir(join(root, sources), { recursive: true }))
  .filter(name => name.endsWith('.java')).map(name => sources + '/' + name.replaceAll('\\', '/'));
files.push('backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewToolChoiceIT.java',
  'scripts/generate-branch-replay.mjs', 'scripts/evaluate-tool-choice.mjs');
const tree = createHash('sha256');
for (const file of files.sort()) tree.update(file + '\0' + sha(await readFile(join(root, file))) + '\n');
const settings = values.real ? parseEnv(await readFile(join(root, '.env'), 'utf8')) : null;
Object.assign(process.env, {
  IT_MYSQL_PORT: '13318', REDIS_RATE_HOST: '127.0.0.1', REDIS_RATE_PORT: '6379',
  APP_REDIS_NAMESPACE: 'zhizhida:tool-choice:' + randomUUID(),
  RUN_REAL_AGENT_EVAL: String(!!values.real),
  TOOL_CHOICE_REPLAY_SHA256: replay ? replayHash : '',
});
if (settings) {
  const redis = replayRedis(process.env);
  await assertRedisReachable(redis.host, redis.port);
  replayProvider(settings);
}
const manifest = {
  partition: 'development', provider: values.real ? 'deepseek' : 'mock',
  head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  workingTreeSha256: tree.digest('hex'), inputSha256: sha(input),
  planned: data.cases.map(c => c.id), fixedOpening: true, route: 'TOOL',
  ...(replay ? { replayFirstActionSha256: replayHash } : {}),
  maxRequests: values.real ? (values.probe ? 6 : 18) : 0,
  materialAnalysis: false, followUpGoals: false, projectDeepDive: false, shadowReview: false, vector: false,
};
const output = join(root, 'outputs/tool-choice', randomUUID());
const runtime = join(root, '.runtime');
await mkdir(dirname(output), { recursive: true });
await mkdir(output);
await mkdir(runtime, { recursive: true });
await writeFile(join(output, 'input.json'), input, { flag: 'wx' });
await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
console.log('Tool choice output: ' + output);
const work = await mkdtemp(join(runtime, 'tool-choice-'));
let stop;
const timer = setTimeout(() => process.emit('SIGTERM'), 245_000);
try {
  if (settings) stop = await startPaidReplay(output, settings, true, manifest.maxRequests);
  process.env.TOOL_CHOICE_OUTPUT = output;
  await verifyBackend(['--offline'], [
    '-ntp', '-Dmaven.repo.local=' + join(root, '.m2/repository'), '-Djacoco.skip=true',
    '-Dzhizhida.build.directory=' + join(work, 'build'), '-Dit.test=InterviewToolChoiceIT',
  ], [['test-compile', 'failsafe:integration-test', 'failsafe:verify']]);
  const turns = (await readFile(join(output, 'turns.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  if (turns.map(t => t.case).join() !== manifest.planned.join()) throw new Error('Incomplete development run.');
  for (const turn of turns)
    console.log('Tool choice ' + turn.case + ' ' + turn.status + ' receipts=' + turn.receipts.length);
} finally {
  clearTimeout(timer);
  await stop?.();
  if (dirname(await realpath(work)) !== await realpath(runtime)) throw new Error('Unexpected build path.');
  await rm(work, { recursive: true, maxRetries: 3, retryDelay: 250 });
}
