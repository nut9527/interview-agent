// 离线统计。首答按样本编号配对，重复采样和自然多轮只作独立诊断，不扩充首答分母。
import assert from 'node:assert/strict';

const committed = r => r.status === 'SUCCEEDED';
const reviewed = r => committed(r) && !!r.review;
const questionPass = r => reviewed(r) && r.review.aligned && r.review.single && r.review.grounded;
const technicalMatch = r => committed(r) && r.relationMatch === true;
const allPass = r => questionPass(r) && technicalMatch(r) && r.evaluation.issues.length === 0;
const scored = r => !committed(r) || reviewed(r);
const executed = t => t.actor === 'model' && t.execution === 'EXECUTED';
const fetched = r => r.tools.some(t => executed(t) && t.tool === 'search_knowledge'
  && t.status === 'FOUND' && t.delivered === true && t.hiddenVisible === true);
const unnecessary = r => r.tools.some(executed);
const count = (rows, fn) => rows.filter(fn).length;
const total = (rows, key) => rows.reduce((n, r) => n + (r[key] ?? 0), 0);
const round = x => Math.round(x * 10000) / 10000;
const rate = (n, d) => d ? round(n / d) : null;
const quantile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
const histogram = values => Object.fromEntries([...Map.groupBy(values, x => x)]
  .map(([key, items]) => [key, items.length]).sort());

function cost(rows) {
  const times = rows.map(r => r.ms).sort((a, b) => a - b);
  return {
    n: rows.length, calls: total(rows, 'calls'), input: total(rows, 'input'), output: total(rows, 'output'),
    tokens: total(rows, 'tokens'), unknownUsage: total(rows, 'unknown'), repairs: total(rows, 'repairs'),
    p50Ms: quantile(times, .5), p95Ms: quantile(times, .95),
  };
}

// 只在实际命令提交后讨论可选动作。缺少当次允许列表时，不能从最终动作倒推出是否强制。
function advances(success) {
  const known = r => Array.isArray(r.allowed) && r.allowed.length > 0;
  const choice = r => known(r) && r.allowed.includes('ADVANCE') && r.allowed.includes('FOLLOW_UP');
  const moved = success.filter(r => r.action === 'ADVANCE');
  const forced = count(moved, r => known(r) && r.allowed.length === 1 && r.allowed[0] === 'ADVANCE');
  const optional = count(moved, choice);
  return {
    forced, optional, unknown: moved.length - forced - optional,
    hasChoice: count(success, choice), missingAllowed: success.length - count(success, known),
  };
}

function metrics(rows, first = false) {
  const success = rows.filter(committed), ratings = success.filter(reviewed);
  const pending = count(success, r => r.action !== 'FINISH' && !r.review);
  const pass = count(ratings, questionPass);
  const issues = success.flatMap(r => r.evaluation.issues);
  const result = {
    ...cost(rows), committed: success.length, failed: rows.length - success.length,
    errors: histogram(rows.filter(r => !committed(r)).map(r => r.error ?? r.status)),
    actions: histogram(success.map(r => r.action)), advance: advances(success),
    reviewed: ratings.length, pending, aligned: count(ratings, r => r.review.aligned),
    single: count(ratings, r => r.review.single), grounded: count(ratings, r => r.review.grounded),
    repeat: count(ratings, r => r.review.repeat), questionPass: pass, questionPassRate: rate(pass, ratings.length),
    issueRows: count(success, r => r.evaluation.issues.length > 0), issues: histogram(issues),
    observed: total(success.map(r => r.evaluation), 'observed'),
    unknownDimensions: total(success.map(r => r.evaluation), 'unknown'),
    zero: count(rows, r => !r.tools.length), modelTool: count(rows, r => r.tools.some(executed)),
  };
  // 只有固定首答具备独立技术预标与规则检索需要，不能把后续回答当作未匹配。
  if (!first) return result;
  const required = rows.filter(r => r.need === 'required');
  const sufficient = rows.filter(r => r.need === 'sufficient');
  const found = count(required, fetched), extra = count(sufficient, unnecessary);
  const passed = count(rows, allPass), tokensKnown = !result.unknownUsage;
  return {
    ...result, technicalMatch: count(success, technicalMatch),
    questionAndTechnical: count(ratings, r => questionPass(r) && technicalMatch(r)),
    allPass: passed, allPassRate: pending ? null : rate(passed, rows.length),
    required: required.length, fetched: found, fetchedRate: rate(found, required.length),
    sufficient: sufficient.length, unnecessary: extra, unnecessaryRate: rate(extra, sufficient.length),
    tokensPerPass: !pending && tokensKnown ? rate(result.tokens, passed) : null,
  };
}

