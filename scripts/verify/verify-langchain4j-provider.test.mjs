import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// 隔离真实凭据和进程启动器。预检和 Worker 只返回合成结果，不调用供应商或 Maven。
test('Worker 报告和审计在本地目录配套读取，缺少审计时保留整笔预算', t => {
  const runtime = join(realpathSync(fileURLToPath(new URL('../../', import.meta.url))), '.runtime');
  mkdirSync(runtime, { recursive: true });
  assert.equal(realpathSync(runtime), runtime);
  const root = mkdtempSync(join(runtime, 'worker-output-'));
  t.after(() => {
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true });
  });
  mkdirSync(join(root, 'scripts', 'verify'), { recursive: true });
  mkdirSync(join(root, 'contracts'));
  const cli = 'verify/verify-langchain4j-provider.mjs';
  for (const script of [cli, 'evidence-output.mjs', 'agent-evaluation-metrics.mjs'])
    copyFileSync(new URL('../' + script, import.meta.url), join(root, 'scripts', script));
  writeFileSync(join(root, '.env'), '');
  const samples = ['redis-order', 'adequate-owner'].map(id => ({ id, toolExpectation: 'ZERO_ALLOWED' }));
  writeFileSync(join(root, 'contracts', 'release-v1.0.json'), JSON.stringify({ samples }));
  writeFileSync(join(root, 'scripts', 'dev.mjs'), `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export const PROJECT_ROOT = process.cwd();
    export const parseEnv = () => ({ AI_API_KEY: 'fixture' });
    export const findExecutable = () => 'fixture';
    export function capture(command, args, { env }) {
      if (env.RUN_PROVIDER_PREFLIGHT) return { code: 0 };
      const path = join(PROJECT_ROOT, 'outputs', 'evidence', env.RUN_EVAL_REPORT);
      writeFileSync(path, JSON.stringify({ caseId: env.RUN_EVAL_IDS, attempts: 1,
        config: { model: { protocolVersion: 'deepseek-langchain4j-v1', model: env.DEEPSEEK_MODEL }, loopPolicy: 'B0' },
        attemptLedger: [{}], status: 'SUCCEEDED', modelToolRequests: [], receipts: [], evaluation: {}, nextQuestion: '?' }));
      if (process.env.AUDIT === 'yes') writeFileSync(path + '.audit.json', '{"totalAttempts":1}');
      return { code: 0 };
    }
  `);
  const directory = join(root, 'outputs', 'evidence');
  for (const audit of ['yes', 'no']) {
    const result = spawnSync(process.execPath, [join('scripts', cli), '--real', '--max-requests=5',
      '--max-output-tokens=15000'], { cwd: root, timeout: 20000, encoding: 'utf8', env: { AUDIT: audit } });
    assert.equal(result.status, audit === 'yes' ? 0 : 1, result.stderr);
    const files = readdirSync(directory).filter(name => /^langchain4j-worker-[a-f0-9-]+\.json$/.test(name));
    const name = files.find(file => result.stdout.includes(file));
    const summary = JSON.parse(readFileSync(join(directory, name), 'utf8'));
    assert.equal(summary.result, audit === 'yes' ? 'PASSED' : 'INCOMPLETE');
    assert.deepEqual(summary.runs.map(run => run.retainedRequests), audit === 'yes' ? [1, 1] : [4]);
    if (audit === 'no') assert.equal(summary.error, 'BUDGET_EXHAUSTED');
    assert(!existsSync(join(root, 'docs')));
  }
});
