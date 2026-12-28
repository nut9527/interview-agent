// 只核账，不导入题库、模型或评分器。每个出站尝试以代理的 RESERVED 和终态为准。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasStudyFile, readStudyFile, studyBatches } from '../../../study-fixtures.mjs';

const home = fileURLToPath(new URL('../../../../docs/evidence/behavior-study/', import.meta.url));
const schema = 'behavior-ledger-v1';
const sha = s => createHash('sha256').update(s).digest('hex');
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const count = n => Number.isSafeInteger(n) && n >= 0;
const empty = () => ({
  attempts: 0, blocked: 0, requests: 0, reported: 0, unknownUsage: 0,
  input: 0, output: 0, tokens: 0, cacheHit: 0, cacheMiss: 0, cacheUnclassifiedInput: 0,
});
function add(to, other) {
  for (const k of Object.keys(to)) to[k] += other[k];
}
function charge(out, u) {
  out.requests++;
  if (!u) { out.unknownUsage++; return; }
  assert([u.input, u.output, u.tokens].every(count) && u.input + u.output === u.tokens, 'Token sum mismatch');
  out.reported++;
  for (const key of ['input','output','tokens']) out[key] += u[key];
  if (u.hit == null && u.miss == null) out.cacheUnclassifiedInput += u.input;
  else {
    assert(count(u.hit) && count(u.miss) && u.hit + u.miss === u.input, 'Cache breakdown mismatch');
    out.cacheHit += u.hit;
    out.cacheMiss += u.miss;
  }
}

function commands({ name, plan, end, usage, config, runs }, globalIds) {
  const fingerprints = new Set(config.map(c => c.fingerprint));
  assert(fingerprints.size === config.length && [...fingerprints].every(digest), 'Bad configuration index');
  assert(plan.batch === name && digest(plan.artifact) && digest(plan.fixture), 'Invalid batch plan');
  const reservations = new Map(), receipts = new Map(), links = [];
  for (const [i, u] of usage.entries()) {
    assert(digest(u.attemptId), 'Missing attempt digest');
    if (u.kind === 'RESERVED') {
      assert(!reservations.has(u.attemptId) && digest(u.requestSha256), 'Duplicate or invalid reservation');
      reservations.set(u.attemptId, { line: i + 1, cap: u.maxOutputTokens });
    } else {
      assert(['REPORTED','UNKNOWN'].includes(u.kind) && reservations.has(u.attemptId)
        && !receipts.has(u.attemptId), 'Unexpected usage event');
      receipts.set(u.attemptId, { line: i + 1, data: u });
    }
  }
  assert.equal(reservations.size, receipts.size, 'Unsettled reservation');
  const totals = empty();
  for (const [i, r] of runs.entries()) {
    assert(r.batch === name && r.version === plan.version && r.mode === plan.mode
      && fingerprints.has(r.fingerprint), 'Run outside batch configuration');
    const row = empty();
    for (const [j, a] of r.attempts.entries()) {
      assert(digest(a.id) && !globalIds.has(a.id), 'Missing or duplicate attempt in runs');
      globalIds.add(a.id);
      row.attempts++;
      const reservation = reservations.get(a.id), receipt = receipts.get(a.id);
      links.push([a.id, i + 1, j + 1, reservation?.line ?? null, receipt?.line ?? null]);
      if (!reservation) {
        // 试跑时额度保护在进入代理的出站计量前拒绝了部分请求，原始 runs.unknown 含这些本地尝试。
        assert(a.status === 'FAILED' && a.code === 'MODEL_UNAVAILABLE' && a.tokens == null
          && a.ms == null && a.cache == null, 'Unreserved attempt with provider data');
        row.blocked++;
        continue;
      }
      const u = receipt.data;
      if (u.kind === 'UNKNOWN') {
        assert(a.tokens == null && a.cache == null, 'Unknown receipt with reported tokens');
        charge(row, null);
      } else {
        assert(u.httpStatus >= 200 && u.httpStatus < 300 && u.completion_tokens <= reservation.cap
          && u.total_tokens === a.tokens && u.prompt_cache_hit_tokens === a.cache, 'Mismatched attempt cost');
        charge(row, { input:u.prompt_tokens, output:u.completion_tokens, tokens:u.total_tokens,
          hit:u.prompt_cache_hit_tokens, miss:u.prompt_cache_miss_tokens });
      }
    }
    assert(r.calls === row.attempts && r.unknown === row.unknownUsage + row.blocked
      && r.input === row.input && r.output === row.output && r.tokens === row.tokens, 'Run total mismatch');
    add(totals, row);
  }
  assert.equal(totals.requests, reservations.size, 'Unlinked outbound request');
  assert(totals.requests <= plan.limit && totals.requests === end.requests && totals.tokens === end.used
    && totals.unknownUsage === end.unknown, 'Batch total or request limit mismatch');
  return { kind:'interview', ...totals, limit:plan.limit, commands:runs.length, configurations:config.length,
    linkageSha256:sha(JSON.stringify(links)) };
}