function repeats(first, extra) {
  const labels = new Set(extra.map(r => r.label));
  const combined = [...first.filter(r => labels.has(r.label)), ...extra];
  const triples = [...Map.groupBy(combined, r => r.label).values()].filter(g => g.length === 3);
  const assessed = triples.filter(group => group.every(scored));
  const successful = triples.filter(group => group.every(committed));
  return {
    labels: labels.size, completeTriples: triples.length, assessedTriples: assessed.length,
    committedHistogram: histogram(triples.map(group => count(group, committed))),
    allPassHistogram: histogram(assessed.map(group => count(group, allPass))),
    allSubmitted: successful.length,
    sameTechnical: count(successful, group => new Set(group.map(r => r.evaluation.technical)).size === 1),
    sameAction: count(successful, group => new Set(group.map(r => r.action)).size === 1),
    extra: metrics(extra, true), combined: metrics(combined, true),
  };
}

function dialogueStats(rows, unknownFamilies) {
  const turns = rows.filter(r => r.group === 'multi');
  const sessions = [...Map.groupBy(rows, r => r.family)].map(([family, group]) => {
    const started = group.some(r => r.group === 'seed' && committed(r));
    const success = group.filter(r => r.group === 'multi' && committed(r));
    return { family, started, completed: started && success.length === 6
      && success.some(r => r.round === 6 && r.action === 'FINISH') };
  });
  const summary = items => ({
    families: items.length, started: count(items, s => s.started), completed: count(items, s => s.completed),
  });
  return {
    ...summary(sessions), total: cost(rows), turns: metrics(turns),
    round2: metrics(turns.filter(r => r.round === 2)),
    unknown: {
      ...summary(sessions.filter(s => unknownFamilies.has(s.family))),
      round2: metrics(turns.filter(r => r.round === 2 && unknownFamilies.has(r.family))),
    },
  };
}

function versionStats(rows, unknownFamilies) {
  const first = rows.filter(r => r.group === 'first' && r.mode === 'pairs');
  return {
    first: metrics(first, true),
    second: metrics(rows.filter(r => r.group === 'second' && r.mode === 'pairs')),
    repeat: repeats(first, rows.filter(r => r.mode === 'repeat' && r.group === 'first')),
    dialogues: dialogueStats(rows.filter(r => r.mode === 'dialogues'), unknownFamilies),
    seeds: cost(rows.filter(r => r.group === 'seed')), total: cost(rows),
  };
}

const bootstrap = { unit: 'family', strata: 'split', draws: 10000, seed: 20261225,
  method: 'paired percentile', confidence: .95, scale: 'percentage points (tuned - base)' };

// 对每个指标仅纳入该指标有分母的情境。整组抽取同一情境下的所有成对样本，再重算比率差。
function interval(families) {
  const strata = [...Map.groupBy(families, f => f.split).values()];
  if (!strata.some(s => s.length > 1)) return null;
  let seed = bootstrap.seed;
  const samples = [];
  for (let i = 0; i < bootstrap.draws; i++) {
    let delta = 0, n = 0;
    for (const stratum of strata) {
      for (let j = 0; j < stratum.length; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const cluster = stratum[Math.floor(seed / 4294967296 * stratum.length)];
        delta += cluster.delta;
        n += cluster.n;
      }
    }
    samples.push(100 * delta / n);
  }
  samples.sort((a, b) => a - b);
  return [.025, .975].map(p => round(quantile(samples, p)));
}

function transition(pairs, metric) {
  const results = pairs.map(([a, b]) => ({
    family: a.family, split: a.split, base: Number(metric(a)), tuned: Number(metric(b)),
  }));
  const families = [...Map.groupBy(results, r => r.family).values()].map(group => ({
    split: group[0].split, n: group.length, delta: total(group, 'tuned') - total(group, 'base'),
  }));
  const n = results.length, base = total(results, 'base'), tuned = total(results, 'tuned');
  const both = count(results, r => r.base && r.tuned);
  return {
    n, families: families.length, base, tuned, both, baseOnly: base - both, tunedOnly: tuned - both,
    neither: n - base - tuned + both, deltaPp: n ? round(100 * (tuned - base) / n) : null,
    ci95: interval(families),
  };
}

