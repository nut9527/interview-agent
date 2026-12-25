import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertRedisReachable, parseEnv } from './dev.mjs';
import { replayProvider, replayRedis, startPaidReplay } from './generate-branch-replay.mjs';
import { verifyBackend } from './verify-backend.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({
  options: {
    case: { type: 'string' },
    branch: { type: 'string', multiple: true },
    'max-requests': { type: 'string' },
    'record-candidates': { type: 'boolean' },
    adaptive: { type: 'boolean' },
    'legacy-evidence': { type: 'boolean' },
    'tool-only': { type: 'boolean' },
    'follow-up-goals': { type: 'boolean' },
    'deep-dive': { type: 'boolean' },
    'routing-only': { type: 'boolean' },
    'goal-policy': { type: 'string' },
    'order-facts-version': { type: 'string', default: '2' },
    mock: { type: 'boolean' },
  },
});
const followUpGoals = Boolean(values['follow-up-goals']);
const deepDive = Boolean(values['deep-dive']);
const routingOnly = Boolean(values['routing-only']);
if (routingOnly && !deepDive) throw new Error('--routing-only requires --deep-dive.');
if (deepDive && (followUpGoals || values.case || values.branch || values['legacy-evidence']))
  throw new Error('--deep-dive uses all frozen project branches and a separate natural opening.');
const diveSource = deepDive
  ? await readFile(join(root, 'docs/evidence/material-agent/deep-dive-v1.json')) : null;
const dive = diveSource ? JSON.parse(diveSource) : null;
if (deepDive && (dive.version !== 1 || dive.partition !== 'development'
    || dive.natural?.materialCase !== 'order-idempotency' || dive.totalRounds !== 6
    || dive.topics?.length !== 3)) throw new Error('Invalid deep-dive development fixture.');
const diveSha = diveSource ? createHash('sha256').update(diveSource).digest('hex') : null;
const goalPolicy = values['goal-policy'] ?? 'enabled';
if ((!followUpGoals && values['goal-policy']) || !['enabled', 'disabled'].includes(goalPolicy))
  throw new Error('Use --follow-up-goals with --goal-policy enabled or disabled.');
if (followUpGoals && values.case && values.case !== 'order-idempotency')
  throw new Error('--follow-up-goals uses the frozen order-idempotency development case.');
const caseId = followUpGoals || deepDive ? 'order-idempotency' : values.case;
const toolOnly = followUpGoals || deepDive || Boolean(values['tool-only']);
const source = await readFile(join(root, 'docs/evidence/material-agent/cases.json'));
const cases = JSON.parse(source).cases.filter(item => !caseId || item.id === caseId);
if (!cases.length || cases.length > 6 || cases.some(item => !/^[a-z0-9-]+$/.test(item.id)))
  throw new Error('Choose a case from the frozen development fixture.');
const goalsSource = followUpGoals
  ? await readFile(join(root, 'docs/evidence/material-agent/order-follow-up-goals-v1.json'))
  : null;
const goalsFixture = goalsSource ? JSON.parse(goalsSource) : null;
if (goalsFixture && (goalsFixture.version !== 1 || goalsFixture.partition !== 'development'
    || goalsFixture.caseId !== caseId))
  throw new Error('Invalid frozen follow-up goal fixture.');
const goalFixtureSha256 = goalsSource ? createHash('sha256').update(goalsSource).digest('hex') : null;
const selectedBranches = values.branch ?? [];
if (selectedBranches.length && (caseId !== 'order-idempotency'
    || new Set(selectedBranches).size !== selectedBranches.length
    || selectedBranches.some(id => !(goalsFixture ?? cases[0]).branches.some(item => item.id === id))))
  throw new Error('Use --branch for distinct registered order-idempotency branches.');
const factVersion = values['order-facts-version'];
if (!['1', '2', '3'].includes(factVersion)) throw new Error('Choose order fact-card version 1, 2 or 3.');
if (factVersion === '3' && (followUpGoals || deepDive || !toolOnly || !values.adaptive
    || selectedBranches.length !== 1 || selectedBranches[0] !== 'B'))
  throw new Error('The concurrent delivery development card requires --adaptive --case order-idempotency --tool-only --branch B.');
const roundTwoSha256 = toolOnly && !followUpGoals && !deepDive && cases.some(item => item.id === 'order-idempotency')
  ? createHash('sha256').update(await readFile(join(root, 'docs/evidence/material-agent', 'order-round-two-v' + factVersion + '.json'))).digest('hex')
  : null;
const compareVisibility = Boolean(roundTwoSha256 && values.adaptive);
const maxRequests = Number(values['max-requests'] ?? (deepDive ? 64 : 144));
if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 200)
  throw new Error('Set --max-requests to a whole number from 1 through 200.');