// 独立评审无业务 attemptId，以评审批次、匿名卡号、请求摘要和尝试序号核对每笔费用。
function blind({ name, plan, ledger, mapping, summary }, names) {
  const { batches, parent, options } = plan;
  assert(digest(plan.judgeSha) && digest(plan.sourceSha), 'Missing review plan');
  if (parent) {
    assert(name === parent + '-missing' && names.has(parent) && batches.length === 0
      && options.batchSize === 1, 'Missing original blind review');
  } else {
    assert(batches.length && new Set(batches).size === batches.length
      && batches.every(b => names.has(b) && !b.startsWith('blind-')), 'Bad review sources');
  }
  const binding = sha(JSON.stringify([options.seed, options.batchSize, options.maxAttempts, mapping]));
  const ids = new Set(mapping.map(m => m.id)), groups = new Map(), totals = empty();
  assert.equal(ids.size, mapping.length, 'Duplicate blind mapping');
  let retries = 0;
  for (const r of ledger) {
    assert(digest(r.requestSha256) && r.binding === binding && count(r.batch) && Array.isArray(r.ids)
      && r.ids.length > 0 && r.ids.length <= options.batchSize, 'Blind request or mapping mismatch');
    const prev = groups.get(r.batch);
    if (prev) {
      assert(prev.status === 'INVALID_REVIEW' && r.requestSha256 === prev.requestSha256
        && JSON.stringify(r.ids) === JSON.stringify(prev.ids), 'Unexpected blind retry');
      retries++;
    } else {
      for (const id of r.ids) assert(ids.delete(id), 'Unknown or reused anonymous ID');
    }
    assert(r.attempt === (prev?.attempt ?? 0) + 1 && r.attempt <= options.maxAttempts, 'Blind attempt out of order');
    groups.set(r.batch, r);
    assert(['OK', 'INVALID_REVIEW', 'UNKNOWN_USAGE'].includes(r.status)
      && (r.status === 'UNKNOWN_USAGE' ? r.usage === null : !!r.usage), 'Missing blind request usage');
    totals.attempts++;
    charge(totals, r.usage);
  }
  assert(!ids.size && retries === summary.retries && totals.requests === summary.calls
    && ['input','output','tokens','unknownUsage'].every(k => totals[k] === summary[k]), 'Blind total mismatch');
  return { kind:'blind', ...totals, retries, sources:parent ? [parent] : batches };
}

export function reconcile(batches) {
  const names = new Set(batches.map(b => b.name)), ids = new Set();
  assert.equal(names.size, batches.length, 'Duplicate batch');
  const interview = empty(), reviews = empty(), total = empty();
  const items = batches.map(b => {
    assert(b.plan.model === 'deepseek-flash', 'Unexpected model');
    const isJudge = b.name.startsWith('blind-');
    const item = isJudge ? blind(b, names) : commands(b, ids);
    add(isJudge ? reviews : interview, item);
    add(total, item);
    return { name:b.name, ...item, files:b.files };
  });
  return { schema, model:'deepseek-flash', interview, reviews, total, batches:items };
}

function readBatch(name) {
  const path = join(home, name), files = {};
  const isJudge = name.startsWith('blind-');
  const marker = isJudge ? 'summary.json' : 'end.json';
  assert(hasStudyFile(join(path,marker)), 'Batch still active, ledger left unchanged: ' + name);
  function read(file, optional = false) {
    const f = join(path, file);
    if (optional && !hasStudyFile(f)) return [];
    const text = readStudyFile(f).replaceAll('\r\n','\n');
    files[file] = sha(text);
    try {
      return file.endsWith('.jsonl') ? text.split('\n').filter(Boolean).map(s => JSON.parse(s)) : JSON.parse(text);
    } catch { throw new Error('Invalid ledger source ' + name + '/' + file); }
  }
  const plan = read('plan.json');
  if (isJudge) return { name, plan, files, summary:read(marker), mapping:read('mapping.json'),
    ledger:read('ledger.jsonl',true) };
  const end = read(marker);
  return { name, plan, end, files, usage:read('usage.jsonl', !end.requests),
    config:read('config.jsonl', !end.requests), runs:read('runs.jsonl', !end.requests) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  assert(['--write','--check'].includes(mode), 'Use --write or --check');
  const names = studyBatches(home);
  assert(names.length, 'No experiment batches');
  const ledger = reconcile(names.map(readBatch));
  assert.deepEqual(studyBatches(home), names, 'Batch inventory changed during audit');
  const file = join(home, 'ledger.json');
  if (mode === '--check') {
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')), ledger, 'Archived expense ledger differs from source');
  } else {
    if (existsSync(file)) assert.equal(JSON.parse(readFileSync(file,'utf8')).schema, schema);
    const temporary = file + '.' + process.pid + '.tmp';
    writeFileSync(temporary, JSON.stringify(ledger,null,2)+'\n', {flag:'wx'});
    try { renameSync(temporary, file); }
    finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }
  console.log(JSON.stringify({batches:names.length, ...ledger.total}));
}
