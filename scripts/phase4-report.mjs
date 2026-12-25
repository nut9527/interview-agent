// Recalculate from the exported SQL snapshots. Missing durations stay null.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function stats(values) {
  const data = values.filter(Number.isFinite).sort((a, b) => a - b);
  const percentile = p => data[Math.ceil(p * data.length) - 1] ?? null;
  return { count: data.length, p50: percentile(.50), p95: percentile(.95), max: data.at(-1) ?? null };
}

export function summarize(runs, seconds) {
  assert.equal(new Set(runs.map(r => r.id)).size, runs.length, 'duplicate run within one cohort');
  for (const r of runs) {
    assert.equal(r.commits, r.status === 'SUCCEEDED' ? 1 : 0, r.id);
    if (r.status === 'SUCCEEDED') assert.equal(r.sessions, 1, r.id);
    if (r.queue_ms == null) assert.equal(r.execution_ms, null, r.id);
  }
  const success = runs.filter(r => r.status === 'SUCCEEDED');
  const time = field => stats(success.map(r => r[field]));
  return {
    submitted: runs.length, succeeded: success.length,
    expired: runs.filter(r => r.status === 'EXPIRED').length,
    neverStarted: runs.filter(r => r.queue_ms == null).length,
    completedPerSecond: seconds > 0 ? success.length / seconds : null,
    acceptHttpMs: stats(runs.map(r => r.http_ms)),
    successMs: {
      publish: time('publish_ms'), queue: time('queue_ms'), execution: time('execution_ms'),
      model: time('model_ms'), endToEnd: time('total_ms'),
    },
  };
}

export function report(dir) {
  const read = name => readFileSync(resolve(dir, name), 'utf8').trim();
  const json = name => JSON.parse(read(name + '.json'));
  const groups = name => {
    const map = new Map();
    for (const line of read(name + '.jsonl').split(/\r?\n/)) {
      const { group, runs } = JSON.parse(line);
      assert(!map.has(group), group);
      map.set(group, runs);
    }
    return map;
  };
  const out = {};
  for (const batch of [1, 8]) {
    const key = 'batch' + batch;
    const raw = json(key);
    assert.equal(raw.publisher.batchSize, batch);
    const data = groups(key);
    const waves = raw.burstWaves.map((wave, index) => {
      const group = data.get('wave-' + (index + 1));
      assert.equal(group.length, 12);
      assert.equal(group.filter(r => r.status === 'SUCCEEDED').length, wave.completed);
      return group;
    });
    assert.equal(waves.length, 3);
    assert.equal(data.get('resume').length, 6);
    out[key] = {
      ...summarize(waves.flat(), raw.burstWaves.reduce((sum, wave) => sum + wave.wallSeconds, 0)),
      resumeToCompletedMs: raw.consumerRecovery.resumeToCompletedMs,
      meterScope: summarize([...data.values()].flat()),
    };
  }
  const raw = json('split');
  const data = groups('split');
  for (const role of ['one', 'two']) {
    const worker = role === 'one' ? raw.oneWorker : raw.twoWorkers;
    const group = data.get(role);
    assert.equal(group.length, 8);
    assert.equal(worker.completed, 8);
    out[role] = summarize(group, worker.elapsedSeconds);
    assert.equal(out[role].succeeded, 8);
  }
  const [before] = data.get('before-kill');
  const [after] = data.get('takeover');
  assert.equal(before.id, after.id);
  assert(before.epoch < after.epoch && before.commits === 0);
  assert.equal(after.commits, 1);
  assert.equal(after.unknown_attempts, 1);
  const [blocked] = data.get('takeover-final');
  assert.equal(blocked.id, data.get('before-kill-final')[0].id);
  assert.equal(blocked.error_code, 'RUN_BUDGET');
  assert.equal(blocked.unknown_attempts, 1);
  assert.equal(blocked.commits, 0);
  for (const key of ['invalid', 'final504', 'gateway504', 'takeover', 'takeover-final', 'in-flight']) {
    out[key] = summarize(data.get(key));
  }
  assert.equal(data.get('invalid')[0].status, 'FAILED');
  assert.equal(data.get('final504')[0].error_code, 'MODEL_HTTP_504');
  assert.equal(data.get('gateway504')[0].status, 'SUCCEEDED');
  assert.equal(data.get('in-flight').filter(r => r.status === 'CANCELLED').length, 1);
  out.sseMs = [1, 2, 4].map(n => {
    assert.equal(raw['sse' + n].length, n);
    return { mode: n === 4 ? 'connect-and-resume' : 'connect', ...stats(raw['sse' + n]) };
  });
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(report(process.argv[2] ?? 'docs/evidence/phase4'), null, 2));
}
