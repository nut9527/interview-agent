import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { canonical } from './release-fixtures.mjs';
import { jsonBytes, projectRoot, sha256 } from './release-candidate.mjs';
import { parseEnv } from './dev.mjs';
import { reviewMessages, validateVerdict } from './evidence-review-agent.mjs';
import { createReviewProvider } from './evidence-review-provider.mjs';
import { makeBlindReview, scoreBlindReview } from './evidence-review-blind.mjs';

const fixtures = join(projectRoot, 'docs/evidence/evidence-review');
const outcomes = ['SUPPORTED', 'CONTRADICTED', 'INSUFFICIENT'];
const triggers = ['MAJOR_CORRECTION', 'CONFLICT', 'SELF_REPORT', 'CONTROL'];
const splits = ['development', 'validation'];
const digest = (value) => sha256(canonical(value));
const readJson = async (dir, name) => JSON.parse(await readFile(join(dir, name), 'utf8'));
const save = async (dir, name, value) => writeFile(join(dir, name), jsonBytes(value), { flag: 'wx' });
const lines = async (dir, name) =>
  (await readFile(join(dir, name), 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function registerCases(cases, references) {
  requireThat(
    Array.isArray(cases) &&
      cases.length > 0 &&
      cases.length <= 32 &&
      Array.isArray(references) &&
      references.length === cases.length,
    '候选与参考标注数量不匹配。',
  );
  const labels = new Map(references.map((ref) => [ref.id, ref]));
  const seen = new Set();
  const visibleInputs = new Set();
  const families = new Map();
  const samples = cases.map((candidate) => {
    const visibleInput = digest(reviewMessages(candidate));
    const ref = labels.get(candidate.id);
    requireThat(
      ref &&
        !seen.has(candidate.id) &&
        splits.includes(ref.split) &&
        outcomes.includes(ref.expected) &&
        triggers.includes(candidate.trigger) &&
        typeof ref.rationale === 'string' &&
        ref.rationale.trim() &&
        typeof ref.family === 'string' &&
        ref.family.trim(),
      '样本 ID、触发条件或参考标注无效。',
    );
    requireThat(!families.has(ref.family) || families.get(ref.family) === ref.split, '同一家族跨开发集与验证集。');
    requireThat(!visibleInputs.has(visibleInput), '登记样本的模型可见输入重复。');
    seen.add(candidate.id);
    visibleInputs.add(visibleInput);
    families.set(ref.family, ref.split);
    return {
      id: candidate.id,
      family: ref.family,
      split: ref.split,
      inputSha256: digest(candidate),
      referenceSha256: digest(ref),
    };
  });
  for (const split of splits) {
    const expected = references.filter((ref) => ref.split === split).map((ref) => ref.expected);
    requireThat(
      outcomes.every((status) => expected.includes(status)),
      '每组应覆盖支持、矛盾、证据不足三类。',
    );
  }
  return samples;
}

// Each candidate is one assessment claim. Both arms use the same frozen inputs.
export function simulate(candidate, verdict) {
  const off = { action: 'KEEP', text: candidate.claim };
  if (verdict?.status === 'SUPPORTED') return { off, on: { ...off } };
  if (!verdict || candidate.trigger === 'MAJOR_CORRECTION') return { off, on: { action: 'WITHHOLD', text: null } };
  const text = '待核实事项：“' + candidate.claim + '”。本轮暂缓对此项作确定评价。';
  return { off, on: { action: 'QUALIFY', text } };
}

export function summarize(cases, references, rows, ledger) {
  const preRequestFailures = ['PROVIDER_STOPPED', 'PROVIDER_UNAVAILABLE', 'JOURNAL_UNAVAILABLE'];
  const unknownUsageFailures = ['TRANSPORT', 'TIMEOUT', 'HTTP', 'INVALID_RESPONSE', 'INVALID_USAGE'];
  const reportedFailures = ['TRUNCATED_REVIEW', 'NO_COMPLETE_REVIEW', 'INVALID_VERDICT'];
  const ids = new Set(cases.map((c) => c.id));
  requireThat(
    ids.size === cases.length &&
      rows.length === ids.size &&
      new Set(rows.map((r) => r.id)).size === ids.size &&
      rows.every((r) => ids.has(r.id)),
    '运行记录未覆盖全部登记样本。',
  );
  requireThat(
    ledger.every((r) => ids.has(r.requestId) && ['RESERVED', 'REPORTED', 'UNKNOWN'].includes(r.kind)),
    '用量记录出现未登记请求。',
  );
  const groups = {};
  for (const split of splits) {
    const refs = references.filter((ref) => ref.split === split);
    const problems = refs.filter((ref) => ref.expected !== 'SUPPORTED').length;
    const counts = {
      cases: refs.length,
      problems,
      supported: refs.length - problems,
      detected: 0,
      falseFlags: 0,
      exact: 0,
      unreviewed: 0,
      timeouts: 0,
      skipped: 0,
      off: { submitted: 0, withheld: 0, retainedUnsupportedClaims: 0 },
      on: { submitted: 0, withheld: 0, retainedUnsupportedClaims: 0 },
      requests: 0,
      reportedTokens: 0,
      unknownUsage: 0,
    };
    const elapsed = [],
      sent = [];
    for (const ref of refs) {
      const row = rows.find((item) => item.id === ref.id);
      const candidate = cases.find((item) => item.id === ref.id);
      const attempts = ledger.filter((e) => e.requestId === ref.id);
      const { verdict, failure } = row;
      requireThat(Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0, '耗时无效。');
      if (verdict !== null) {
        requireThat(typeof verdict === 'object' && failure === null, '缺少有效终态。');
        validateVerdict(candidate, verdict);
      }
      const { off, on } = simulate(candidate, verdict);
      requireThat(digest({ off, on }) === digest({ off: row.off, on: row.on }), '开关输出与复核记录不一致。');
      if (attempts.length === 0) {
        requireThat(verdict === null && preRequestFailures.includes(failure), '缺少本次请求的用量账本。');
        counts.skipped++;
      } else {
        const [reservation, receipt] = attempts;
        requireThat(
          attempts.length === 2 && reservation.kind === 'RESERVED' && ['REPORTED', 'UNKNOWN'].includes(receipt.kind),
          '请求预占和用量记录不完整。',
        );
        counts.requests++;
        sent.push(row.elapsedMs);
        if (receipt.kind === 'UNKNOWN') {
          requireThat(
            verdict === null && unknownUsageFailures.includes(failure) && receipt.reason === failure,
            '未知用量回执与失败原因不符。',
          );
          counts.unknownUsage++;
        } else {
          requireThat(verdict !== null || reportedFailures.includes(failure), '已报告用量与复核终态不符。');
          requireThat(Number.isSafeInteger(receipt.totalTokens) && receipt.totalTokens >= 0, '用量无效。');
          counts.reportedTokens += receipt.totalTokens;
        }
      }
      elapsed.push(row.elapsedMs);
      if (verdict === null) counts.unreviewed++;
      if (failure === 'TIMEOUT') counts.timeouts++;
      if (verdict?.status === ref.expected) counts.exact++;
      const flagged = verdict && verdict.status !== 'SUPPORTED';
      if (flagged && ref.expected === 'SUPPORTED') counts.falseFlags++;
      if (flagged && ref.expected !== 'SUPPORTED') counts.detected++;
      for (const [arm, output] of Object.entries({ on, off })) {
        if (output.action === 'WITHHOLD') counts[arm].withheld++;
        else counts[arm].submitted++;
        if (output.action === 'KEEP' && ref.expected !== 'SUPPORTED') counts[arm].retainedUnsupportedClaims++;
      }
    }
    const p95 = (values) => (values.length ? values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] : null);
    groups[split] = { ...counts, reviewMsP95All: p95(elapsed), reviewMsP95Requested: p95(sent) };
  }
  return groups;
}

async function snapshot() {
  const [cases, refs, agent, provider, runner, blind] = await Promise.all([
    readJson(fixtures, 'cases.json'),
    readJson(fixtures, 'references.json'),
    ...[
      'evidence-review-agent.mjs',
      'evidence-review-provider.mjs',
      'evaluate-evidence-review.mjs',
      'evidence-review-blind.mjs',
    ].map((file) => readFile(join(projectRoot, 'scripts', file), 'utf8').then((text) => text.replace(/\r\n/g, '\n'))),
  ]);
  return {
    cases,
    refs,
    samples: registerCases(cases, refs),
    code: {
      agentSha256: sha256(agent),
      providerSha256: sha256(provider),
      runnerSha256: sha256(runner),
      blindSha256: sha256(blind),
    },
  };
}

async function journal(dir, name) {
  const file = await open(join(dir, name), 'wx');
  return {
    async record(row) {
      await file.writeFile(JSON.stringify(row) + '\n');
      await file.sync();
    },
    close: () => file.close(),
  };
}

async function runBatch() {
  const { cases, refs, samples, code } = await snapshot();
  const settings = parseEnv(await readFile(join(projectRoot, '.env'), 'utf8'));
  const dir = join(projectRoot, 'outputs/evidence-review', randomUUID());
  await mkdir(dir, { recursive: true });
  const plan = {
    version: 1,
    model: settings.DEEPSEEK_MODEL || 'deepseek-flash',
    ...code,
    samples,
    maxRequests: cases.length,
    maxOutputTokensPerRequest: 1600,
    referenceType: 'PROJECT_SYNTHETIC',
    experimentTargets: {
      validationFalseFlags: 0,
      validationUnreviewed: 0,
      minimumProblemRecall: 0.8,
      maxReviewMsP95: 15000,
      maxExtraRequestsPerSelectedClaim: 1,
      productionEnabled: false,
    },
    policy:
      'Every selected risk case and registered ordinary control is reviewed once. Unsupported major corrections and unreviewed cases are withheld. Other flagged claims are qualified.',
  };
  await save(dir, 'plan.json', plan);
  console.log('Batch: ' + dir);
  const usage = await journal(dir, 'usage.jsonl');
  const results = await journal(dir, 'results.jsonl');
  try {
    const provider = createReviewProvider({ settings, record: usage.record, maxRequests: cases.length });
    for (const split of splits) {
      for (const sample of samples.filter((s) => s.split === split)) {
        const candidate = cases.find((c) => c.id === sample.id);
        const messages = reviewMessages(candidate);
        const start = performance.now();
        let verdict = null,
          failure = null,
          raw;
        try {
          raw = await provider.complete(messages, sample.id);
        } catch (error) {
          failure =
            typeof error.code === 'string' && /^[A-Z_]{1,60}$/.test(error.code) ? error.code : 'PROVIDER_UNAVAILABLE';
        }
        if (failure === null) {
          try {
            verdict = validateVerdict(candidate, raw);
          } catch {
            failure = 'INVALID_VERDICT';
          }
        }
        const row = {
          id: sample.id,
          inputSha256: sample.inputSha256,
          verdict,
          failure,
          elapsedMs: Math.round(performance.now() - start),
          ...simulate(candidate, verdict),
        };
        await results.record(row);
        console.log(split + ' ' + sample.id + ' ' + (failure || verdict.status));
      }
    }
  } finally {
    await Promise.all([results.close(), usage.close()]);
  }
  const rows = await lines(dir, 'results.jsonl'),
    ledger = await lines(dir, 'usage.jsonl');
  const metrics = summarize(cases, refs, rows, ledger);
  const validation = new Set(samples.filter((s) => s.split === 'validation').map((s) => s.id));
  const selectedCases = cases.filter((c) => validation.has(c.id)),
    selectedRows = rows.filter((r) => validation.has(r.id));
  const { packet, key } = makeBlindReview(selectedCases, selectedRows);
  await save(dir, 'blind-review.json', packet);
  await save(dir, 'key.json', key);
  await save(dir, 'summary.json', { metrics, human: scoreBlindReview(selectedCases, selectedRows, key, packet) });
  await report(dir, true);
  console.log('Summary: ' + join(dir, 'summary.json'));
}

async function report(path, freeze = false) {
  const dir = await realpath(resolve(projectRoot, path));
  const local = relative(projectRoot, dir);
  requireThat(!isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep), '归档须在项目目录内。');
  const { cases, refs, samples, code } = await snapshot();
  const plan = await readJson(dir, 'plan.json');
  requireThat(digest(samples) === digest(plan.samples), '冻结输入或参考标注已变更。');
  const rows = await lines(dir, 'results.jsonl');
  requireThat(
    rows.every((r) => samples.some((s) => s.id === r.id && s.inputSha256 === r.inputSha256)),
    '结果来源指纹不匹配。',
  );
  const ledger = await lines(dir, 'usage.jsonl');
  const key = await readJson(dir, 'key.json');
  const seal = {
    version: 1,
    reportingCode: code,
    planSha256: digest(plan),
    rowsSha256: digest(rows),
    ledgerSha256: digest(ledger),
    blindKeySha256: digest(key),
  };
  if (!freeze)
    requireThat(
      digest(seal) === digest(await readJson(dir, 'report-version.json')),
      '归档证据或离线评分代码与冻结版本不一致。请在对应代码版本下复算。',
    );
  const metrics = summarize(cases, refs, rows, ledger);
  const validation = new Set(samples.filter((s) => s.split === 'validation').map((s) => s.id));
  const human = scoreBlindReview(
    cases.filter((c) => validation.has(c.id)),
    rows.filter((r) => validation.has(r.id)),
    key,
    await readJson(dir, 'blind-review.json'),
  );
  if (freeze) {
    requireThat(
      digest(metrics) === digest((await readJson(dir, 'summary.json')).metrics),
      '复算结果与本批次原始统计不一致。',
    );
    await save(dir, 'report-version.json', seal);
  }
  return { metrics, human };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.join(' ') === 'run --provider deepseek') await runBatch();
    else if (args.length === 2 && args[0] === 'report') console.log(jsonBytes(await report(args[1])));
    else if (args.length === 2 && args[0] === 'freeze-report') await report(args[1], true);
    else if (args.length === 0 || args.join(' ') === 'plan') {
      const { samples, code } = await snapshot();
      console.log(jsonBytes({ samples, code, maxRequests: samples.length }));
    } else throw new Error('Usage: plan | run --provider deepseek | report <project-batch-directory>');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