function paired(rows) {
  const first = rows.filter(r => r.mode === 'pairs' && r.group === 'first');
  const base = first.filter(r => r.version === 'base');
  const tuned = new Map(first.filter(r => r.version === 'tuned').map(r => [r.label, r]));
  const matched = base.filter(r => tuned.has(r.label)).map(r => [r, tuned.get(r.label)])
    .sort(([a], [b]) => a.label.localeCompare(b.label));
  const common = matched.filter(pair => pair.every(committed));
  const judged = common.filter(pair => pair.every(reviewed));
  return {
    n: matched.length, unmatchedBase: base.length - matched.length, unmatchedTuned: tuned.size - matched.length,
    committed: transition(matched, committed),
    allPass: transition(matched.filter(pair => pair.every(scored)), allPass),
    common: {
      n: common.length, reviewed: judged.length,
      questionPass: transition(judged, questionPass), allPass: transition(judged, allPass),
      technicalMatch: transition(common, technicalMatch),
    },
    fetched: transition(matched.filter(([a]) => a.need === 'required'), fetched),
    unnecessary: transition(matched.filter(([a]) => a.need === 'sufficient'), unnecessary),
  };
}

// 允许中途归档。仅计实测命令，未出现的标签不补零，未完成盲评单列 pending。
export function report(rows, cases, { unknownFamilies = [] } = {}) {
  const fixture = new Map(cases.map(c => [c.id, c]));
  assert.equal(fixture.size, cases.length, 'Duplicate input label');
  const families = new Map(cases.map(c => [c.family, c.split]));
  const unknown = new Set(unknownFamilies);
  const seen = new Set();
  for (const r of rows) {
    assert(['base','tuned','candidate'].includes(r.version) && ['pairs','repeat','dialogues'].includes(r.mode));
    assert(['dev','heldout'].includes(r.split) && families.get(r.family) === r.split, 'Unknown family or split');
    assert(Number.isFinite(r.ms) && r.ms >= 0, 'Invalid command duration');
    if (r.group === 'seed') continue; // 开场最多尝试两次，均计成本。
    if (r.mode === 'dialogues') {
      assert(r.group === 'multi' && Number.isInteger(r.round) && r.round >= 1 && r.round <= 6);
    } else {
      assert(r.group === 'first' || r.group === 'second');
      const c = fixture.get(r.group === 'first' ? r.label : r.label.replace(/-second$/, ''));
      assert(c && c.family === r.family && c.split === r.split, 'Label does not match fixture');
      assert(r.mode === 'repeat' ? [2,3].includes(r.ordinal) : r.ordinal === 1);
      if (r.group === 'first') {
        assert.equal(r.need, c.toolNeed, 'Tool prelabel changed');
        assert.equal(r.expected, c.expectedRelation, 'Technical prelabel changed');
      }
    }
    const key = JSON.stringify([r.version, r.mode, r.family, r.mode === 'dialogues' ? r.round : [r.label, r.ordinal]]);
    assert(!seen.has(key), 'Duplicate observation');
    seen.add(key);
    if (committed(r)) assert(Array.isArray(r.evaluation?.issues), 'Missing evidence audit');
    if (committed(r) && r.group === 'first') {
      const actual = r.evaluation.technical;
      assert.equal(r.relationMatch, (actual === 'DISPUTED' ? 'CONTRADICTED' : actual) === r.expected,
        'Technical match disagrees with evaluation');
    }
    if (r.review) assert(committed(r) && r.action !== 'FINISH'
      && ['aligned','single','grounded','repeat'].every(k => typeof r.review[k] === 'boolean')
      && !(r.review.aligned && r.review.repeat),
    'Invalid review for command');
  }
  const versions = [...new Set(rows.map(r => r.version))].sort();
  const layer = split => {
    const included = r => !split || r.split === split;
    const subset = rows.filter(included), planned = cases.filter(included);
    return {
      expected: { n: planned.length, families: new Set(planned.map(c => c.family)).size },
      versions: Object.fromEntries(versions.map(v => [v, versionStats(subset.filter(r => r.version === v), unknown)])),
      paired: paired(subset),
    };
  };
  return { bootstrap, all: layer(), dev: layer('dev'), heldout: layer('heldout') };
}