const provider = values.mock ? 'mock' : 'deepseek';
const settings = values.mock ? null : parseEnv(await readFile(join(root, '.env'), 'utf8'));
if (settings) {
  const redis = replayRedis(process.env);
  await assertRedisReachable(redis.host, redis.port);
  replayProvider(settings);
}
const outputRoot = join(root, 'outputs/material-agent');
const runtime = join(root, '.runtime');
await mkdir(outputRoot, { recursive: true });
await mkdir(runtime, { recursive: true });
const output = join(outputRoot, randomUUID());
await mkdir(output);
const work = await mkdtemp(join(runtime, 'material-agent-'));
let stopPaid;
try {
  await writeFile(join(output, 'manifest.json'), JSON.stringify({
    provider, maxRequests: settings ? maxRequests : 0,
    adaptive: deepDive || Boolean(values.adaptive),
    ...(deepDive ? { deepDiveSha256: diveSha, partition: dive.partition, projectDeepDive: true,
      goalPolicy: 'disabled', routingOnly, topics: dive.topics.map(t => t.id), plannedProjectSessions: 9,
      plannedNaturalSessions: 1, projectRounds: dive.totalRounds } : {}),
    fixtureSha256: createHash('sha256').update(source).digest('hex'),
    cases: cases.map(item => item.id),
    ...(selectedBranches.length ? { branches: selectedBranches } : {}),
    arms: deepDive ? ['PROJECT', 'NATURAL']
      : toolOnly ? ['ANALYSIS_OFF', 'ANALYSIS_ON'] : ['FIXED', 'ANALYSIS_OFF', 'ANALYSIS_ON'],
    trainingTopics: Object.fromEntries(cases.map(item => [
      item.id, toolOnly && item.id === 'order-idempotency' ? 'CONCURRENCY' : 'PROJECT',
    ])),
    ...(roundTwoSha256 ? { orderRoundTwoSha256: roundTwoSha256, orderRoundTwoVersion: Number(factVersion) } : {}),
    ...(compareVisibility ? { partition: 'development', goalPolicy: 'disabled', sharedAnalysis: true } : {}),
    ...(followUpGoals ? {
      goalPolicy,
      goalFixtureSha256,
      partition: goalsFixture.partition,
      plannedGoalBranches: goalsFixture.branches
        .filter(branch => !selectedBranches.length || selectedBranches.includes(branch.id))
        .map(({ id, group, expectedFirstGoal, expectedSecondGoal }) => ({
          id, group, expectedFirstGoal, expectedSecondGoal,
        })),
    } : {}),
  }, null, 2) + '\n', { flag: 'wx' });
  console.log('Material Agent evaluation: ' + output);
  if (settings) stopPaid = await startPaidReplay(output, settings, values['record-candidates'], maxRequests);
  Object.assign(process.env, {
    MATERIAL_EVAL_OUTPUT: output,
    RUN_REAL_AGENT_EVAL: String(!values.mock),
    MATERIAL_EVAL_ORDER_ROUND_TWO_SHA256: roundTwoSha256 ?? '',
    MATERIAL_EVAL_ORDER_ROUND_TWO_VERSION: factVersion,
    MATERIAL_EVAL_GOAL_FIXTURE_SHA256: goalFixtureSha256 ?? '',
    MATERIAL_EVAL_DEEP_DIVE_SHA256: diveSha ?? '',
    ...(followUpGoals ? { FOLLOW_UP_GOALS_ENABLED: String(goalPolicy === 'enabled') } : {}),
  });
  const maven = [
    '-ntp', '-Dmaven.repo.local=' + join(root, '.m2/repository'), '-Djacoco.skip=true',
    '-Dzhizhida.build.directory=' + join(work, 'build'), '-Dit.test=MaterialAgentEvaluationIT',
    '-DmaterialEval.toolOnly=' + toolOnly,
    '-DmaterialEval.adaptive=' + (deepDive || Boolean(values.adaptive)),
    ...(compareVisibility ? ['-Dinterview.follow-up-goals.enabled=false'] : []),
    ...(deepDive ? ['-DmaterialEval.routingOnly=' + routingOnly] : []),
    ...(values['legacy-evidence'] ? ['-Dinterview.runs.claim-binding-enabled=false'] : []),
    ...(selectedBranches.length ? ['-DmaterialEval.branch=' + selectedBranches.join(',')] : []),
  ];
  const stages = [['test-compile']];
  for (const item of cases)
    stages.push(['failsafe:integration-test', 'failsafe:verify', '-DmaterialEval.case=' + item.id]);
  await verifyBackend(['--offline'], maven, stages);
  for (const { id } of cases) {
    const rows = (await readFile(join(output, id + '.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const turns = rows.filter(row => row.kind === 'TURN');
    const committed = turns.filter(row => row.status === 'SUCCEEDED').length;
    const pairs = rows.filter(row => row.kind === 'TWO_ROUND_PAIR' && row.status === 'PAIRED').length;
    if (deepDive) {
      const natural = rows.find(row => row.kind === 'NATURAL_START');
      console.log(`Deep dive: ${committed}/${turns.length} attempted answers committed, 20 planned; START ${natural?.status}`);
    } else console.log(`${id}: ${committed}/${turns.length} committed turns, ${pairs} paired through round two`);
    if (followUpGoals) {
      const planned = goalsFixture.branches.filter(branch => !selectedBranches.length || selectedBranches.includes(branch.id));
      const on = rows.filter(row => row.kind === 'TURN' && row.arm === 'ANALYSIS_ON' && row.status === 'SUCCEEDED');
      const firstMatches = on.filter(row => row.round === 1 && row.goalMatchesExpectation).length;
      const secondMatches = on.filter(row => row.round === 2 && row.goalMatchesExpectation).length;
      const plannedSecond = planned.filter(branch => branch.expectedSecondGoal).length;
      console.log(`Committed ANALYSIS_ON goal matches: round one ${firstMatches}/${planned.length}, round two ${secondMatches}/${plannedSecond}`);
    }
  }
  console.log('Evaluation records: ' + output);
} finally {
  await stopPaid?.();
  if (dirname(await realpath(work)) !== await realpath(runtime)) throw new Error('Unexpected validation path.');
  await rm(work, { recursive: true, maxRetries: 3, retryDelay: 250 });
}
