// Paid evaluation, restricted to the registered synthetic development and validation cases.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { makePlan, validateRows } from './agent-quality-review.mjs';
import { projectPlan } from './project-followup-plan.mjs';
import { parseEnv, assertRedisReachable } from './dev.mjs';
import { replayProvider, replayRedis, startPaidReplay } from './generate-branch-replay.mjs';
import { verifyBackend } from './verify-backend.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = join(root, 'outputs/agent-pairs');
const runtime = join(root, '.runtime');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const [command, smoke, ...extra] = process.argv.slice(2);
const projectCommand = /^--projects(?:-(v[23456]))?-(before|after)$/.exec(command);
const projectVersion = projectCommand?.[1] ?? 'v1';
const mode = projectCommand ? '--projects-' + projectCommand[2] : command;
const validate = mode === '--validation-after';
const before = mode === '--projects-before';
const projects = before || mode === '--projects-after';
const toolOnly = before || projectVersion === 'v6';
if (extra.length || !((mode === '--development' || before) && smoke === undefined
    || (validate || mode === '--projects-after') && /^[a-f0-9-]{36}$/.test(smoke ?? '')))
  throw new Error('Use --development, --validation-after <UUID>, --projects[-v2..v6]-before or --projects[-v2..v6]-after <UUID>.');

async function originalPlan() {
  const plan = makePlan(await json(join(root, 'backend/src/test/resources/agent-evaluation.json')));
  assert.deepEqual(plan.cases, (await json(join(root, 'docs/evidence/agent-quality-smoke/plan.json'))).cases);
  const cases = plan.cases.filter(c => validate ? c.partition === 'validation'
    : c.partition === 'development' && ['redis-order', 'adequate-owner'].includes(c.id));
  assert.equal(cases.length, validate ? 10 : 2);
  return { version: 'v6-agent-pairs-v1', cases, rubric: plan.rubric, development: smoke };
}

const plan = projects ? projectPlan(smoke, 'project-followup-' + projectVersion) : await originalPlan();
const { cases } = plan;
const settings = parseEnv(await readFile(join(root, '.env'), 'utf8'));
const { model } = replayProvider(settings);
const redis = replayRedis(process.env);
await assertRedisReachable(redis.host, redis.port);

// Include uncommitted sources as well as HEAD. Paired routes use the same binary within a batch.
const files = ['backend/pom.xml', 'backend/src/test/resources/application-it.yml',
  'backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewDecisionEvaluationIT.java',
  'scripts/evaluate-agent-pairs.mjs', 'scripts/generate-branch-replay.mjs', 'scripts/agent-quality-review.mjs'];
if (projects) files.push('scripts/project-followup-plan.mjs');
for (const entry of await readdir(join(root, 'backend/src/main'), { recursive: true, withFileTypes: true })) {
  if (entry.isFile() && /\.(java|yml|txt|md|json|sql)$/.test(entry.name))
    files.push(relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
}
const digest = createHash('sha256');
for (const file of files.sort())
  digest.update(file).update('\0').update(createHash('sha256').update(await readFile(join(root, file))).digest());
const freeze = {
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  sourceTreeSha256: digest.digest('hex'), model, thinking: 'disabled', routes: toolOnly ? ['TOOL'] : ['FIXED', 'TOOL'],
  agentVersion: 'interview-agent-v6', loopPolicy: 'A1', decisionProtocol: 'phased-v2',
  opening: 'fixed', rounds: 6, excerpts: 'included', materialAnalysis: false, orderGoals: false,
  shadowReview: false, projectDeepDive: false, claimBinding: 'TOOL only',
  execution: toolOnly ? 'tool-only' : 'alternate-first-per-case',
};
if (smoke) {
  const first = join(directory, smoke);
  assert.equal(dirname(await realpath(first)), await realpath(directory));
  const dev = await json(join(first, 'manifest.json'));
  const rows = (await readFile(join(first, 'runs.jsonl'), 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  validateRows(dev, rows);
  if (projects) {
    assert.equal(dev.version, plan.version);
    assert.equal(dev.planSha256, plan.planSha256);
    assert.deepEqual(dev.cases, cases);
    assert.deepEqual(dev.freeze, { ...freeze, commit: dev.freeze.commit, sourceTreeSha256: dev.freeze.sourceTreeSha256,
      routes: ['TOOL'], execution: 'tool-only' }, 'Project evaluation configuration changed.');
    assert.equal(rows.length, cases.length);
    assert(rows.every(r => r.route === 'TOOL' && r.agentVersion === freeze.agentVersion));
  } else {
    assert.equal(dev.partition, 'development');
    assert.deepEqual(dev.freeze, freeze, 'Code or configuration changed since development.');
    assert.equal(rows.length, 4);
    for (const route of freeze.routes)
      assert(rows.some(r => r.route === route && r.status === 'SUCCEEDED' && r.agentVersion === freeze.agentVersion),
        'Development must have a committed answer on each route.');
  }
}
const maxRequests = cases.length * (toolOnly ? 6 : 8); // FIXED up to two FINAL requests, TOOL up to six attempts.
const manifest = { ...plan, partition: cases[0].partition, freeze,
  expectedRuns: cases.length * freeze.routes.length, maxRequests };
await mkdir(directory, { recursive: true });
await mkdir(runtime, { recursive: true });
const output = join(directory, randomUUID());
await mkdir(output);
await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
console.log('Agent pairs:', output);
const work = await mkdtemp(join(runtime, 'agent-pairs-'));
let stop;
try {
  stop = await startPaidReplay(output, settings, false, maxRequests);
  Object.assign(process.env, { RUN_REAL_AGENT_EVAL: 'true', RUN_EVAL_REPORT: 'runs.jsonl',
    AGENT_PAIR_OUTPUT: output, RUN_EVAL_IDS: cases.map(c => c.id).join(','), RUN_EVAL_ROUTE: 'TOOL',
    RUN_EVAL_WITHHOLD_EXCERPTS: 'false', RUN_EVAL_PROJECT_PHASE: projects ? (before ? 'before' : 'after') : '',
    RUN_EVAL_PROJECT_VERSION: projectVersion });
  delete process.env.RUN_EVAL_MAX_ATTEMPTS;
  await verifyBackend(['--offline'], ['-ntp', '-Dmaven.repo.local=' + join(root, '.m2/repository'),
    '-Djacoco.skip=true', '-Dzhizhida.build.directory=' + join(work, 'build'),
    '-Dit.test=InterviewDecisionEvaluationIT$RealEvaluation'],
    [['test-compile'], ['failsafe:integration-test', 'failsafe:verify']]);
  const rows = (await readFile(join(output, 'runs.jsonl'), 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  validateRows(manifest, rows);
  assert(rows.every(r => freeze.routes.includes(r.route)));
  assert.equal(rows.length, manifest.expectedRuns);
  console.log('Committed:', rows.filter(r => r.status === 'SUCCEEDED').length, '/', rows.length);
} finally {
  await stop?.();
  if (dirname(await realpath(work)) !== await realpath(runtime)) throw new Error('Unexpected build directory.');
  await rm(work, { recursive: true });
}
